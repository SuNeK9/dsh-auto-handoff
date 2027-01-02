import { matchesModel } from './resume.js'
export { matchesModel } from './resume.js'
import { posix, win32 } from 'node:path'
const modelAllowsAuto = name => typeof name === 'string' && ((name.includes('6.3') && /astra/i.test(name)) || /(?:^|[^a-z0-9_-])gemini[- ]4[- ]neon[- ]high(?![a-z0-9_-])/i.test(name))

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
  // 模型切换、重试及恢复旧会话都按本次实际路由重算；不依赖自动续接开关。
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

import { originalEngine, wrapMethod } from './resume.js'
import { agentShortfall, matchesAgentModel, readAgentStats } from './stats.js'

const receipt = message => message?.role === 'user' && message.source?.kind === 'subagent-settled' &&
  message.source.form === 'notice' && !!message.source.senderSessionId && message.content?.[0]?.type === 'text'

// 把未达标直接写在原生结束通知首行和折叠摘要，不新增消息、不启动父代理。
// 入箱时绑定本次结算的读数，排队期间续派同一编号也不会把后续工作算进来。
export function installSettlementMarks(ctx, { sessions, minimumSteps, minimumTurns }) {
  const pending = new Map(), snapshots = new WeakMap(), route = new WeakMap()
  let closed = false
  const off = [
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'turn/end' || session.header?.origin !== 'subagent' || event.seq < (session.firstLiveSeq ?? 0) ||
          ctx.sessions.get(session.id) !== session) return
      const parent = session.header.parentSession
      pending.set(session.id, { parent, stats: readAgentStats(ctx, sessions, session.id, parent) })
    }),
    ctx.on('agent/inbox/inserted', ({ agent, message }) => {
      if (!receipt(message)) return
      const record = pending.get(message.source.senderSessionId)
      if (agent.id === record?.parent) snapshots.set(message, record.stats)
    }),
    ctx.on('subagent/end', info => { pending.delete(info.id) }),
    // 0.2 的 pre-step 没有 modelSelection，使用同一步的组装结果而非上一次请求头。
    ctx.on('system-prompt/assemble', async (_base, context, next) => {
      const result = await next()
      if (context.agent && !context.modelSelection) route.set(context.agent, { signal: context.signal, value: result.variables })
      return result
    }, { prepend: true }),
    ctx.on('agent/pre-step', async ({ agent, signal, modelSelection }, next) => {
      const decision = await next()
      if (closed || signal?.aborted || decision?.kind !== 'enter' || !decision.messages?.some(receipt)) return decision
      const prepared = route.get(agent)
      const selected = modelSelection ?? (prepared?.signal === signal ? prepared?.value : undefined)
      try {
        if (!await matchesAgentModel(ctx, sessions, selected, signal) || closed) return decision
        const steps = minimumSteps(), turns = minimumTurns()
        let changed
        for (const [i, message] of decision.messages.entries()) {
          if (!receipt(message) || message.content[0].text.startsWith('【未达标：')) continue
          const { source, content } = message
          // 冷恢复、移植暂存或热挂载时可能没有入箱快照，按本次原生收件关系读取。
          const stats = await (snapshots.get(message) ?? readAgentStats(ctx, sessions, source.senderSessionId, agent.id, signal))
          const mark = agentShortfall(stats, steps, turns)
          if (!mark) continue
          const text = `${mark} ${content[0].text}`
          const summary = `${mark} ${source.summary ?? content[0].text}`
          ;(changed ??= [...decision.messages])[i] = Object.freeze({ ...message,
            source: Object.freeze({ ...source, summary: summary.length <= 120 ? summary : summary.slice(0, 119) + '…' }),
            content: Object.freeze([Object.freeze({ ...content[0], text }), ...content.slice(1)]) })
        }
        if (changed && !closed && !signal?.aborted) return { ...decision, messages: changed }
      } catch { /* 保留原生结算和答复。 */ }
      return decision
    }, { prepend: true }),
  ]
  ctx.effect(() => () => {
    closed = true
    pending.clear()
    for (const dispose of off) if (typeof dispose === 'function') dispose()
  })
}

