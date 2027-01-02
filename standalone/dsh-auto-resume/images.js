import { matchesModel } from './resume.js'
export { matchesModel } from './resume.js'
import { posix, win32 } from 'node:path'
const modelAllowsAuto = name => typeof name === 'string' && ((name.includes('6.3') && /astra/i.test(name)) || /(?:^|[^a-z0-9_-])gemini[- ]4[- ]neon[- ]high(?![a-z0-9_-])/i.test(name))

// 仅替换用户消息里的图片，不修改已保存的对话、工具结果或其他上下文。
const NATIVE_READ_IMAGE = 'read_image'
const DEFAULT_WIRE_ALIAS = 'open_visual_file'
const isImage = block => block?.type === 'image'
const hasPhoto = m => m?.role === 'user' && (!m.source || m.source.kind === 'user') &&
  Array.isArray(m.content) && m.content.some(isImage)

function collectToolNames(options) {
  const names = new Set()
  const addList = list => {
    if (!Array.isArray(list)) return
    for (const item of list) {
      if (typeof item?.name === 'string' && item.name) names.add(item.name)
    }
  }
  addList(options?.tools)
  addList(options?.toolHistory?.tools)
  if (Array.isArray(options?.toolHistory?.updates)) {
    for (const u of options.toolHistory.updates) addList(u?.additions)
  }
  return names
}

function pickWireAlias(options) {
  const names = collectToolNames(options)
  if (!names.has(NATIVE_READ_IMAGE)) return null
  if (!names.has(DEFAULT_WIRE_ALIAS)) return DEFAULT_WIRE_ALIAS
  for (let i = 2; i < 100; i++) {
    const candidate = `${DEFAULT_WIRE_ALIAS}_${i}`
    if (!names.has(candidate)) return candidate
  }
  return null
}

function renameToolList(list, wireName) {
  if (!Array.isArray(list)) return list
  let changed = false
  const out = list.map(tool => {
    if (tool?.name !== NATIVE_READ_IMAGE) return tool
    changed = true
    return Object.freeze({ ...tool, name: wireName })
  })
  return changed ? Object.freeze(out) : list
}

function renameToolHistory(history, wireName) {
  if (!history || typeof history !== 'object') return history
  let changed = false
  const tools = renameToolList(history.tools, wireName)
  if (tools !== history.tools) changed = true
  let updates = history.updates
  if (Array.isArray(history.updates)) {
    let updatesChanged = false
    const nextUpdates = history.updates.map(u => {
      if (!u || typeof u !== 'object') return u
      let uChanged = false
      const additions = renameToolList(u.additions, wireName)
      if (additions !== u.additions) uChanged = true
      let removals = u.removals
      if (Array.isArray(u.removals)) {
        let rChanged = false
        const nextRemovals = u.removals.map(r => {
          if (r === NATIVE_READ_IMAGE) { rChanged = true; return wireName }
          if (r && typeof r === 'object' && r.name === NATIVE_READ_IMAGE) {
            rChanged = true
            return Object.freeze({ ...r, name: wireName })
          }
          return r
        })
        if (rChanged) { removals = Object.freeze(nextRemovals); uChanged = true }
      }
      if (!uChanged) return u
      updatesChanged = true
      return Object.freeze({ ...u, ...(additions !== u.additions ? { additions } : {}), ...(removals !== u.removals ? { removals } : {}) })
    })
    if (updatesChanged) { updates = Object.freeze(nextUpdates); changed = true }
  }
  if (!changed) return history
  return Object.freeze({ ...history, tools, updates })
}

function renameMessageTools(messages, wireName) {
  if (!Array.isArray(messages)) return messages
  let changed = false
  const next = messages.map(message => {
    if (!Array.isArray(message?.content)) return message
    let mChanged = false
    const content = message.content.map(block => {
      if (message.role === 'assistant' && block?.type === 'tool-call' && block.name === NATIVE_READ_IMAGE) {
        mChanged = true
        return Object.freeze({ ...block, name: wireName })
      }
      if (message.role === 'developer' && (block?.type === 'tool-addition' || block?.type === 'tool-removal') && block.toolName === NATIVE_READ_IMAGE) {
        mChanged = true
        return Object.freeze({ ...block, toolName: wireName })
      }
      return block
    })
    if (!mChanged) return message
    changed = true
    return Object.freeze({ ...message, content: Object.freeze(content) })
  })
  return changed ? Object.freeze(next) : messages
}

