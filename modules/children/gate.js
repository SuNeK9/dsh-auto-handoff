import { busy, catalog, checkTree, id, readProjections, report, service, uncertain } from './evidence.js'
import { closedRound } from './rounds.js'

const natural = n => Number.isSafeInteger(n) && n >= 0
const modes = new Set(['continuable', 'one-shot', 'external'])
const treeError = '无法核实旧会话的全部子代理和嵌套后代，请检查目录与运行状态，暂勿重派'
const changed = '旧会话的分工或后台作业已变化，请重新核对后重试'
const mainChanged = '主会话或其后台作业已变化，请重新核对后重试'
const jobs = '后台作业缺少同一作业的可靠结算，请先核清，勿重派'
const history = '无法核实子代理自有历史或停写状态，已暂停交接'
const keys = ['subagent', 'subagentCatalog', 'inbox', 'subagentTiming', 'goal']
class GateError extends Error {}
const deny = message => { throw new GateError(message) }
// 仅明确还在执行/释放的状态可以自动等待；目录损坏、作业证据冲突等不能靠重试放行。
function wait(message, owner) {
  throw Object.assign(new GateError(owner ? `${message}（${owner}）` : message), { code: 'HANDOFF_WAIT' })
}

function tree(root, rows) {
  const nodes = new Map([[root, { id: root, depth: 0, children: [] }]])
  if (!Array.isArray(rows)) deny(treeError)
  for (const row of rows) {
    const parent = nodes.get(row?.parentId)
    if (!id(row?.id) || nodes.has(row.id) || !parent || row.depth !== parent.depth + 1 ||
        row.kind !== 'child' || !modes.has(row.mode) || !['inactive', 'running'].includes(row.activity)) deny(treeError)
    nodes.set(row.id, { ...row, children: [] })
    parent.children.push(nodes.get(row.id))
  }
  for (const node of nodes.values()) if (node.depth && (node.hasChildren !== !!node.children.length ||
      node.mode === 'external' && node.hasChildren)) deny(treeError)
  return nodes
}

function matchCatalog(node, rows) {
  if (!Array.isArray(rows) || node.children.length !== rows.length) deny(treeError)
  for (const [i, child] of node.children.entries()) {
    const row = rows[i]
    if (row?.id !== child.id || row.mode !== child.mode || !natural(row.createdAt) ||
        (child.createdAt !== undefined && child.createdAt !== row.createdAt)) deny(treeError)
    child.createdAt = row.createdAt
  }
}

function contiguous(events, from, end) {
  if (!natural(from) || !natural(end) || !Array.isArray(events) || events.length !== end - from) deny(history)
  for (let i = 0; i < events.length; i++) {
    const e = events[i]
    if (e?.seq !== from + i || typeof e.type !== 'string' || !e.data) deny(history)
  }
  return events
}

async function liveEvents(s, end) {
  const from = s.inheritedEventCount
  const events = s.readEvents ? await s.readEvents(from, end) : s.snapshotEvents(from, end)
  return contiguous(events, from, end)
}

function identity(h, node) {
  if (h?.id !== node.id || h.createdAt !== node.createdAt || h.origin !== 'subagent' ||
      h.parentSession !== node.parentId || h.delegationDepth !== node.depth) deny(treeError)
}

function idleGoal(g) {
  return !g || (['paused', 'complete', 'blocked'].includes(g.phase) && g.activation !== 'armed')
}

// 列表中的 running 在三版宿主上都可能仅表示驻留。只读取现有实例，不发中断，不激活冷子。
function resident(ctx, node) {
  const session = ctx.sessions.get(node.id), agent = ctx.agents.get(node.id)
  if (!session || !agent) {
    if (session || agent || node.activity === 'running') wait('子代理正在清退', node.id)
    return
  }
  if (session.id !== node.id || agent.session !== session || agent.id !== node.id) deny(treeError)
  const end = session.seq
  const check = () => {
    if (ctx.sessions.get(node.id) !== session || ctx.agents.get(node.id) !== agent || session.seq !== end) {
      wait('子代理驻留已变化，等待复核', node.id)
    }
    if (agent.status !== 'idle') wait('子代理仍在运行或清退', node.id)
    const { nextStep, nextTurn } = agent.inbox ?? {}
    if (!Array.isArray(nextStep) || !Array.isArray(nextTurn)) deny(history)
    if (nextStep.length || nextTurn.length) wait('子代理有排队输入', node.id)
    const goals = service(ctx, 'goals')
    if (goals && !idleGoal(goals.get(agent))) deny('旧子代理仍有未停目标')
  }
  check()
  return { session, end, check }
}

