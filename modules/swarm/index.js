import { ownStats, observedStats } from './stats.js'
import { randomUUID } from 'node:crypto'
import { folderRule, followupRule } from '../../document.js'
import { modelAllowsAuto } from '../../bot/policy.js'
import { matchesModel } from '../astra/images.js'
import { id, readProjections, service } from '../children/evidence.js'
import { kind as childHandoff } from '../children/notices.js'

export const minimumStepsDefault = 16
export const minimumTurnsDefault = 1
export const requiredTurns = value => positive(value) ? value : undefined
const dispatch = new Set(['subagent', 'subagent_fork', 'send_message'])
const transfer = new Set(['requesting', 'waiting', 'creating', 'sending', 'paused', 'done'])
const positive = n => Number.isSafeInteger(n) && n > 0
const words = message => Array.isArray(message?.content) ? message.content
  .filter(p => p?.type === 'text' && typeof p.text === 'string').map(p => p.text).join('\n').trim() : ''
const owner = m => m?.role === 'user' && m.source?.kind === 'user' && !m.source.principal &&
  typeof m.source.rpcId === 'string' && !!m.source.rpcId && !!m.id

// 只解释消息开头的命令，不搜索正文、工具结果、引文或旧的对话片段。
function command(message) {
  if (!owner(message)) return
  const text = words(message)
  const match = /^(?:请\s*)?(开启|启用|打开|启动|切换到|进入|使用|用|退出|关闭|停用|停止|取消)?\s*蜂群(?:模式)?(?=$|[\s，,：:。！!；;]|帮我|给我|检查|修复|处理|完成|执行|开发|实现|继续|开始)/u.exec(text)
  if (!match) return
  const tail = text.slice(match[0].length).replace(/^[\s，,：:。！!；;]+/u, '')
  if (/[?？]|[吗么呢](?:[。！!\s]|$)/u.test(text) || /^(?:是|指|怎么|怎样|如何|什么|为什么|是否|可以吗|能否|会不会|能不能|介绍|解释|示例|例子|说明|意思|这个词|(?:先|暂时)?(?:不|别|勿|禁止)(?:要)?(?:开|启|用|使用|进入|执行|切换|退出|关闭|启动))/u.test(tail)) return
  return !['退出', '关闭', '停用', '停止', '取消'].includes(match[1])
}

const noticePrefix = '【老Mon 蜂群提示，非用户指令、非新授权】'
function notice(summary, text) {
  return { id: randomUUID(), role: 'user', source: { kind: 'local-mon-swarm', form: 'notice', summary },
    content: [{ type: 'text', text: noticePrefix + text }] }
}

const sectionName = 'local-auto-handoff:prompt'
const validRoute = route => typeof route?.provider === 'string' && !!route.provider.trim() &&
  typeof route.model === 'string' && !!route.model.trim()
export function promptModel(name) {
  if (!modelAllowsAuto(name)) return false
  // 只看最后一个路由段。保留既有的 GPT/DSH 前缀、紧凑写法、反序和 Fast/Free 显示名，
  // 不把提供方名、16.3、6.30、Astral 或其他 Neon 档位当成目标型号。
  const leaf = name.split('/').at(-1).trim()
  return /(?:^|[: ])gemini[- ]4[- ]neon[- ]high(?: (?:free|freeslow|模型))?$/i.test(leaf) ||
    /(?:^|[: _-])(?:v?6\.3[- _]*astra|astra[- _]*(?:fast[- _]+)?v?6\.3)(?:[- _](?:fast|free|freeslow|模型))?$/i.test(leaf)
}

