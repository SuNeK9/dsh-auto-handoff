import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { isAbsolute } from 'node:path'

export const id = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(value)
export const digest = (...values) => createHash('sha256').update(JSON.stringify(values)).digest('hex')
export const ownerKey = s => digest(s.id, s.header.createdAt)
export const ticketKey = (parent, child) => digest(ownerKey(parent), ownerKey(child))
const natural = n => Number.isSafeInteger(n) && n >= 0
export const service = (ctx, name) => typeof ctx.get === 'function' ? ctx.get(name) : ctx[name]

function read(ctx, s, keys) {
  const projections = ctx.sessionProjections
  const snap = (projections.getProjections ?? projections.snapshot).call(projections, s, keys)
  if (!snap.values || snap.error || keys.some(k => snap.meta?.[k]?.error || snap.meta?.[k]?.registered === false) ||
      (snap.asOfSeq != null && snap.asOfSeq !== s.seq - 1)) throw new Error('无法核对会话投影')
  return snap.values
}

export function catalog(ctx, parent) {
  const rows = read(ctx, parent, ['subagentCatalog']).subagentCatalog
  if (!Array.isArray(rows) || rows.some(r => !id(r?.id) || r.id === parent.id || !natural(r.createdAt) ||
      !['continuable', 'external', 'one-shot'].includes(r.mode)) || new Set(rows.map(r => r.id)).size !== rows.length) {
    throw new Error('无法核对直系子代理目录')
  }
  return rows
}

function pending(agent) {
  const { nextStep, nextTurn } = agent.inbox
  if (!Array.isArray(nextStep) || !Array.isArray(nextTurn)) throw new Error('无法核对待处理消息')
  return [...nextStep, ...nextTurn]
}

function live(ctx, agent, session) {
  return agent && session && id(session.id) && session.header.id === session.id && natural(session.header.createdAt) &&
    agent.id === session.id && agent.session === session && ctx.agents.get(session.id) === agent &&
    ctx.sessions.get(session.id) === session && !ctx.workspaceRegistry.archivedSessionIds.includes(session.id) &&
    !ctx.workingDirectory.host?.(session)
}

export function parentLive(ctx, run) {
  const { parent, source } = run
  return live(ctx, parent, source) && (source.header.origin == null || source.header.origin === 'rewind') &&
    (source.header.delegationDepth ?? 0) === 0 && ['idle', 'running'].includes(parent.status)
}

// 成员目录证明发现关系，不证明某工具的委派授权。仅对当前主父的直属、同项目、
// 仍在本次驻留的可续子提供提示。启动通知早于父目录落单，必须在真正送达前重新核验。
export function authorizedPair(ctx, run, reporting = false) {
  const { child, session, source, parent, info } = run
  if (!parentLive(ctx, run) || !live(ctx, child, session) || (!reporting && child.status !== 'running') ||
      info.local !== true || session.id !== info.id || session.id === source.id ||
      session.header.origin !== 'subagent' || session.header.parentSession !== source.id ||
      (info.parentSessionId !== undefined && info.parentSessionId !== source.id) ||
      session.header.delegationDepth !== 1 || (!reporting && pending(child).length !== 0)) return false
  const runtime = service(ctx, 'subagents')
  if (!runtime || !natural(session.inheritedEventCount) || !natural(session.firstLiveSeq) ||
      typeof info.provider !== 'string' || !info.provider || (runtime.rootOf
        ? info.parentSessionId !== source.id || runtime.rootOf(child) !== parent || runtime.rootOf(parent) !== parent
        : typeof runtime.waitForChildren !== 'function')) return false
  const row = catalog(ctx, source).find(r => r.id === session.id)
  const { subagent: identity, goal } = read(ctx, session, ['subagent', 'goal'])
  if (row?.mode !== 'continuable' || row.createdAt !== session.header.createdAt ||
      identity?.mode !== row.mode || typeof row.label !== 'string' || identity.label !== row.label ||
      !natural(identity.seq) || identity.seq < session.inheritedEventCount || identity.seq >= session.seq ||
      (session.isOwnSeq && !session.isOwnSeq(identity.seq))) return false
  const event = session.eventAt(identity.seq)
  if (event?.seq !== identity.seq || event.type !== 'subagent/descriptor' || event.data.version !== 3 ||
      event.data.mode !== row.mode || event.data.label !== row.label || event.data.provider !== info.provider) return false
  // 原生授权仅允许读目标。活动目标（包括暂时解除自动续跑）、未知状态或服务故障不自动收尾。
  const goals = service(ctx, 'goals')
  for (const g of [goal?.goal, goals && goals.get(child)]) {
    if (g != null && (!['paused', 'blocked', 'complete'].includes(g.phase) || g.activation === 'armed')) return false
  }
  return true
}