// 不接受 teardown、仅请求 kill、重复登记、无原始登记的结算或其他所有者的报告。
function audit(events, owner, node, nodes) {
  const registered = new Map(), workflows = new Map(), queued = new Set(), team = new Map(), tasks = new Map()
  let children = 0
  for (const { type, data: d } of events) {
    if (type === 'job/registered') {
      if (!id(d.jobId) || d.owner !== owner || !natural(d.startedAt) || registered.has(d.jobId) ||
          typeof d.kind !== 'string' || !d.kind) deny(jobs)
      registered.set(d.jobId, { startedAt: d.startedAt, kind: d.kind })
    } else if (type === 'job/settled') {
      const start = registered.get(d.jobId)
      if (!start || d.owner !== owner || start.startedAt !== d.startedAt || start.kind !== d.kind ||
          !natural(d.finishedAt) || d.finishedAt < d.startedAt || d.producerReported !== true ||
          !['producer', 'kill'].includes(d.cause) || !['completed', 'killed', 'failed'].includes(d.status)) deny(jobs)
      registered.set(d.jobId, null)
    } else if (type === 'subagent/catalog') {
      const row = node.children[children++]
      if (!row || row.id !== d.childId || row.mode !== d.mode || row.createdAt !== d.childCreatedAt) deny(treeError)
    } else if (type === 'tool-workflow/run-start') {
      if (!id(d.runId) || workflows.has(d.runId)) deny(jobs)
      workflows.set(d.runId, new Set())
    } else if (type === 'tool-workflow/agent-start') {
      const run = workflows.get(d.runId)
      if (!run || !natural(d.seq) || run.has(d.seq) || (nodes && nodes.get(d.childId)?.parentId !== owner)) deny(treeError)
      run.add(d.seq)
    } else if (type === 'tool-workflow/agent-end') {
      if (!workflows.get(d.runId)?.delete(d.seq) || !['completed', 'cancelled', 'failed'].includes(d.outcome)) deny(jobs)
    } else if (type === 'tool-workflow/run-end') {
      if (workflows.get(d.runId)?.size !== 0 || !['completed', 'cancelled', 'error'].includes(d.stopReason)) deny(jobs)
      workflows.set(d.runId, null)
    } else if (type === 'team/member') {
      if (!id(d.member?.id)) deny(treeError)
      team.set(d.member.id, d.member.phase)
    } else if (type === 'team/task') {
      if (!id(d.task?.id)) deny(treeError)
      tasks.set(d.task.id, d.task)
    } else if (type === 'team/message/queued') {
      if (!id(d.message?.id)) deny(treeError)
      queued.add(d.message.id)
    } else if (type === 'team/message/delivered') queued.delete(d.messageId)
    else if (type === 'user/message' && ['agent-message', 'subagent-settled'].includes(d.source?.kind) &&
        !nodes.has(d.source.senderSessionId)) deny(treeError)
  }
  if (node.children.length !== children || queued.size) deny(treeError)
  for (const [member, phase] of team) {
    if (phase !== 'failed' && (phase !== 'active' || !nodes.has(member))) deny(treeError)
  }
  for (const task of tasks.values()) {
    if (task.status === 'in_progress' && task.ownerId && task.ownerId !== owner) deny('团队仍有未结清的旧分工，请先核实停写')
  }
  for (const table of [registered, workflows]) {
    for (const value of table.values()) if (value !== null) wait('等待后台作业结算', owner)
  }
}

function activeSubagent(ctx, row) {
  if (!Array.isArray(row?.items)) deny(uncertain)
  return row.items.some(item => {
    if (!id(item?.id)) deny(uncertain)
    const agent = ctx.agents.get(item.id)
    if (!agent) return false
    if (agent.id !== item.id || agent.session?.id !== item.id) deny(uncertain)
    return agent.status === 'running'
  })
}