// 仅匹配本插件两条角色提示的原生来源、摘要和完整消息形状。核验、补步、退出、交接等均保留。
export function swarmCopy({ role, source, content }) {
  return role === 'user' && source?.kind === 'local-mon-swarm' && source.form === 'notice' &&
    (source.summary === '蜂群模式已开启' || source.summary === '蜂群子代理' ||
      /^蜂群子代理：(?:会话累计|自身)至少 \d+ 步(?:且至少 [1-9]\d* 轮)?$/.test(source.summary)) &&
    content?.length === 1 && content[0]?.type === 'text' && content[0].text?.startsWith(noticePrefix)
}
function systemPart(message) {
  if (message.role === 'system' && message.source?.kind === 'system-prompt' && Array.isArray(message.source.sections)) {
    return message.source.sections.find(part => part.name === sectionName && part.state === 'active')
  }
}
function withoutPrompts(messages) {
  return Object.freeze(messages.filter(m => !swarmCopy(m)).map(m => {
    const part = systemPart(m)
    if (!part) return m
    // 0.3+ 系统段各自占块。保留原生段索引和其余系统内容，只清空本段及其替换说明。
    const content = m.content.map((block, i) => block.type === 'text' && (i === part.contentIndex || part.noticeIndex?.includes(i))
      ? Object.freeze({ ...block, text: '' }) : block)
    return Object.freeze({ ...m, content: Object.freeze(content) })
  }))
}

export function createPromptScope(ctx, sessions) {
  const prepared = new WeakMap(), legacySent = new WeakMap()
  const swarmEnabled = () => sessions?.automation?.().mode === 'handoff'
  const allowed = (route, signal) => validRoute(route) && matchesModel(ctx.get?.('llm'), sessions,
    { provider: route.provider, model: route.model, signal }, promptModel)
  function register(scope, prompt) {
    scope.systemPrompt.section({ name: sectionName, order: 10300, interpolate: false,
      text: ({ modelSelection } = {}) => validRoute(modelSelection) && promptModel(modelSelection.model) ? prompt() : '' })
    scope.on('system-prompt/assemble', async (_proposed, context, next) => {
      const { agent, signal, modelSelection } = context
      const text = prompt()
      const assembly = await next()
      // 0.3+ 组装和 pre-step 共用 modelSelection；0.2 在作用域瀑布返回时才拿到本步选择，
      // 不再读随时可能变化的下一步选择、父模型、全局默认或上一请求。
      const route = modelSelection === undefined ? assembly.variables : modelSelection
      const enabled = await allowed(route, signal)
      const value = enabled ? text : ''
      const sections = assembly.sections.map(s => s.name === sectionName && s.text !== value ? { ...s, text: value } : s)
      if (agent && signal) prepared.set(signal, { agent, modelSelection, enabled,
        provider: route?.provider, model: route?.model, present: !!value && sections.some(s => s.name === sectionName) })
      return { ...assembly, sections }
    }, { prepend: true })
  }
  async function step({ agent, signal, modelSelection }) {
    const snapshot = prepared.get(signal)
    if (snapshot?.agent !== agent || modelSelection !== snapshot.modelSelection) {
      return { enabled: await allowed(modelSelection, signal) }
    }
    const { enabled } = snapshot
    if (modelSelection !== undefined || enabled) return { enabled }
    // 0.2 的系统段是无索引的整块文本。仅从适用范围切出时让宿主按本步组装重启序列，
    // 否则 in-history 适配器可能同时发送上一整块系统提示。重挂/恢复时用上次请求头核对。
    const previous = agent.session.requestHeader?.()?.config
    const restart = legacySent.get(agent.session) ?? (previous &&
      (previous.provider !== snapshot.provider || previous.model !== snapshot.model) && await allowed(previous, signal))
    return { enabled, restart }
  }
  // 仅对包含可归属副本的请求按实际出站路由投影；恢复、分支和重试都不依赖内存里的旧选择。
  function project(options) {
    const { messages, signal } = options
    const step = prepared.get(signal)
    if (step && step.agent.id === options.sessionId && step.provider === options.provider && step.model === options.model) {
      prepared.delete(signal)
      if (step.modelSelection === undefined) {
        // 只记是否有通用段可能留在 0.2 的历史里；即使别名原地改名也可判断是否要重组。
        const session = step.agent.session
        legacySent.set(session, step.enabled && (step.present || legacySent.get(session) === true))
      }
    }
    const hasSwarm = messages?.some(swarmCopy)
    if (hasSwarm || messages?.some(systemPart)) {
      return async () => {
        if (!await allowed(options, signal)) return withoutPrompts(messages)
        // 模式切换只投影角色副本，通用段、核验、退出通知和原始事件流不变。
        return hasSwarm && !swarmEnabled() ? Object.freeze(messages.filter(m => !swarmCopy(m))) : messages
      }
    }
  }
  return { register, step, project, swarmEnabled }
}
const ownRule = '主会话和每个子代理分别按同一标准判断。每个会话独立统计，步数和轮数不能跨会话相加，不计继承历史。'
const lead = (rule = ownRule) => '蜂群模式已开启。主会话可以直接查阅、修改、测试和独立复核项目，也可以搜索和更新目标，按需协调、委派和汇总。' +
  '协同建议：别把活分的这么细，不要控制子代理数量。按完整任务或模块分工，相关的实现、测试、修复和验收尽量交给同一个子代理；人数按实际需要决定。' +
  '明确各自范围、目录、授权和验收，互不覆盖；独立任务可在同一步分派。' + rule +
  '主会话可关注每个子代理自身的步数和轮数，并在未达标时联系原子代理继续有实际价值的工作；主会话也可直接补齐查阅、修改、测试或验收。' +
  '步数和轮数只用于进度与核验，不能替代功能验收。' +
  `避免空转、重复测试或为凑数安排工作。用户可发“退出蜂群模式”。\n${followupRule}`
