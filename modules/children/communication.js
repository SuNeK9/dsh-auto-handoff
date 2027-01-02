import { originalEngine, wrapMethod } from '../resume/resume.js'
import { agentShortfall, matchesAgentModel, readAgentStats } from '../swarm/stats.js'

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
