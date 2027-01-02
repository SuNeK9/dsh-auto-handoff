// sessionStats 含分支的继承前缀。普通会话直接用原生投影，分支只读自己的
// step/end；同一轮只计一次，重新激活仍从继承边界而非 firstLiveSeq 起算。
const natural = n => Number.isSafeInteger(n) && n >= 0

import { checkpointId, isAstra } from '../resume/core.js'
import { matchesModel, originalEngine } from '../resume/resume.js'
export { marker, checkpointId } from '../resume/core.js'

// 时间和用量只从同一条已落地的回复读取，重试前的 attempt、工具执行、尾部结算均不属于生成时间。
function decodeReading({ stream, usage, interrupted }) {
  if (interrupted || !Array.isArray(stream)) return
  let first, last, reported
  function token(time) {
    first ??= time
    last = time
  }
  for (const record of stream) {
    if (record.type === 'chunk') {
      const c = record.chunk
      if (c.type === 'usage') reported = c.usage?.outputTokens
      if ((c.type === 'text-delta' || c.type === 'reasoning-delta') && c.text ||
          c.type === 'tool-call-delta' && (c.name || c.argumentsDelta)) token(record.time)
      continue
    }
    // 紧凑流的 dt 是相邻两块之间的时间差，而非相对第一块的偏移。
    const tool = record.type === 'tool-call-chunks'
    const fragments = tool ? record.args : record.texts
    if (!fragments) continue
    // 紧凑记录只需要两个端点；中间的每个片段无需再判空或调用 token。
    let end = fragments.length - 1
    const named = tool && record.name
    if (!named) while (end >= 0 && !fragments[end]) end--
    if (end < 0) continue
    let time = record.time0, i = 0
    while (first == null && i <= end) {
      if (i) time += record.dt[i - 1]
      if (named || fragments[i]) first = time
      i++
    }
    for (let j = Math.max(1, i); j <= end; j++) time += record.dt[j - 1]
    last = time
  }
  const tokens = usage?.outputTokens ?? reported
  // 单包、零时长或无用量时，分子分母一起跳过，不能把这些 token 摊到其他步骤上。
  if (natural(tokens) && tokens > 0 && natural(first) && natural(last) && last > first) return { tokens, ms: last - first }
}

// 只附加独立的显示投影，不改宿主累计轮步、交接判定或续接基准。
const activitySchema = { parse(value) {
  if (![value.floor, value.ownSteps, value.ownTurns, value.turnSteps, value.segmentSteps, value.decodeTokens, value.decodeMs].every(natural) ||
      value.turn !== null && !natural(value.turn)) throw new Error('会话统计数据无效')
  return value
} }
export const activityProjection = {
  key: 'monActivity', stateVersion: 3, stateSchema: activitySchema,
  init: (_header, floor = 0) => ({ floor, turn: null, ownSteps: 0, ownTurns: 0, turnSteps: 0, segmentSteps: 0, decodeTokens: 0, decodeMs: 0 }),
  apply(state, event) {
    const { type, data, seq } = event
    if (seq < state.floor) return state
    if (type === 'step/end') {
      const turn = data.turn, previous = turn === state.turn ? state.turnSteps : 0
      return { ...state, turn, ownSteps: state.ownSteps + 1, ownTurns: state.ownTurns + (previous === 0 ? 1 : 0),
        turnSteps: previous + 1, segmentSteps: state.segmentSteps + 1 }
    }
    if ((type === 'turn/start' || type === 'step/start') && data.turn !== state.turn) return { ...state, turn: data.turn, turnSteps: 0 }
    if (type === 'user/message' && checkpointId(event)) return { ...state, segmentSteps: 0 }
    if (type === 'assistant/message') {
      const reading = decodeReading(data)
      if (reading) return { ...state, decodeTokens: state.decodeTokens + reading.tokens, decodeMs: state.decodeMs + reading.ms }
    }
    return state
  },
  wire: { viewSchema: activitySchema, view: state => state },
}
const liveCounts = new WeakMap()
const totals = s => ({ steps: s.steps, turns: s.turns })
const initial = floor => ({ floor, next: floor, steps: 0, turns: 0 })

function add(state, event) {
  if (!event || event.seq != null && event.seq !== state.next) return false
  if (event.type === 'step/end') {
    const turn = event.data?.turn
    if (!natural(turn)) return false
    if (turn !== state.lastTurn) state.turns++
    state.lastTurn = turn
    state.steps++
  }
  state.next++
  return true
}

export function ownStats(session, stats, end = session.seq) {
  const floor = session.inheritedEventCount ?? (session.header?.isSeeded ? undefined : 0)
  if (!natural(stats?.steps) || !natural(stats.turns)) return
  if (floor === 0) return totals(stats)
  if (!natural(floor) || !natural(end) || end < floor) return
  let state = liveCounts.get(session)
  if (!state || state.floor !== floor || state.next > end) state = initial(floor)
  while (state.next < end) {
    const event = session.eventAt ? session.eventAt(state.next) : session.events?.[state.next]
    if (!add(state, event)) return
  }
  liveCounts.set(session, state)
  return totals(state)
}