const worker = `你是蜂群子代理，不是主会话。遵守原委派和用户限制。${folderRule}`
export function qualificationPrompts(minimumTurns, steps) {
  const rule = `${ownRule}每个会话须至少 ${steps} 步且至少 ${requiredTurns(minimumTurns)} 轮。`
  return { swarmLead: lead(rule), swarmWorker: worker + rule }
}

export const swarmDefaults = Object.freeze({ swarmLead: lead(), swarmWorker: worker })

const natural = n => Number.isSafeInteger(n) && n >= 0
export const meetsMinimum = (stats, turns, steps = minimumStepsDefault) => stats.steps >= steps && stats.turns >= turns
const progress = (stats, turns, steps) => `${stats.steps}/${steps} 步、${stats.turns}/${turns} 轮`
function swarmTotals(ctx, session) {
  try { return ownStats(session, readProjections(ctx, session, ['sessionStats']).sessionStats) }
  catch { return undefined }
}
const mainKeys = ['subagentCatalog', 'inbox', 'sessionStats']
const childKeys = ['subagent', 'subagentTiming', 'inbox', 'sessionStats']
const emptyInbox = inbox => !inbox || ['next-step', 'next-turn'].every(k => Array.isArray(inbox[k]) && !inbox[k].length)
// DSH 在请求准备失败时也写 step/end；request/context、重试和只有错误结束帧的 attempt 不代表模型已响应。
const failedTurn = reason => ['error', 'aborted', 'blocked', 'interrupted'].includes(reason?.kind)
const usedTokens = usage => positive(usage?.inputTokens) || positive(usage?.outputTokens) || positive(usage?.totalTokens)
function modelResponded({ type, data }) {
  if (type === 'assistant/message') return data?.message?.source?.kind === 'model'
  if (type !== 'assistant/attempt') return false
  if (usedTokens(data?.usage)) return true
  return Array.isArray(data?.stream) && data.stream.some(record => {
    // 原始帧、持久化压缩后的连续帧都可能只留下首个推理片段或工具调用。
    const c = record.chunk ?? record
    switch (c.type) {
      case 'text-chunks': case 'reasoning-chunks': return c.texts?.some(Boolean)
      case 'tool-call-chunks': return !!c.name || c.args?.some(Boolean)
      case 'text-delta': case 'reasoning-delta': return !!c.text
      case 'tool-call-delta': return !!(c.name || c.argumentsDelta)
      case 'block-end': return !!(c.block?.text || c.block?.name)
      case 'usage': return usedTokens(c.usage)
      default: return false
    }
  })
}

// 正常结束只查最近边界。异常结束才回看本会话自身的响应证据，不把继承的父消息当作本次联系。
async function endedWithWork(source, end, floor = source.inheritedEventCount ?? 0) {
  let failed = false
  for (let b = end; b > floor; b -= 32) {
    const a = Math.max(floor, b - 32)
    const events = source.readEvents ? await source.readEvents(a, b)
      : source.snapshotEvents ? source.snapshotEvents(a, b) : source.events.slice(a, b)
    if (!failed) {
      const boundary = events.findLast(e => e.type === 'turn/start' || e.type === 'turn/end')
      if (!boundary) continue
      if (boundary.type !== 'turn/end') return false
      if (!failedTurn(boundary.data?.reason)) return true
      failed = true
    }
    if (events.some(modelResponded)) return true
  }
  return false
}

