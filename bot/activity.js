// 活动只记录事件元数据。模型原文、推理、工具入参/结果与错误详情不进入日志。
import { ownStats } from '../modules/swarm/stats.js'
import { readProjections } from '../modules/children/evidence.js'

export const natural = n => Number.isSafeInteger(n) && n >= 0
const identifier = value => typeof value === 'string' && /^[A-Za-z][\w.:-]*(?:\/[\w.:-]+)*$/.test(value) &&
  value.length <= 80 && !/(?:token|secret|password|api[_-]?key|sk[-_]|bearer)/i.test(value) ? value : ''
const actions = { list: '列出', describe: '查看', execute: '执行', manual: '发起', retry: '重试', status: '查询',
  continue: '继续', cancel: '取消', setAuto: '设置自动交接' }
export function operation(name, input, label) {
  const action = Object.hasOwn(actions, input?.action) ? actions[input.action] : ''
  const detail = name === 'dsh_tool' ? [action, identifier(input?.name)].filter(Boolean).join(' ') :
    name === 'dsh_ui' ? identifier(input?.action) : name === 'dsh_handoff' ? action :
      ['dsh_describe', 'dsh_call'].includes(name) ? identifier(input?.endpoint) : ''
  return [label, detail].filter(Boolean).join(' · ')
}

const transfers = {
  idle: '未发起交接', requesting: '正在请求交接', waiting: '已发送交接请求，原会话处理中', creating: '核验并创建接力会话',
  sending: '正在投递接力消息', paused: '交接已暂停，请核对', done: '交接成功，新会话已接收',
  cancelled: '交接已取消', completed: '原任务已完成，无需切换会话',
}
function transfer(row) {
  if (!row || !Object.hasOwn(transfers, row.phase)) return
  const { sessionId, id, phase } = row
  const label = phase === 'waiting' && row.correcting ? '已请求原会话补正' : transfers[phase]
  return { sessionId, id, phase, label, pending: ['requesting','waiting','creating','sending'].includes(phase) }
}
// 回答结束不表示交接结束。每次读取只跟踪原交接 id，不能将下一次交接的结果归给上一轮。
export function viewActivity(activity, lookup) {
  if (!activity) return
  // 活动的事件、代理读数及交接状态均为扁平记录。返回独立副本，避免为每轮
  // 普通状态读取走一遍通用序列化；仍按本次原交接 id 刷新未结束的活动。
  const prior = activity.handoff
  const view = { ...activity, events: activity.events.map(e => ({ ...e })),
    ...(activity.agent && { agent: { ...activity.agent } }), ...(prior && { handoff: { ...prior } }) }
  if (!prior?.pending || !prior.id || !lookup) return view
  try {
    const current = transfer(lookup(prior.sessionId))
    view.handoff = current?.id === prior.id ? current : { label: '原交接记录已更替', pending: false }
  } catch { view.handoff = { label: '交接状态暂不可用', pending: false } }
  return view
}

export function activityLog(now, initial, lookup) {
  const start = now(), events = []
  let models = 0, revision = 0, agent, handoff, lastGroup
  function record(source, label) {
    const prev = events.at(-1), ms = Math.max(0, now() - start)
    revision++
    // 逐字输出压成一段；离散的同名调用、步骤、消息仍保留各自的时间。
    const group = label.match(/^(正在回复|正在思考|正在准备工具调用)(?: · |$)/)?.[1]
    if (group && group === lastGroup && source === prev.source) Object.assign(prev, { label, ms })
    else {
      events.push({ source, label, ms })
      if (events.length > 48) events.shift()
      lastGroup = group
    }
  }
  record('管家', initial)
  return {
    progress(label, tool, detail) {
      if (detail?.model) models++
      record('管家', tool ? `${label} · ${tool}` : label)
      const next = transfer(detail?.handoff)
      if (next) { handoff = next; record('交接', next.label) }
    },
    native(state) { agent = state; record('Agent', state.label) },
    snapshot(result) {
      const ms = Math.max(0, now() - start)
      return viewActivity({ revision, models, ms, events, ...(agent && { agent }), ...(handoff && { handoff }), ...(result && { result }) }, lookup)
    },
  }
}

const terminal = { completed: '本轮完成', aborted: '本轮已取消', cancelled: '本轮已取消', error: '本轮失败', failed: '本轮失败',
  blocked: '本轮受阻', 'max-tokens': '本轮达到输出上限', interrupted: '本轮中断', forked: '本轮已分支' }
const labels = { 'turn/start': '开始新一轮', 'step/start': '开始执行步骤', 'step/end': '步骤结束',
  'assistant/attempt': '模型尝试结束', 'compaction/start': '正在压缩上下文', 'compaction/summary': '已生成上下文摘要',
  'compaction/end': '压缩结束', 'subagent/catalog': '已登记子代理' }