// 冷快照的 cursor 为最后一条事件的序号。0.2 提供 events，后续版本用 data.readEvents。
export async function observedStats(view) {
  const projections = view.projections, stats = projections?.values?.sessionStats
  if (projections?.error || projections?.meta?.sessionStats?.error || !natural(stats?.steps) || !natural(stats.turns)) return
  const source = view.data ?? view, floor = view.inheritedEventCount ?? source.inheritedEventCount ?? (view.header?.isSeeded ? undefined : 0)
  if (floor === 0) return totals(stats)
  const end = view.cursor + 1
  if (!natural(floor) || !natural(end) || end < floor) return
  // 全量观察已将 monActivity 折叠至各自水位。只认与原生统计同步、同版本和同继承
  // 边界的自身计数；旧宿主、未注册或滞后的投影仍逐页核算，不能用含继承的总值。
  const meta = projections.meta, activity = projections.values.monActivity, row = meta?.monActivity
  if (row?.registered && !row.error && row.stateVersion === activityProjection.stateVersion &&
      projections.asOfSeq === view.cursor && row.seq === view.cursor && meta.sessionStats?.seq === view.cursor &&
      meta.sessionStats.registered && activity?.floor === floor) {
    const { ownSteps: steps, ownTurns: turns } = activity
    if (natural(steps) && steps <= end - floor && steps <= stats.steps && stats.steps - steps <= floor &&
        natural(turns) && turns <= stats.turns && turns <= steps && (steps === 0 || turns > 0)) return { steps, turns }
  }
  const state = initial(floor)
  if (!source.readEvents && !source.snapshotEvents) {
    // 0.2 的事件数组可能已冻结，按序号读取，避免每 128 项切一次片。
    const events = source.events
    while (state.next < end) if (!add(state, events?.[state.next])) return
    return totals(state)
  }
  while (state.next < end) {
    const a = state.next, b = Math.min(end, a + 128)
    const events = source.readEvents ? await source.readEvents(a, b) : source.snapshotEvents(a, b)
    if (events?.length !== b - a) return
    for (let i = 0; i < events.length; i++) if (!add(state, events[i])) return
  }
  return totals(state)
}

// 只识别实际请求的模型段；提供商路径和 Astral 等相近名字不属于 Astra。
function listAstra(name) {
  const model = typeof name === 'string' && name.slice(name.lastIndexOf('/') + 1)
  return isAstra(model) && /(?:^|[^a-z])astra(?![a-z])/i.test(model)
}

// 0.2 列表直接含 id。0.3+ 原生结果只保留从根起算的名字，按宿主目录一次性
// 关联到会话，不能按行号、末段名字、描述或调用者自己的直系目录猜测。
async function listMembers(runtime, agent, signal) {
  const root = runtime.rootOf(agent), members = new Map()
  for (const entry of await runtime.listDescendants(root.id, signal)) {
    if (entry.kind !== 'child' || entry.mode !== 'continuable') continue
    const name = entry.path ?? entry.id
    members.set(name, members.has(name) ? null : entry)
  }
  return members
}

const service = (ctx, name) => ctx.get ? ctx.get(name) : ctx[name]

export async function matchesAgentModel(ctx, sessions, route, signal) {
  if (!route?.provider || !route.model || signal?.aborted) return false
  try {
    return await matchesModel(service(ctx, 'llm'), sessions,
      { provider: route.provider, model: route.model, signal }, listAstra)
  } catch { return false }
}

// 0.3+ 的 summaryKeys 在投影注册表换代时更换实例（sessionStats 本身不进摘要）。
// 只在本次挂载、本存储和查询服务内复用冷计数；目录水位不能证明日志没有追加。
function listGeneration(ctx, memo, query) {
  if (!memo || !query || memo.closed) return
  try {
    const store = service(ctx, 'sessionPersistence')
    const keys = store?.identity && typeof store.stat === 'function' && ctx.sessionProjections?.summaryKeys?.()
    if (keys instanceof Set && keys.has('monActivity')) {
      const engine = originalEngine(query), saved = memo.generation
      if (saved?.identity === store.identity && saved.keys === keys && saved.engine.deref() === engine) return saved
      return memo.generation = { identity: store.identity, keys, engine: new WeakRef(engine), rows: new Map() }
    }
  } catch { /* 无法核实服务代次时仍走原生观察。 */ }
  memo.generation = undefined
}