// 只认独立的委派指令，不按关键词搜索整段历史。讨论功能、引用示例、条件或仅限制
// 某一类汇报（如进度、频率）的句子都不是整轮禁联。后面的明确许可可以撤销本轮要求。
const parent = '(?:你的|其)?(?:直属|直接)?(?:父|主)(?:代理|智能体|agent)'
const action = `(?:(?:联系|联络|通知|打扰|回复|回报|汇报|报告|消息通知)${parent}|(?:向|给|跟|和|与|对)${parent}(?:主动)?(?:联系|联络|沟通|汇报|回报|报告|回复|报备|发(?:送)?(?:任何)?(?:消息|信息)|发送报告)|(?:发(?:送)?(?:任何)?消息|汇报|报告)给${parent})`
const subject = '(?:我要求|我让|要求|让|请|所有的?|每个|各个?|全部|任何|这些|本次|本轮|这次|现在|接下来|你们?|他们|子代理|子智能体|子agent|都|一律|务必|全程|完成后|结束前|结束时|任务完成后|做完后|最后|也|再|严令|明确|注意|绝对|在本轮中)*'
const tool = '(?:通过|使用|用|调用)?send_message(?:工具)?'
const mode = `(?:(?:让|要求)?(?:你们?|子代理|子智能体|子agent))?(?:主动|再|直接|自行|单独|额外|另行|${tool}|去)*`
const instruction = new RegExp(`^${subject}(不要|不得|不能|不可以|不许|不准|禁止|严禁|别|勿|无需|不用|不需要|不必|不|允许|可以|恢复|需要|必须|请|记得|务必|要)${mode}(?:${action}|${tool})(?:了)?$`, 'i')
const english = /^(?:(?:please|all subagents|subagents|you|must|should|never again) )*(do not|don't|never|must not|should not|no need to|you may|may|can|must|please) (?:actively |proactively |directly )?(?:(?:use send_message to )?(?:contact|notify|message|report (?:back )?to|send (?:a |any )?(?:message|messages|results|updates) to) (?:(?:the|your|direct) )*(?:parent|main)(?: agent)?|use send_message)$/i
const silentText = '本轮不要主动联系父代理。直接在最终答复中给出结果和证据，由宿主自动结算，无需调用 send_message 向父代理汇报。'
const denial = `未发送。${silentText}`

function directive(content) {
  if (!Array.isArray(content)) return
  let decision
  for (const block of content) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue
    // 所有指令都含父/主、parent/main 或 send_message 的下划线。保留 **，
    // 因为去掉加粗符后才可能拼出完整英文单词；命中仍走原来的完整判定。
    if (!/[父主_]|parent|main|\*\*/i.test(block.text)) continue
    const text = block.text.replace(/^Agent [^\n]+? sent a message: /, '')
      .replace(/```[\s\S]*?(?:```|$)/g, '…')
      .replace(/^[ \t]*>.*$|“[^”]*”|「[^」]*」|『[^』]*』|"[^"\n]*"/gm, '…')
      .replace(/`send_message`/gi, 'send_message').replace(/`[^`\n]*`/g, '…')
    for (const line of text.split(/[\n。！!；;]|\.(?=\s|$)/)) {
      if (/[?？]|(?:^|[，,])\s*(?:如果|若|当|除非|假如|比如|例如|示例|举例|例子|测试用例|if\b|unless\b|example\b)/i.test(line)) continue
      for (const part of line.split(/[，,]/)) {
        const clause = part.trim().replace(/^(?:[-*•]|\d+[.)、])\s*/, '').replaceAll('**', '')
          .replace(/^(?:注意|要求|特别要求|补充要求|任务要求|通信要求|子代理要求|子代理|限制|约束)\s*[:：]\s*/, '')
        if (!clause || clause.length > 150) continue
        const match = instruction.exec(clause.replace(/\s+/g, '')) ?? english.exec(clause.replaceAll('’', "'"))
        if (match) decision = !/^(?:允许|可以|恢复|需要|必须|请|记得|务必|要|you may|may|can|must|please)$/i.test(match[1])
      }
    }
  }
  return decision
}

// 旧桌面把汇报要求附在任务最后一块；新版把它放在运行时身份快照里。只替换本步
// 出站副本中的宿主提示，原始用户文字、工具记录、自动结算和已保存的快照保持不变。
function projectQuiet(messages) {
  let copy
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]
    if (message.role !== 'user') continue
    const kind = message.source?.kind
    if (kind !== 'user' && kind !== 'runtime-context' && kind !== 'agent-message' || !Array.isArray(message.content)) continue
    // 非运行时消息的首块属于用户或任务本身，旧版宿主只在后续块附加汇报要求。
    let changed
    for (let j = kind === 'runtime-context' ? 0 : 1; j < message.content.length; j++) {
      const block = message.content[j]
      if (block.type !== 'text' || typeof block.text !== 'string') continue
      let text = block.text
      if (kind === 'runtime-context') {
        text = text.replace(/When you finish, use send_message to send a self-contained result to the agent that delegated you\.[^\n]*/, silentText)
      } else if (/^Your parent agent id is "[\w-]+"\. Before you finish, send your result to that agent with send_message\(/.test(text)) {
        text = text.slice(0, text.indexOf(' Before')) + ' ' + silentText
      } else if (text.startsWith('Your final answer is delivered automatically if your parent is still online.')) {
        text = silentText
      }
      if (text !== block.text) (changed ??= [...message.content])[j] = Object.freeze({ ...block, text })
    }
    if (changed) (copy ??= [...messages])[i] = Object.freeze({ ...message, content: Object.freeze(changed) })
  }
  return copy ? Object.freeze(copy) : messages
}

export function installCommunication(ctx, sessions, project) {
  const cache = new WeakMap()
  const child = session => session?.header?.origin === 'subagent' && !!session.header.parentSession
  const isParent = (session, id) => id === session.header.parentSession || sessions.ownership?.previousParent?.(session, id)
  // 读取已经获准进入本轮的任务，不把未领取的队列、继承历史、同级留言、自动通知或
  // 摘要当成指令。压缩只改显示面，原始事件仍在；冷恢复也可按本轮重建。
  function quiet(session) {
    if (!session?.eventAt || !Number.isSafeInteger(session.seq)) return false
    const floor = session.inheritedEventCount ?? (session.header?.isSeeded ? undefined : 0)
    if (!Number.isSafeInteger(floor)) return false
    const previous = cache.get(session)
    if (previous?.floor === floor && previous.seq === session.seq) return previous.value
    const from = previous?.floor === floor && previous.seq <= session.seq ? previous.seq : floor
    let value = from > floor && previous.value
    for (let i = session.seq - 1; i >= from; --i) {
      const event = session.eventAt(i)
      if (event?.type === 'turn/start' || event?.type === 'turn/end') { value = false; break }
      if (event?.type !== 'user/message') continue
      const m = event.data, source = m?.source
      if (m?.role !== 'user') continue
      const direct = source?.kind === 'user' && !source.principal && (child(session) || source.rpcId)
      if (!direct && !(child(session) && source?.kind === 'agent-message' && source.form === 'relay' && isParent(session, source.senderSessionId))) continue
      const rule = directive(m.content)
      if (rule !== undefined) { value = rule; break }
    }
    cache.set(session, { seq: session.seq, floor, value })
    return value
  }
  const silent = sessions.silentChild = session => child(session) && quiet(session)
  function bind(scope) {
    const runtime = originalEngine(scope.get ? scope.get('subagents') : scope.subagents)
    const off = []
    scope.effect(() => () => { for (const undo of off.reverse()) undo() })
    // 三代的 send_message 到这里均已把名字/路径解析为真实 ID。结算走独立的
    // notifySettlement → sendWaking，不经过此处；也不干涉管理器的移植路由。
    wrapMethod(runtime, 'sendMessage', original => function (sender, target, ...args) {
      const s = sender?.session
      if (child(s) && isParent(s, target) && quiet(s)) return Promise.reject(new Error(denial))
      return original.call(this, sender, target, ...args)
    }, off)
    // 用户也可在主会话本轮直接要求子代理静默。仅在向直属子派发或续派时随任务
    // 传递这一句，避免模型漏抄要求；不读取历史轮次，不把子自己的限制向下扩散。
    wrapMethod(runtime?.manager, 'submitAdmitted', original => function (activation, content, options, root, ...rest) {
      const parentId = activation.ancestors?.at(-1) ?? activation.parent?.id
      const from = options.source
      if (root?.id && parentId === root.id && !child(root.session) && Array.isArray(content) &&
          (!from || from.kind === 'user' && !from.rpcId && !from.principal || from.kind === 'agent-message' && from.senderSessionId === root.id) &&
          quiet(root.session) && directive(content) !== true) {
        content = [...content, { type: 'text', text: silentText }]
      }
      return original.call(this, activation, content, options, root, ...rest)
    }, off)
  }
  if (ctx.inject) ctx.inject(['subagents'], bind)
  else if (ctx.effect) bind(ctx)
  return options => {
    const prior = project?.(options)
    if (options.purpose || !options.sessionId || !Array.isArray(options.messages) || !silent(ctx.sessions?.get?.(options.sessionId))) return prior
    return async () => projectQuiet(prior ? await prior() : options.messages)
  }
}