async function activity(ctx, owner, root, current, mainOnly = false) {
  let rows
  try { rows = await ctx.waterfall('workspace/session-activity', { sessionId: owner }, () => Promise.resolve([])) }
  catch { deny(mainOnly ? '无法查询主会话后台作业，请核实后重试' : '无法查询旧会话或其后代的后台作业，请核实后重试') }
  current()
  if (!Array.isArray(rows)) deny(jobs)
  for (const row of rows) {
    if (root && ['turn', 'schedule'].includes(row?.kind)) continue
    if (row?.kind === 'job') wait('后台作业仍在运行', owner)
    if (row?.kind === 'subagent') {
      if (!mainOnly && activeSubagent(ctx, row)) wait(busy, owner)
      continue
    }
    if (row?.kind === 'turn') wait(busy, owner)
    deny(mainOnly ? '主会话仍有未核清的活动，请核对后重试' : '旧会话或后代仍有未核清的活动，请核对后重试')
  }
}

// 热、冷两条读取路径走同一套身份、收件箱、目标、历史与作业检查。空闲驻留还须有回合结束证据。
async function inspectChild(ctx, node, nodes, current, live) {
  const view = live ? null : await service(ctx, 'sessionQuery').observeSession(node.id)
  try {
    current()
    const s = live?.session
    identity((s ?? view).header, node)
    let values, events
    if (live) {
      live.check()
      values = readProjections(ctx, s, keys)
      events = await liveEvents(s, live.end)
      live.check()
      if (!closedRound(events)) {
        wait('子代理尚未结束回合', node.id)
      }
    } else {
      const { cursor, inheritedEventCount: from, projections: snap, revision } = view
      if (view.source !== 'prepared' || !natural(cursor) || !natural(from) || from > cursor ||
          (view.persistedEventCount != null && view.persistedEventCount !== cursor + 1) ||
          !snap?.values || snap.error || snap.asOfSeq !== cursor || typeof revision !== 'string' || !revision ||
          keys.some(k => snap.meta?.[k]?.error)) deny(history)
      values = snap.values
      events = contiguous(view.data?.readEvents ? await view.data.readEvents(from, cursor + 1)
        : view.events.slice(from), from, cursor + 1)
    }
    current()
    const { subagent, subagentCatalog, inbox, goal, subagentTiming } = values
    matchCatalog(node, subagentCatalog)
    const g = goal?.goal
    if (subagentTiming?.active || (goal != null && (!g || !idleGoal(g) || goal.activation === 'armed')) ||
        ['next-turn', 'next-step'].some(k => !Array.isArray(inbox?.[k]) || inbox[k].length)) {
      deny('旧子代理有排队输入、未停目标或活动回合，尚不能确认停写')
    }
    const lastGoal = events.findLast(e => e.type === 'goal/change')?.data
    if (lastGoal && lastGoal.operation !== 'clear' && (!g || lastGoal.goal?.id !== g.id ||
        lastGoal.goal?.revision !== g.revision || lastGoal.goal?.phase !== g.phase)) deny('无法核实旧子代理的目标已停')
    audit(events, node.id, node, nodes)
    const descriptors = events.filter(e => e.type === 'subagent/descriptor')
    const descriptor = descriptors[0]
    if (descriptors.length !== 1 || descriptor.seq !== subagent?.seq || descriptor.data.mode !== node.mode ||
        subagent.mode !== node.mode || descriptor.data.version !== 3 || !descriptor.data.provider ||
        (node.mode === 'continuable' && (descriptor.data.label !== node.label || subagent.label !== node.label))) deny(history)
    return { revision: view?.revision }
  } finally { view?.[Symbol.dispose]() }
}