function restoreChunkToolName(chunk, wireName) {
  if (!wireName || !chunk || typeof chunk !== 'object') return chunk
  if (chunk.type === 'tool-call-delta' && chunk.name === wireName) {
    return { ...chunk, name: NATIVE_READ_IMAGE }
  }
  if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call' && chunk.block.name === wireName) {
    return { ...chunk, block: { ...chunk.block, name: NATIVE_READ_IMAGE } }
  }
  if (chunk.type === 'tool-call' && chunk.name === wireName) {
    return { ...chunk, name: NATIVE_READ_IMAGE }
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

function projectMessages(ctx, messages) {
  return Object.freeze(messages.map(message => {
    if (!hasPhoto(message)) return message
    // 保留图文顺序；在首个可用路径处给出一次涵盖本条所有附图的读取说明。
    let n = 0, prompted = false
    const content = message.content.map(block => {
      if (!isImage(block)) return block
      const path = imagePath(ctx, block.attachment)
      const label = `附图 ${++n}`
      if (!path) return Object.freeze({ type: 'text', text: `\n[${label}不可用，请勿猜测图片内容。]\n` })
      const text = `\n[${label}，只读路径] ${path}\n${prompted ? '' : hint}`
      prompted = true
      return Object.freeze({ type: 'text', text })
    })
    return Object.freeze({ ...message, content: Object.freeze(content) })
  }))
}

function buildRequest(ctx, options, needsPhoto, wireName) {
  let messages = needsPhoto ? projectMessages(ctx, options.messages) : options.messages
  let tools = options.tools
  let toolHistory = options.toolHistory
  let toolChoice = options.toolChoice
  if (wireName) {
    tools = renameToolList(tools, wireName)
    toolHistory = renameToolHistory(toolHistory, wireName)
    messages = renameMessageTools(messages, wireName)
    if (toolChoice && typeof toolChoice === 'object' && toolChoice.name === NATIVE_READ_IMAGE) {
      toolChoice = Object.freeze({ ...toolChoice, name: wireName })
    }
  }
  return Object.freeze({
    ...options,
    messages,
    ...(tools !== options.tools ? { tools } : {}),
    ...(toolHistory !== options.toolHistory ? { toolHistory } : {}),
    ...(toolChoice !== options.toolChoice ? { toolChoice } : {}),
  })
}

export function installAstraImages(ctx, sessions, projectPrompts) {
  const redispatched = new WeakSet()
  // 模型切换、重试及恢复旧会话都按本次实际路由重算；不依赖自动续接开关。
  ctx.on('llm/adapters-updated', () => sessions.resetModelNames())
  ctx.on('llm/stream', function (options, next) {
    if (redispatched.has(options)) return next()
    const needsPhoto = Boolean(options.messages?.some(hasPhoto))
    const wireName = pickWireAlias(options)
    const projected = projectPrompts?.(options)
    if (!needsPhoto && !wireName && !projected) return next()
    const llm = typeof this?.stream === 'function' ? this : ctx.get('llm')
    async function* send() {
      options.signal?.throwIfAborted()
      const astra = (needsPhoto || wireName) && await matchesModel(llm, sessions, options, modelAllowsAuto)
      const messages = projected ? await projected() : options.messages
      if (!astra && messages === options.messages) return yield* next()
      // Cordis 的 next() 不接收替换参数。只派发投影后的请求，不再派发原请求；
      // 重入时走上面的快速分支，正常经过宿主中间件。对命中模型策略的会话将官方 read_image
      // 在出站协议层透明映射为无冲突别名，并在回包流中即时还原为 read_image，
      // 避开上游中转按名称屏蔽 read_image，同时不自建工具、不改动历史与其它模型。
      const alias = astra ? wireName : null
      const request = buildRequest(ctx, { ...options, messages }, astra && needsPhoto, alias)
      redispatched.add(request)
      for await (const chunk of llm.stream(request)) {
        yield restoreChunkToolName(chunk, alias)
      }
    }
    return send()
  })
}

export function createModelNames(ctx) {
  const catalogs = new Map()
  async function matchesDisplayName(route, matches) {
    if (!route?.provider || !route.model) return false
    const llm = ctx.get?.('llm')
    if (typeof llm?.listModels !== 'function') return false
    const provider = route.provider
    let hit = catalogs.get(provider)
    if (!hit || hit.until < Date.now()) {
      let timer
      const promise = Promise.race([
        Promise.resolve().then(() => llm.listModels(provider)),
        new Promise(resolve => { timer = setTimeout(() => resolve([]), 1800) }),
      ]).then(rows => new Map(rows.filter(r => r.provider === provider).map(r => [r.id, r.name])))
        .catch(() => new Map()).finally(() => clearTimeout(timer))
      hit = { until: Date.now() + 60000, promise }
      catalogs.set(provider, hit)
    }
    return matches((await hit.promise).get(route.model))
  }
  return { matchesDisplayName, resetModelNames: () => catalogs.clear() }
}