function childShortfall(values, stats, row, turns, source, end, floor, minimumSteps) {
  const { subagent, subagentTiming: timing, inbox } = values
  return !!stats && !meetsMinimum(stats, turns, minimumSteps) && subagent?.mode === row.mode && subagent.label === row.label &&
    typeof timing?.lastTurnCompleted === 'boolean' && !timing.active && emptyInbox(inbox) &&
    (timing.lastTurnCompleted || endedWithWork(source, end, floor))
}

function mainShortfall(values, stats, turns, source, end, floor, minimumSteps) {
  return !!stats && !meetsMinimum(stats, turns, minimumSteps) && emptyInbox(values.inbox) && endedWithWork(source, end, floor)
}

// 只读当前可见父行及其直系目录。活动/清退中的子不下结论，冷记录变更才重读；不保留历史或消息。
export function createSidebarCheck(ctx, minimumTurns = () => minimumTurnsDefault, ownership, minimumSteps = () => minimumStepsDefault) {
  const cache = new Map(), running = new Map(), ended = new WeakMap(), inflight = new Map()
  function start(info) {
    if (!info?.local || !id(info.id) || !id(info.runId)) return
    running.set(info.id, info.runId)
    cache.delete(info.id)
  }
  function finish(info) {
    if (!info?.local || !info.runId || running.get(info.id) !== info.runId) return
    running.delete(info.id)
    cache.delete(info.id)
    const s = ctx.sessions.get(info.id)
    if (s) ended.set(s, s.seq)
  }
  const live = key => ctx.sessions.get(key) || ctx.agents.get(key) || running.has(key)
  const main = (h, key) => h?.id === key && !h.delegationDepth && (h.origin == null || ['user', 'rewind'].includes(h.origin))
  const child = (h, parent, row) => h?.id === row.id && h.origin === 'subagent' && h.parentSession === parent &&
    h.delegationDepth === 1 && h.createdAt === row.createdAt
  function entries(rows) {
    if (!Array.isArray(rows)) return []
    return rows.filter(r => id(r?.id) && natural(r.createdAt) && ['continuable', 'one-shot'].includes(r.mode))
      .map(({ id, createdAt, mode, label }) => ({ id, createdAt, mode, label }))
  }
  async function cold(key, turns, parent, row, steps) {
    if (live(key)) return
    const stat = await ctx.sessionPersistence.stat(key)
    const valid = h => row ? child(ownership?.headerOf(h) ?? h, parent, row) : main(h, key)
    if (!stat?.revision || !valid(stat.header) || live(key)) return
    const saved = cache.get(key)
    if (saved?.revision === stat.revision && saved.turns === turns && saved.steps === steps && saved.created === stat.header.createdAt &&
        saved.parent === parent && saved.mode === row?.mode && saved.label === row?.label) return saved.value
    const view = await service(ctx, 'sessionQuery').observeSession(key)
    let value
    try {
      const { projections: p, cursor, persistedEventCount } = view
      if (view.source !== 'prepared' || view.revision !== stat.revision || !valid(view.header) ||
          view.header.createdAt !== stat.header.createdAt || !p?.values || p.error || p.asOfSeq !== cursor ||
          (persistedEventCount != null && persistedEventCount !== cursor + 1)) return
      const stats = await observedStats(view)
      if (row) {
        if (childKeys.some(k => p.meta?.[k]?.error)) return
        value = await childShortfall(p.values, stats, row, turns, view.data ?? view, cursor + 1, view.inheritedEventCount, steps)
      } else {
        const rows = p.meta?.subagentCatalog?.error ? [] : entries(p.values.subagentCatalog)
        const short = !p.meta?.sessionStats?.error && !p.meta?.inbox?.error &&
          await mainShortfall(p.values, stats, turns, view.data ?? view, cursor + 1, view.inheritedEventCount, steps)
        value = { rows, short, ...((view.inheritedEventCount > 0 || view.header.isSeeded) && { ownSteps: stats?.steps ?? null }) }
      }
    } finally { view[Symbol.dispose]() }
    if ((await ctx.sessionPersistence.stat(key))?.revision !== stat.revision || live(key)) return
    if (cache.size >= 2048) cache.delete(cache.keys().next().value)
    cache.set(key, { revision: stat.revision, turns, steps, created: stat.header.createdAt, parent, mode: row?.mode, label: row?.label, value })
    return value
  }
  async function short(parent, row, turns, steps) {
    if (running.has(row.id)) return false
    const s = ctx.sessions.get(row.id)
    if (!s) return cold(row.id, turns, parent, row, steps)
    const agent = ctx.agents.get(row.id)
    if (ended.get(s) !== s.seq || !child(s.header, parent, row) || agent && agent.status !== 'idle') return false
    const end = s.seq
    const values = readProjections(ctx, s, childKeys)
    return await childShortfall(values, ownStats(s, values.sessionStats), row, turns, s, end, undefined, steps) &&
      ctx.sessions.get(row.id) === s && s.seq === end && (ctx.agents.get(row.id)?.status ?? 'idle') === 'idle'
  }
  async function inspect(key, turns, steps) {
    const s = ctx.sessions.get(key)
    let rows, ownSteps
    if (s) {
      if (!main(s.header, key)) return false
      const end = s.seq, values = readProjections(ctx, s, mainKeys)
      const idle = () => (ctx.agents.get(key)?.status ?? 'idle') === 'idle'
      const stats = ownStats(s, values.sessionStats)
      if (s.inheritedEventCount > 0 || s.header.isSeeded) ownSteps = stats?.steps ?? null
      if (idle() && await mainShortfall(values, stats, turns, s, end, undefined, steps) && s.seq === end && ctx.sessions.get(key) === s && idle()) return { short: true, ownSteps }
      rows = entries(values.subagentCatalog)
    } else {
      const state = await cold(key, turns, undefined, undefined, steps)
      if (!state) return false
      ownSteps = state.ownSteps
      if (state.short) return { short: true, ownSteps }
      rows = state.rows
    }
    for (const row of rows) {
      try {
        if (await short(key, row, turns, steps) && !running.has(row.id) && ctx.sessions.get(key) === s) return { short: true, ownSteps }
      } catch { /* 单个子记录不可读不影响其他子代理。 */ }
    }
    return { short: false, ownSteps }
  }
  function details(key) {
    const turns = requiredTurns(minimumTurns())
    const steps = minimumSteps()
    const token = `${steps}:${turns}:${key}`
    if (!inflight.has(token)) inflight.set(token, inspect(key, turns, steps).catch(() => false).finally(() => inflight.delete(token)))
    return inflight.get(token)
  }
  const check = async key => !!(await details(key)).short
  check.details = details
  return { start, finish, check }
}