function describe(type, data, calls) {
  if (type === 'tool/call') {
    const name = identifier(data.name) || '工具'
    calls.set(data.callId, name)
    return `正在执行 · ${name}`
  }
  if (type === 'tool/result') {
    const id = data.message?.toolCallId, name = calls.get(id) || '工具'
    calls.delete(id)
    return `${name} · ${data.message?.isError || data.error ? '执行失败' : '已返回'}`
  }
  if (type === 'user/message') return data.source?.kind === 'agent-message' ? '收到代理消息' :
    data.source?.kind === 'local-auto-handoff-child-alert' ? '收到子代理限额报告' : '收到消息'
  if (type === 'assistant/message') {
    if (data.interrupted) return '回复中断'
    const chars = data.message?.content?.reduce((n, b) => n + (b.type === 'text' && typeof b.text === 'string' ? b.text.length : 0), 0)
    return chars ? `已发出消息 · ${chars} 字` : '收到模型消息'
  }
  if (type === 'turn/end') return Object.hasOwn(terminal, data.reason?.kind) ? terminal[data.reason.kind] : '本轮结束，结果未知'
  if (Object.hasOwn(labels, type)) return labels[type]
}

function stats(ctx, session) {
  try {
    const { sessionStats } = readProjections(ctx, session, ['sessionStats'])
    const s = session.inheritedEventCount > 0 || session.header?.isSeeded ? ownStats(session, sessionStats) : sessionStats
    return { ...(natural(s?.steps) && { steps: s.steps }), ...(natural(s?.turns) && { turns: s.turns }) }
  } catch { return {} }
}

// 只订阅本次请求指向的真实会话，事件与流共用同一个活动日志。流可从中段接入。
export function observeAgent(ctx, source, publish) {
  if (!source?.id || !ctx.on) return
  const calls = new Map(), off = []
  let live = true, session, seq = -1, revision = -1, attempt, index = -1, ended = false, turn, step, totals = {}
  function accepts(s) {
    if (!live || !s || s.id !== source.id || (source.createdAt != null && s.header?.createdAt !== source.createdAt)) return false
    if (ctx.sessions?.get && ctx.sessions.get(s.id) !== s) return false
    if (source.workspace != null && ctx.workspaceRegistry?.list) {
      const owners = ctx.workspaceRegistry.list().filter(w => w.sessionIds.includes(s.id))
      if (owners.length > 1 || (owners[0]?.id ?? '') !== source.workspace) return false
    }
    return (session ??= s) === s
  }
  function show(label, data) {
    if (!label) return
    if (natural(data?.turn)) turn = data.turn
    if (natural(data?.step)) step = data.step
    publish({ label, ...totals, ...(turn != null && { turn }), ...(step != null && { step }) })
  }
  function event(s, e) {
    if (!accepts(s) || !natural(e?.seq) || e.seq <= seq || e.seq < s.firstLiveSeq) return
    seq = e.seq
    if (e.type === 'turn/start') { step = undefined; ended = false; calls.clear() }
    if (e.type === 'turn/end') ended = true
    const label = describe(e.type, e.data, calls)
    if (!label) return
    totals = stats(ctx, s)
    show(label, e.data)
  }
  let owner
  function frame({ agent, frame: f }) {
    if (!accepts(agent?.session) || ended || !natural(f?.revision) || !f.attemptId ||
        (ctx.agents?.get && ctx.agents.get(source.id) !== agent)) return
    if (owner !== agent) {
      owner = agent; revision = -1; attempt = undefined; index = -1
    }
    if (f.revision <= revision) return
    if (attempt !== f.attemptId) {
      if (attempt && f.type !== 'start') return
      attempt = f.attemptId; index = -1
      if (!Object.keys(totals).length) totals = stats(ctx, session)
    }
    revision = f.revision
    if (f.type === 'start') return show('正在请求模型', f)
    if (f.type === 'end') { index = Infinity; return }
    if (f.type !== 'chunk' || !natural(f.index) || f.index <= index) return
    index = f.index
    const chunk = f.chunk, type = chunk?.blockType ?? chunk?.block?.type ?? chunk?.type?.replace(/-delta$/, '')
    if (type === 'reasoning') show('正在思考')
    if (type === 'text') show('正在回复')
    if (type === 'tool-call') show('正在准备工具调用' + (identifier(chunk.name) ? ` · ${chunk.name}` : ''))
  }
  const safe = fn => (...args) => { try { fn(...args) } catch { /* 观测不能干预宿主执行 */ } }
  for (const [name, fn] of [['session/event', event], ['agent/assistant-stream', frame]]) {
    try { off.push(ctx.on(name, safe(fn))) } catch { /* 旧版可仅有持久事件 */ }
  }
  return () => { live = false; for (const stop of off) if (typeof stop === 'function') safe(stop)() }
}