function assertFresh(ctx, source, root, nodes, residents, membership, current, end, preparing) {
  current()
  matchCatalog(nodes.get(root.id), catalog(ctx, source))
  for (const [childId, node] of nodes) {
    if (childId === root.id) continue
    const live = residents.get(childId)
    if (live) { live.check(); if (!preparing) identity(live.session.header, node) }
    else if (ctx.sessions.get(childId) || ctx.agents.get(childId)) wait(busy, childId)
  }
  const problem = membership()
  if (problem === busy) wait(busy)
  if (problem && problem !== report) deny(problem)
  if (!natural(source.seq) || source.seq < end) deny(changed)
  for (let i = end; i < source.seq; i++) {
    const e = source.eventAt(i)
    if (e?.seq !== i || /^(job|subagent|team|tool-workflow)\//.test(e.type)) deny(changed)
    if (e.type === 'user/message' && e.data?.source?.kind === 'runtime-context') continue
    if (['user/message', 'agent/inbox/spliced', 'turn/start'].includes(e.type)) deny('旧会话已有新输入或报告，请核对后重试')
  }
  current()
  if (!preparing && problem === report) throw Object.assign(new GateError(report), { code: 'HANDOFF_REPORT' })
}

// 主交接只检查主会话自己的后台作业与工作流，不访问子目录、会话、队列或目标。
export async function checkMainJobs(ctx, source, stillCurrent) {
  const root = ctx.agents.get(source.id), end = source.seq
  const current = () => {
    if (!stillCurrent()) deny('本次交接已停止')
    if (ctx.sessions.get(source.id) !== source || ctx.agents.get(source.id) !== root || root?.session !== source ||
        !['idle', 'running'].includes(root.status) || source.seq < end) deny(mainChanged)
  }
  current()
  const own = type => /^(job|tool-workflow)\//.test(type)
  const events = await liveEvents(source, end)
  current()
  audit(events.filter(e => own(e.type)), source.id, { children: [] })
  await activity(ctx, source.id, true, current, true)
  return () => {
    current()
    for (let i = end; i < source.seq; i++) {
      const event = source.eventAt(i)
      if (event?.seq !== i || own(event.type)) deny(mainChanged)
    }
  }
}

// 独立的后代诊断接口，不在主交接路径上执行。
export async function checkDescendants(ctx, source, stillCurrent, observeMembership) {
  let root
  const current = () => {
    if (stillCurrent() !== true) deny('本次交接已停止')
    if (ctx.sessions.get(source.id) !== source || ctx.agents.get(source.id) !== root || root?.session !== source ||
        !['idle', 'running'].includes(root.status) || source.header.origin != null && !['user', 'rewind'].includes(source.header.origin)) deny(changed)
  }
  try {
    root = ctx.agents.get(source.id)
    current()
    const runtime = service(ctx, 'subagents')
    const end = source.seq
    const rows = await runtime.listDescendants(source.id)
    current()
    const nodes = tree(source.id, rows), parent = nodes.get(source.id)
    matchCatalog(parent, catalog(ctx, source))
    if (rows.some(row => row.mode === 'external')) deny('外部子代理无法核实停写和后台作业，已暂停交接')
    if (rows.length && !observeMembership) deny(uncertain)
    const residents = new Map(), revisions = new Map()
    for (const row of rows) {
      const node = nodes.get(row.id), live = resident(ctx, node)
      if (live) residents.set(node.id, live)
    }
    const membership = observeMembership ? observeMembership(source, rows.map(row => row.id), residents)
      : () => checkTree(ctx, source, new Map(), new Set())
    const assert = (preparing = false) => {
      try { assertFresh(ctx, source, root, nodes, residents, membership, current, end, preparing) }
      catch (e) { if (e instanceof GateError) throw e; deny(uncertain) }
    }
    assert(true)
    const events = await liveEvents(source, end)
    current()
    audit(events, source.id, parent, nodes)
    await activity(ctx, source.id, true, current)
    for (const row of rows) {
      current()
      await activity(ctx, row.id, false, current)
      const result = await inspectChild(ctx, nodes.get(row.id), nodes, current, residents.get(row.id))
      if (result.revision) revisions.set(row.id, result.revision)
    }
    for (const [childId, revision] of revisions) {
      current()
      const stored = await ctx.sessionPersistence.stat(childId)
      if (stored?.header?.id !== childId || stored.revision !== revision) deny(changed)
    }
    assert()
    return Object.assign(() => assert(), { residents })
  } catch (e) {
    if (e instanceof GateError) throw e
    deny(treeError)
  }
}
