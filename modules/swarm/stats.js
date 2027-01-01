// sessionStats 含分支的继承前缀。普通会话直接用原生投影，分支只读自己的
// step/end；同一轮只计一次，重新激活仍从继承边界而非 firstLiveSeq 起算。
const natural = n => Number.isSafeInteger(n) && n >= 0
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