// 只读一个子代理，驻留用同步投影，冷档在分支计数完成后才释放。未知数值不补零。
export async function readAgentStats(ctx, sessions, id, parentId, signal, memo) {
  function belongs(header) {
    const h = sessions?.ownership?.headerOf?.(header) ?? header
    return h?.id === id && h.origin === 'subagent' && h.parentSession === parentId
  }
  function valid(header, snap, cursor) {
    const meta = snap?.meta?.sessionStats
    return belongs(header) && snap?.values && !snap.error && !meta?.error && meta?.registered !== false &&
      (snap.asOfSeq == null || snap.asOfSeq === cursor)
  }
  function fromLive(live) {
    memo?.generation?.rows.delete(id)
    const p = ctx.sessionProjections, snap = (p.getProjections ?? p.snapshot).call(p, live, ['sessionStats'])
    if (valid(live.header, snap, live.seq - 1)) return ownStats(live, snap.values.sessionStats)
  }
  try {
    if (signal?.aborted) return
    const live = ctx.sessions.get(id)
    if (live) return fromLive(live)
    let query = service(ctx, 'sessionQuery')
    const generation = listGeneration(ctx, memo, query), rows = generation?.rows, saved = rows?.get(id)
    if (saved && saved.parentId === parentId) {
      let stat
      try { stat = await service(ctx, 'sessionPersistence').stat(id, { signal }) }
      catch { /* 不能用上次计数，交给原生查询处理。 */ }
      if (signal?.aborted || memo.closed) return
      // 与宿主观察器一样，查修订期间新驻留的会话优先。
      const attached = ctx.sessions.get(id)
      if (attached) return fromLive(attached)
      query = service(ctx, 'sessionQuery')
      if (generation === listGeneration(ctx, memo, query) && rows.get(id) === saved && stat?.revision === saved.revision &&
          stat.header?.createdAt === saved.createdAt && belongs(stat.header)) return saved.stats
    }
    if (saved && rows.get(id) === saved) rows.delete(id)
    const cold = await query?.observeSession(id, { signal })
    if (!cold) return
    let stats, entry
    try {
      if (!valid(cold.header, cold.projections, cold.cursor)) return
      stats = await observedStats(cold)
      const meta = cold.projections.meta?.sessionStats
      if (rows && stats && cold.source === 'prepared' && typeof cold.revision === 'string' && cold.revision &&
          natural(cold.header.createdAt) && natural(cold.cursor) && cold.persistedEventCount === cold.cursor + 1 &&
          cold.projections.asOfSeq === cold.cursor && meta?.registered && meta.seq === cold.cursor) {
        entry = { parentId, createdAt: cold.header.createdAt, revision: cold.revision, stats }
      }
    } finally { cold[Symbol.dispose]?.() }
    if (entry && !memo.closed && !signal?.aborted && memo.generation === generation && !rows.has(id)) {
      if (rows.size >= 256) rows.delete(rows.keys().next().value)
      rows.set(id, entry)
    }
    return stats
  } catch { /* 单个冷记录损坏、缺失或投影不可读时保留原行。 */ }
}

export function agentShortfall(stats, steps, turns) {
  if (!natural(stats?.steps) || !natural(stats.turns) || !natural(steps) || !natural(turns) || !steps || !turns ||
      stats.steps >= steps && stats.turns >= turns) return ''
  return `【未达标：${stats.steps}/${steps} 步、${stats.turns}/${turns} 轮】`
}

export function installAgentList(ctx, { sessions, minimumSteps, minimumTurns }) {
  const memo = { closed: false }
  const off = ctx.on('tools/post-execute', async (exec, result, next) => {
    if (exec.name !== 'list_agents' || !exec.agent || result.isError) return next()
    const decision = await next()
    if (memo.closed || decision.kind !== 'accept' || Object.hasOwn(decision, 'value') || Object.hasOwn(decision, 'content')) return decision
    const { agent, signal } = exec, { value } = result
    const legacy = Array.isArray(value), rows = legacy ? value : value?.agents
    if (!Array.isArray(rows) || !rows.length || signal?.aborted) return decision
    try {
      // 三代均在工具执行前记录本步实际请求头；下步选模、父模型和子模型均不能代替它。
      const route = agent.session.requestHeader?.()?.config
      if (!await matchesAgentModel(ctx, sessions, route, signal) || memo.closed) return decision
      const members = legacy ? null : await listMembers(service(ctx, 'subagents'), agent, signal)
      const steps = minimumSteps(), turns = minimumTurns(), field = legacy ? 'label' : 'description'
      let changed
      for (const [index, row] of rows.entries()) {
        if (memo.closed || signal?.aborted) return decision
        if (row?.status !== 'running' && row?.status !== 'inactive') continue
        const member = legacy ? row : members.get(row.name)
        if (member?.kind !== 'child' || !member.id || !legacy && row.description !== undefined && row.description !== member.label) continue
        const parentId = legacy ? row.parent ?? agent.id : member.parentId
        const stats = await readAgentStats(ctx, sessions, member.id, parentId, signal, legacy ? undefined : memo)
        const mark = agentShortfall(stats, steps, turns)
        if (!mark) continue
        changed ??= [...rows]
        changed[index] = { ...row, [field]: row[field] ? `${mark} ${row[field]}` : mark }
      }
      // 仅替换成功值，交给各版本原生 schema 校验、渲染；不拼接或解析显示文本。
      if (changed && !memo.closed && !signal?.aborted) return { ...decision, value: legacy ? changed : { ...value, agents: changed } }
    } catch { /* 选模或目录服务不可用不影响原生列表。 */ }
    return decision
  })
  function close() {
    if (memo.closed) return
    memo.closed = true
    memo.generation = undefined
    off?.()
  }
  ctx.effect(() => close)
  return close
}
