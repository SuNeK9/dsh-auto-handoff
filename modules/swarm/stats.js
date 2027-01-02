// sessionStats 含分支的继承前缀。普通会话直接用原生投影，分支只读自己的
// step/end；同一轮只计一次，重新激活仍从继承边界而非 firstLiveSeq 起算。
const natural = n => Number.isSafeInteger(n) && n >= 0

import { checkpointId } from '../resume/core.js'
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
    let time = record.time0
    for (let i = 0; i < fragments.length; i++) {
      if (i) time += record.dt[i - 1]
      if (fragments[i] || (tool && record.name)) token(time)
    }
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
  const state = initial(floor)
  while (state.next < end) {
    const a = state.next, b = Math.min(end, a + 128)
    const events = source.readEvents ? await source.readEvents(a, b)
      : source.snapshotEvents ? source.snapshotEvents(a, b) : source.events?.slice(a, b)
    if (events?.length !== b - a) return
    for (const event of events) if (!add(state, event)) return
  }
  return totals(state)
}