export async function project(ctx, sessions, run) {
  const { session, source } = run
  const before = ctx.workingDirectory.get(session)
  if (!isAbsolute(before)) return
  const [root, info] = await Promise.all([realpath(before), sessions.describe(source)])
  if (!info.workspaceId || info.sessionId !== source.id || root !== info.root || !isAbsolute(info.workspaceRoot)) return
  const parentCwd = ctx.workingDirectory.get(source)
  if (!isAbsolute(parentCwd) || await realpath(parentCwd) !== root) return
  return (parentOnly = false) => {
    const matches = ctx.workspaceRegistry.list().filter(w => w.sessionIds.includes(source.id))
    return (parentOnly || ctx.workingDirectory.get(session) === before) && ctx.workingDirectory.get(source) === parentCwd &&
      matches.length === 1 && matches[0].id === info.workspaceId
  }
}

// 重启后以父会话已消费的原生结算核对旧记录，不依赖模型回复中的固定口令。
export function settledAfterRestart(ctx, source, key, row, hasSummary) {
  if (!natural(row.cursor) || !natural(source.inheritedEventCount)) return false
  const child = catalog(ctx, source).find(c => c.mode === 'continuable' &&
    digest(row.owner, digest(c.id, c.createdAt)) === key)
  if (!child) return false
  const floor = Math.max(source.inheritedEventCount, row.cursor, source.seq - 1024)
  for (let i = source.seq - 1; i >= floor; i--) {
    const e = source.eventAt(i)
    if (e?.seq !== i) return false
    if (e.type !== 'user/message' || e.data.source?.senderSessionId !== child.id) continue
    const from = e.data.source
    // 0.2 的结算来源只给出类型和发送方，其他版本可能附带结束原因。
    if (from.kind === 'subagent-settled' && (from.stopReason == null || from.stopReason === 'completed')) {
      if (typeof hasSummary !== 'function' || hasSummary(e.data.content, row.ticket)) return true
    }
  }
  return false
}

export { read as readProjections, report }
export const busy = '子代理仍在运行或清退中，等待宿主结算'
export const uncertain = '不能确认子代理已安全收尾，请在原父会话核实直系关系、后代活动和待办后重试'
const report = '原父尚有子代理报告待处理，请先核对成果、停写和待办，更新交接单后重试'

// 实例存在本身不是工作证明。仅跳过本轮已核验的同一份驻留快照，活动槽和生命周期仍须结清。
export function checkTree(ctx, source, runs, ended, descendants = [], residents) {
  const parent = ctx.agents.get(source.id)
  if (!live(ctx, parent, source) || source.header.origin === 'subagent') return uncertain
  const runtime = service(ctx, 'subagents')
  if (!runtime) return uncertain
  const rows = catalog(ctx, source)
  const known = new Set(descendants), edges = new Map(), children = [...ctx.sessions.list()]
  known.add(source.id)
  for (const row of rows) known.add(row.id)
  for (const agent of ctx.agents.list()) children.push(agent.session)
  // 目录只列直系。按父编号合并驻留边与生命周期边，每条边只访问一次。
  function link(parentId, child) {
    if (!edges.has(parentId)) edges.set(parentId, [])
    edges.get(parentId).push(child)
  }
  for (const s of children) if (s.header.origin === 'subagent') link(s.header.parentSession, s.id)
  for (const run of runs.values()) link(run.info.parentSessionId ?? run.session?.header.parentSession, run.info.id)
  for (const node of known) for (const child of edges.get(node) ?? []) known.add(child)
  for (const run of runs.values()) {
    if (known.has(run.info.id) || (!run.info.local && !run.info.parentSessionId && !run.catalogParent)) return busy
  }
  if (children.some(s => s !== source && known.has(s.id) && residents?.get(s.id)?.session !== s)) return busy
  if (typeof runtime.capacityOf === 'function') {
    const capacity = runtime.capacityOf(parent)
    if (!natural(capacity?.running)) return uncertain
    if (capacity.running > 0) return busy
  } else {
    if (typeof runtime.waitForChildren !== 'function') return uncertain
    if (rows.some(r => r.mode === 'external' && !ended.has(digest(ownerKey(source), r.id, r.createdAt)))) return uncertain
  }
  const inbox = pending(parent)
  if (inbox.some(m => m.source?.kind === 'user')) return '原父收到新的用户输入，请核对进度后重试'
  if (inbox.some(m => ['agent-message', 'subagent-settled', 'team-message', 'tool-jobs', 'job-settled'].includes(m.source?.kind))) return report
}
