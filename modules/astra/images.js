import { matchesModel } from '../resume/resume.js'
export { matchesModel } from '../resume/resume.js'
import { posix, win32 } from 'node:path'
import { modelAllowsAuto } from '../../bot/policy.js'

// 仅替换用户消息里的图片，不修改已保存的对话、工具结果或其他上下文。
const native = 'read_image', visual = 'open_visual_file'
const isImage = block => block?.type === 'image'
const user = m => m?.role === 'user' && (!m.source || m.source.kind === 'user')
function hasPhoto(messages) {
  for (let i = 0; i < messages?.length; i++) {
    const m = messages[i]
    if (!user(m) || !Array.isArray(m.content)) continue
    for (let j = 0; j < m.content.length; j++) if (isImage(m.content[j])) return true
  }
  return false
}

// 常规请求只检查现有工具，不为每一步构造工具名集合。
function pickWireAlias({ tools, toolHistory: history }) {
  function has(name) {
    const listed = list => Array.isArray(list) && list.some(t => t?.name === name)
    return listed(tools) || listed(history?.tools) ||
      Array.isArray(history?.updates) && history.updates.some(u => listed(u?.additions))
  }
  if (!has(native)) return null
  if (!has(visual)) return visual
  for (let i = 2; i < 100; i++) if (!has(`${visual}_${i}`)) return `${visual}_${i}`
  return null
}

// 只在第一个实际变化处复制一份。未变的消息、工具、历史更新及其数组都复用原引用。
function rewrite(list, project) {
  if (!Array.isArray(list)) return list
  let copy
  for (let i = 0; i < list.length; i++) {
    const item = list[i], value = project(item)
    if (value !== item) (copy ??= [...list])[i] = value
  }
  return copy ? Object.freeze(copy) : list
}

function renameHistory(history, rename, alias) {
  if (!history || typeof history !== 'object') return history
  const tools = rewrite(history.tools, rename)
  const updates = rewrite(history.updates, update => {
    if (!update || typeof update !== 'object') return update
    const additions = rewrite(update.additions, rename)
    const removals = rewrite(update.removals, item => item === native ? alias : rename(item))
    if (additions === update.additions && removals === update.removals) return update
    return Object.freeze({ ...update, ...(additions && { additions }), ...(removals && { removals }) })
  })
  return tools === history.tools && updates === history.updates ? history : Object.freeze({ ...history, tools, updates })
}

function restoreChunkToolName(chunk, alias) {
  if (!alias) return chunk
  if ((chunk?.type === 'tool-call-delta' || chunk?.type === 'tool-call') && chunk.name === alias) return { ...chunk, name: native }
  if (chunk?.type === 'block-end' && chunk.block?.type === 'tool-call' && chunk.block.name === alias) {
    return { ...chunk, block: { ...chunk.block, name: native } }
  }
  return chunk
}

function imagePath(ctx, ref) {
  try {
    // 只取附件服务核实且映射到当前执行环境的路径；不读图、不另存，不用原文件名拼接。
    const host = ref && ctx.get('attachments')?.imageHostPath(ref)
    const path = typeof host === 'string' && host && ctx.get('fs')?.processPathFromHostPath(host)
    if (typeof path === 'string' && (posix.isAbsolute(path) || win32.isAbsolute(path)) && !/[\x00-\x1f\x7f]/.test(path)) {
      return path
    }
  } catch { /* 无效的历史附件不能中断对话，也不暴露内部错误。 */ }
}

// 只提供路径，按当前会话查看项目图片的原有方式读取，不引入或指定额外工具。
const hint = '请像查看项目文件夹里的图片一样，按只读路径调用当前会话已有的读图功能，用原生多模态能力直接读取本条消息的所有可用附图，看清画面后回答。仍可见的图片不重复读。工作区外的图片也只在权限内只读查看。不复述路径，不凭文件名或尺寸猜测，实际读取失败再简短说明。\n'

function projectPhotos(ctx, blocks) {
  // 保留图文顺序；在首个可用路径处给出一次涵盖本条所有附图的读取说明。
  if (blocks?.length === 1 && !isImage(blocks[0])) return blocks
  let n = 0, prompted = false
  return rewrite(blocks, block => {
    if (!isImage(block)) return block
    const path = imagePath(ctx, block.attachment)
    const label = `附图 ${++n}`
    if (!path) return Object.freeze({ type: 'text', text: `\n[${label}不可用，请勿猜测图片内容。]\n` })
    const text = `\n[${label}，只读路径] ${path}\n${prompted ? '' : hint}`
    prompted = true
    return Object.freeze({ type: 'text', text })
  })
}

function buildRequest(ctx, options, messages, photos, alias) {
  const rename = tool => tool?.name === native ? Object.freeze({ ...tool, name: alias }) : tool
  const call = b => b?.type === 'tool-call' ? rename(b) : b
  const update = b => b?.toolName === native && (b.type === 'tool-addition' || b.type === 'tool-removal')
    ? Object.freeze({ ...b, toolName: alias }) : b
  // 图片和工具历史在同一遍消息扫描中完成，跳过工具结果和无关角色。
  if (photos || alias) messages = rewrite(messages, m => {
    let content
    if (alias && m?.role === 'assistant') content = rewrite(m.content, call)
    else if (alias && m?.role === 'developer') content = rewrite(m.content, update)
    else if (photos && user(m)) content = projectPhotos(ctx, m.content)
    else return m
    return content === m.content ? m : Object.freeze({ ...m, content })
  })
  const request = { ...options, messages }
  if (alias) {
    if (options.tools) request.tools = rewrite(options.tools, rename)
    if (options.toolHistory) request.toolHistory = renameHistory(options.toolHistory, rename, alias)
    if (typeof options.toolChoice === 'object') request.toolChoice = rename(options.toolChoice)
  }
  return Object.freeze(request)
}

export function installAstraImages(ctx, sessions, projectPrompts) {
  const redispatched = new WeakSet()
  // 模型切换、重试及恢复旧会话都按本次实际路由重算；不依赖自动交接或 Lite 开关。
  ctx.on('llm/adapters-updated', () => sessions.resetModelNames())
  ctx.on('llm/stream', function (options, next) {
    if (redispatched.has(options)) return next()
    // 有原生读图工具时本就需要判定路由。命中后在映射工具历史的同一遍
    // 处理用户附图；非目标路由完全不读消息块。无工具时保留纯文本直通。
    const wireName = pickWireAlias(options)
    const checkImages = !!wireName || hasPhoto(options.messages)
    const projected = projectPrompts?.(options)
    if (!checkImages && !projected) return next()
    const llm = typeof this?.stream === 'function' ? this : ctx.get('llm')
    async function* send() {
      options.signal?.throwIfAborted()
      const astra = checkImages && await matchesModel(llm, sessions, options, modelAllowsAuto)
      const messages = projected ? await projected() : options.messages
      if (!astra && messages === options.messages) return yield* next()
      // Cordis 的 next() 不接收替换参数。仅投影请求重入宿主中间件一次；
      // 官方 read_image 仅在协议层使用无冲突别名，回包即时还原，不自建工具。
      const alias = astra ? wireName : null
      const request = buildRequest(ctx, options, messages, astra, alias)
      redispatched.add(request)
      for await (const chunk of llm.stream(request)) yield restoreChunkToolName(chunk, alias)
    }
    return send()
  })
}