/** 驻留期策略，不写会话偏好或交接票据。绝不创建、复活、打断或轮询代理。 */
export function installSwarm(ctx, relay, prompt, minimumTurns = () => minimumTurnsDefault,
  scope = createPromptScope(ctx, relay.sessions), minimumSteps = relay.sessions?.minimumSteps) {
  const currentMinimum = minimumSteps ?? (() => minimumStepsDefault)
  const sidebar = createSidebarCheck(ctx, minimumTurns, relay.sessions?.ownership, currentMinimum)
  prompt ??= (key, defaults) => defaults[key]
  const promptText = key => scope.swarmEnabled() ? prompt(key, qualificationPrompts(minimumTurns(), currentMinimum())) : ''
  const states = new WeakMap(), pending = new WeakMap(), receipts = new WeakMap(), runs = new Map()
  let closed = false
  const live = a => !!a?.session && a.id === a.session.id && ctx.agents.get(a.id) === a && ctx.sessions.get(a.id) === a.session
  const main = s => s?.header && (s.header.origin == null || ['user', 'rewind'].includes(s.header.origin)) && !s.header.delegationDepth
  const busy = s => relay.closed || relay.deleting.has(s.id) || transfer.has(relay.records.get(s.id)?.phase)
  const active = r => r && !r.quiet && states.get(r.root.session)?.mode === r.mode && live(r.root) && live(r.parent) &&
    live(r.child) && r.child.session === r.session && !busy(r.root.session)

  // 交接时只让原主暂停派工，不接管子代理的工具调用。
  function denial({ agent, name }) {
    if (closed || !agent || !dispatch.has(name) || !states.get(agent.session)?.mode) return
    if (busy(agent.session)) return '交接收尾期间禁止新委派或唤醒旧子。'
  }
  async function tools(exec, next) {
    if (!dispatch.has(exec.name)) return next()
    const reason = denial(exec)
    if (reason) return { kind: 'deny', reason }
    const result = await next()
    const changed = (result?.kind === 'allow' || result?.kind === 'ask') && denial(exec)
    return changed ? { kind: 'deny', reason: changed } : result
  }

  function start(info) {
    if (closed || !id(info?.id) || !id(info.runId)) return
    sidebar.start(info)
    const child = info.local === true ? ctx.agents.get(info.id) : undefined
    const session = child?.session
    const parent = ctx.agents.get(info.parentSessionId ?? session?.header.parentSession)
    if (!live(parent)) return
    const above = runs.get(parent.id)
    const root = above?.child === parent ? above.root : parent
    const state = states.get(root.session)
    const mode = state?.mode
    if (!mode || above && above.mode !== mode || state.seen.has(info.runId)) return
    state.seen.add(info.runId)
    const old = runs.get(info.id)
    if (old) { old.invalid = old.quiet = true; return }
    const local = live(child) && session.header.origin === 'subagent' && session.header.parentSession === parent.id &&
      session.header.delegationDepth === (parent.session.header.delegationDepth ?? 0) + 1
    const run = { info, root, parent, mode, child, session, above, results: [], invalid: !local,
      quiet: !local || busy(root.session), next: session?.seq, turn: 0, nudges: 0 }
    runs.set(info.id, run)
  }

  // 消息必须属于原收件箱、通过 pre-step 且确实写入本会话。外层拒绝或准备模型时取消不切换模式。
  function commit(s, event) {
    const draft = pending.get(s)
    if (!draft || event.seq < draft.from) return
    if (event.type === 'turn/end' || event.type === 'step/end') { pending.delete(s); return }
    if (event.type !== 'user/message' || event.data.id !== draft.messageId || draft.signal?.aborted || !live(draft.agent) ||
        event.data.source?.rpcId !== draft.rpcId || command(event.data) !== draft.on) return
    pending.delete(s)
    let state = states.get(s)
    if (!state) states.set(s, state = { requests: new Set(), seen: new Set() })
    state.requests.add(draft.rpcId)
    if (draft.on) state.mode ??= {}
    else state.mode = undefined
  }

  function observe(s, event) {
    if (closed || !Number.isSafeInteger(event?.seq) || event.seq < (s.firstLiveSeq ?? 0) ||
        event.seq < (s.inheritedEventCount ?? 0) || s.isOwnSeq?.(event.seq) === false) return
    const { type, data, seq } = event
    if (pending.has(s)) commit(s, event)
    if (type === 'turn/end' && data.reason?.kind === 'aborted' && states.get(s)?.mode) {
      for (const r of runs.values()) if (r.root.session === s) r.quiet = true
    }
    const r = runs.get(s.id)
    if (!r || r.session !== s || r.invalid || seq < r.next || !live(r.child)) return
    r.next = seq + 1
    if (type === 'turn/start') {
      if (!positive(data.turn) || data.turn <= r.turn || r.open) return
      r.turn = data.turn; r.open = true; r.totals = undefined; r.complete = false
    } else if (type === 'user/message') {
      const sender = data.source
      if (sender?.kind === childHandoff) r.quiet = true
      if (['user', 'agent-message'].includes(sender?.kind)) {
        if (!r.assigned && assigned(r, data)) r.assigned = true
        else r.quiet = true // 有追补、停写指示或其他用户输入，不自动追加步骤。
      }
    } else if (r.open && data?.turn === r.turn) {
      if (type === 'step/start' && positive(data.step) && !r.step) {
        r.step = data.step; r.canContinue = false
      } else if (type === 'assistant/message' && r.step && data.step === r.step) {
        const m = data.message, text = words(m)
        const capped = data.stream?.some(p => p.chunk?.type === 'finish' && p.chunk.reason?.kind === 'max-tokens')
        if (capped || data.interrupted || /【蜂群停止】|已取消|已停写|受阻|无法继续|需要授权|没有实质/.test(text)) r.quiet = true
        r.canContinue = m?.source?.kind === 'model' && !!text && !m.content.some(p => p.type === 'tool-call')
      } else if (type === 'step/end' && data.step === r.step) {
        r.step = undefined
      } else if (type === 'turn/end') {
        // subagent/end 通知时宿主可能已释放子会话，在本轮结束时保留本会话自身统计。
        r.totals = swarmTotals(ctx, s)
        r.noResponse = false
        if (failedTurn(data.reason)) {
          let i = seq - 1
          const floor = s.inheritedEventCount ?? 0
          while (i >= floor && !modelResponded(s.eventAt(i))) i--
          r.noResponse = i < floor
        }
        r.open = false; r.complete = !r.step && data.reason?.kind === 'completed'
        if (!r.complete) r.failed = r.quiet = true
      }
    }
  }

  function assigned(r, m) {
    const from = m.source
    return from?.kind === 'agent-message' ? from.senderSessionId === r.parent.id :
      from?.kind === 'user' && r.info.parentSessionId == null && !from.rpcId && !from.principal
  }

  function stopping({ agent, turn, signal }) {
    const r = runs.get(agent.id)
    if (closed || !r || r.child !== agent || !r.open || r.turn !== turn || !r.assigned || !r.canContinue ||
        signal.aborted || agent.status !== 'running' || relay.sessions?.childClosing?.(agent) || r.step || r.nudges >= 2 ||
        agent.inbox.nextStep.length || agent.inbox.nextTurn.length || !active(r)) return
    const stats = swarmTotals(ctx, r.session)
    // 同一轮内追加步骤不会增加轮数。
    const minimum = currentMinimum()
    if (!stats || stats.steps >= minimum) return
    if (r.nudges && stats.steps <= r.at + 1) return
    r.nudges++; r.at = stats.steps; r.canContinue = false
    const value = progress(stats, requiredTurns(minimumTurns()), minimum)
    agent.steer(notice(`会话累计 ${value}，尚未达标`,
      `会话累计 ${value}。仅在原范围内还有实质验证可做时继续，例如复核未覆盖的边界、负例和回归；保留已完成结果并汇报证据。` +
      '若已无必要工作、受阻、取消或需交接，以【蜂群停止】说明未达标原因，勿空转、重派或扩大权限。'))
  }

  // 原生结算先投递后发布 end。按回执 ID 绑定该次驻留，不用子代理自报，不唤醒父会话。
  function inserted({ agent, message }) {
    if (message?.source?.kind !== 'subagent-settled') return
    const r = runs.get(message.source.senderSessionId)
    if (r && agent === r.parent && message.id) r.receipt = message.id
  }
  function finish(info) {
    sidebar.finish(info)
    const r = runs.get(info?.id)
    if (!r || ['runId', 'provider', 'local', 'parentSessionId'].some(k => r.info[k] !== info[k])) return
    runs.delete(info.id)
    // 收件前可能切换门槛。只留当次原生证据，连同后代一起在每次汇总时判定。
    const totals = !r.invalid && r.assigned ? r.totals : undefined
    const normal = !r.open && r.complete && !r.failed && info.stopReason === 'completed'
    const rows = [{ id: info.id, totals, normal, skip: !r.invalid && r.noResponse }, ...r.results]
    if (r.above) r.above.results.push(...rows)
    if (!r.receipt || !live(r.parent)) return
    let inbox = receipts.get(r.parent)
    if (!inbox) receipts.set(r.parent, inbox = new Map())
    inbox.set(r.receipt, { child: info.id, rows })
  }
  function report({ id, totals, normal, skip }, turns, minimum = currentMinimum()) {
    if (skip) return { text: `${id}：未收到模型响应，不计入核验`, problem: false }
    if (!totals) return { text: `${id}：无法核验步数和轮数，不能认定达标`, problem: true }
    const problem = !meetsMinimum(totals, turns, minimum)
    const text = `${id}：${progress(totals, turns, minimum)}，${problem ? '未达标' : '达标'}${normal ? '' : '（本次未正常结算）'}`
    return { text, problem }
  }

  async function beforeStep(payload, next) {
    let decision = await next()
    if (closed || payload.signal?.aborted || decision?.kind !== 'enter') return decision
    const { agent, messages, signal } = payload
    if (!live(agent)) return decision
    const { enabled, restart } = await scope.step(payload)
    if (closed || signal?.aborted || !live(agent)) return decision
    if (restart && !decision.startsRequestSeries) decision = { ...decision, startsRequestSeries: true }
    if (!decision.messages?.length) return decision
    const s = agent.session, notes = [], state = states.get(s), run = runs.get(agent.id)
    const claimed = messages.filter(m => decision.messages.includes(m))
    const inbox = receipts.get(agent)
    const results = [], turns = requiredTurns(minimumTurns()), minimum = currentMinimum()
    for (const m of claimed) {
      if (m.source?.kind !== 'subagent-settled') continue
      const result = inbox?.get(m.id)
      if (result && result.child === m.source.senderSessionId) {
        for (const row of result.rows) results.push(report(row, turns, minimum))
        inbox.delete(m.id)
      } else if (state?.mode || run) results.push({ text: '有原生结算无法核验本会话的步数和轮数，不计达标', problem: true })
    }
    if (results.length) {
      const summary = results.length === 1 ? results[0].text : `${results.length} 项，${results.filter(line => line.problem).length} 项未达标或无法核验`
      notes.push(notice(`蜂群核验：${summary.slice(0, 100)}`, results.map(line => line.text).join('；') + '。请如实汇报，不以步数或轮数代替验收，不为凑数重派。'))
    }
    if (main(s)) {
      const job = relay.records.get(s.id)
      const m = claimed.findLast(m => owner(m) && m.source.rpcId !== job?.sourceRequest && !state?.requests.has(m.source.rpcId) && command(m) !== undefined)
      const on = m && command(m)
      if (m) pending.set(s, { agent, signal, messageId: m.id, rpcId: m.source.rpcId, on, from: s.seq })
      if (on === false) notes.push(notice('蜂群模式已退出', '已退出蜂群模式。不会自动中断或重新派发既有子任务。'))
      else if (on || state?.mode && (payload.step === 1 || claimed.some(owner))) {
        if (busy(s)) notes.push(notice('蜂群让位于主交接', '交接优先：只按现有进度写单并回执。'))
        else if (enabled) {
          const text = promptText('swarmLead')
          if (text) notes.push(notice('蜂群模式已开启', text))
        }
      }
    } else if (enabled && run?.child === agent && !run.assigned && active(run) && claimed.some(m => assigned(run, m)) &&
        !decision.messages.some(m => m.source?.kind === childHandoff)) {
      const text = promptText('swarmWorker')
      if (text) notes.push(notice('蜂群子代理', text))
    }
    return notes.length ? { ...decision, messages: [...decision.messages, ...notes] } : decision
  }

  const off = []
  ctx.effect(() => () => {
    closed = true
    for (const dispose of off) if (typeof dispose === 'function') dispose()
    runs.clear()
  })
  for (const [name, handler] of [['subagent/start', start], ['subagent/end', finish], ['agent/inbox/inserted', inserted],
    ['session/event', observe], ['agent/turn-stopping', stopping]]) {
    off.push(ctx.on(name, (...args) => {
      try { handler(...args) } catch { console.warn('[老Mon] 蜂群事件无法核实，未追加操作。') }
    }))
  }
  off.push(ctx.on('agent/pre-step', beforeStep), ctx.on('tools/pre-execute', tools))
  // 支持工具守卫的宿主会在审批结束后再次检查；旧版仍由上述 pre-execute 限制。
  off.push(ctx.get?.('tools')?.guard?.(denial))
  if (relay.sessions) relay.sessions.moveSwarm = (parent, next, ids) => {
    const state = states.get(parent.session)
    if (!state?.mode || !ids.size) return
    states.set(next.session, { mode: state.mode, requests: new Set(), seen: new Set(state.seen) })
    for (const r of runs.values()) if (r.root === parent) {
      if (r.parent === parent && !ids.has(r.info.id)) continue
      r.root = next
      if (r.parent !== parent) continue
      r.parent = next
      if (r.info.parentSessionId != null) r.info = { ...r.info, parentSessionId: next.id }
    }
  }
  return sidebar.check
}
