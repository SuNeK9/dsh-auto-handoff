import { createHash } from 'node:crypto'
import { basename, dirname, join, resolve } from 'node:path'
import { lstat, readdir, realpath, unlink } from 'node:fs/promises'

import { observedStats } from './modules/swarm/stats.js'
import { meetsMinimum, requiredTurns } from './modules/swarm/index.js'

const safeId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(id)
const generation = /^session(?:\.v[1-9]\d*)?\.jsonl(?:\.zstd)?$/
const bound = (registry, id) => registry.list().filter(w => w.sessionIds.includes(id))

function service(ctx, name) {
  return typeof ctx.get === 'function' ? ctx.get(name) || ctx[name] : ctx[name]
}

// 自动清理只接受 sessionQuery 的稳定原生投影；缺少设置、投影或一致性证明都保留旧会话。
async function qualification(ctx, relay, id) {
  const readTurns = relay.sessions?.minimumTurns
  const turns = typeof readTurns === 'function' ? requiredTurns(readTurns()) : undefined
  if (turns === undefined) return { ok: false, reason: 'unverified' }
  const query = service(ctx, 'sessionQuery')
  if (typeof query?.observeSession !== 'function') return { ok: false, reason: 'unverified' }
  let view
  try { view = await query.observeSession(id) }
  catch { return { ok: false, reason: 'unverified' } }
  try {
    const projection = view?.projections
    if (view?.source !== 'prepared' || view?.header?.id !== id || !projection || projection.error ||
        projection.meta?.sessionStats?.error || projection.meta?.sessionStats?.registered === false ||
        view.cursor == null || projection.asOfSeq !== view.cursor ||
        view.persistedEventCount != null && view.persistedEventCount !== view.cursor + 1) {
      return { ok: false, reason: 'unverified' }
    }
    const stats = await observedStats(view)
    if (!stats) return { ok: false, reason: 'unverified' }
    if (!meetsMinimum(stats, turns, relay.sessions.minimumSteps?.())) return { ok: false, reason: 'unqualified' }
    return { ok: true }
  } finally { view?.[Symbol.dispose]?.() }
}

// 只保留宿主日志的变更标记，不保存消息。缺少可核实的版本时绝不自动删除。
async function revision(p, id, snapshot) {
  if (snapshot?.header?.id !== id || snapshot.header.parentSession ||
      ['subagent', 'side'].includes(snapshot.header.origin)) return
  if (typeof snapshot.revision === 'string' && snapshot.revision && !snapshot.revision.startsWith('memory:')) {
    return `revision:${snapshot.revision}`
  }
  const file = (await p.findLog?.(id))?.sourcePath
  if (!file || basename(dirname(file)) !== id || !generation.test(basename(file))) return
  const s = await lstat(file, { bigint: true })
  if (s.isFile() && s.nlink === 1n) return `file:${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`
}

export async function sourceRevision(ctx, source, seq, pause) {
  if (!Number.isSafeInteger(seq) || seq < 1 || source.seq !== seq) return
  const end = pause ? pause.before : seq
  if (!Number.isSafeInteger(end) || end < 1 || source.eventAt(end - 1)?.type !== 'turn/end') return
  if (pause) {
    if (seq !== end + 1 || !pause.id || !Number.isSafeInteger(pause.revision) || pause.revision < 1) return
    const event = source.eventAt(end)
    const data = event?.data
    if (event?.type !== 'goal/change' || event.seq !== end || data?.kind !== 'goal/change' ||
        data.version !== 1 || data.operation !== 'pause' || data.goal?.phase !== 'paused' ||
        data.goal.id !== pause.id || data.goal.revision !== pause.revision + 1) return
  }
  const p = ctx.sessionPersistence
  if (await ctx.sessions.flush(source) === false) return
  const stamp = await revision(p, source.id, await p.stat(source.id))
  if (ctx.sessions.get(source.id) === source && source.seq === seq) return stamp
}

function requireIdle(ctx, relay, id) {
  if (relay.protects(id)) throw new Error('交接未结束，自动清理暂缓')
  const agent = ctx.agents.get(id)
  if (agent && agent.status !== 'idle') throw new Error('会话仍在运行，请先安全结束')
}

function held(ctx, id) { return !!(ctx.sessions.get(id) || ctx.agents.get(id)) }

// 手动操作以运行中的回合为准。交接票据、置顶、归档和窗口驻留均不代表正在运行。
function checkRunning(ctx, id) {
  if (ctx.agents.get(id)?.status === 'running') throw new Error('会话正在运行，不能删除。')
}

// 0.2/0.3 没有 deleteSession，普通会话的控制器只保留 Agent，不保留 AgentHandle。
// 调用该实例在 Cordis 中注册的完整 teardown，让宿主关闭日志、释放写锁并注销会话。
async function releaseLocal(ctx, id) {
  const agent = ctx.agents.get(id)
  if (!agent) return
  const effects = agent.loopCtx?.fiber?._disposables
  const label = `agentLoop.scope(${id})`
  const dispose = Array.from(effects ?? []).find(fn => fn[Symbol.for('cordis.effect')]?.label === label)
  if (dispose) await dispose()
}

function writeConflict(error) {
  return error?.name === 'SessionAlreadyOwnedError' || error?.constructor?.name === 'SessionAlreadyOwnedError' ||
    error?.code === 'session/writer-held' || error?.code === 'SESSION_ALREADY_OWNED'
}
const locked = '当前无法立即删除：会话历史的写锁已被持有。请完全退出相关 DSH 实例，重启后再试。'

async function localLog(p, id, allowMissing = false) {
  if (!p.root || !p.findLog || !p.acquireLease) throw new Error('当前存储后端不支持本地删除')
  const selected = await p.findLog(id)
  if (!selected && allowMissing) return
  if (!selected) throw new Error('没有找到该会话的本地历史')
  const root = await realpath(p.root)
  const dir = dirname(selected.sourcePath)
  const project = dirname(dir)
  if (basename(dir) !== id || !generation.test(basename(selected.sourcePath)) ||
      resolve(dirname(project)) !== resolve(p.root) || (await lstat(project)).isSymbolicLink() ||
      (await lstat(dir)).isSymbolicLink() || dirname(dirname(await realpath(dir))) !== root) {
    throw new Error('会话存储路径异常，未执行删除')
  }
  return selected
}

async function detachLocal(ctx, id) {
  const r = ctx.workspaceRegistry
  const cache = ctx.get?.('sessionProjectionCache')
  await cache?.requireTable?.().delete(id)
  if (r.pinnedSessionIds.includes(id)) await r.unpinSession(id)
  if (r.archivedSessionIds.includes(id)) await r.unarchiveSession(id)
  for (const workspace of bound(r, id)) await workspace.detachSession(id)
  ctx.emit('api-session/removed', id)
  return [id]
}

// 0.2/0.3：先锁住整组日志，再自下而上删除。任一写锁冲突时不提前删掉其它成员。
async function lockLocal(p, id, leases, allowMissing) {
  const selected = await localLog(p, id, allowMissing)
  if (!selected) return { id }
  const dir = dirname(selected.sourcePath)
  leases.push(await p.acquireLease(id, undefined, dir))
  const logs = (await readdir(dir, { withFileTypes: true })).filter(f => generation.test(f.name))
  const main = basename(selected.sourcePath)
  if (!logs.some(f => f.name === main) || logs.some(f => !f.isFile())) throw new Error('会话日志类型不匹配')
  return { id, dir, main, logs, sourcePath: selected.sourcePath }
}

async function deleteLocal(ctx, relay, id, verify, targets = new Set([id])) {
  const p = ctx.sessionPersistence, leases = [], plans = []
  try {
    for (const sid of targets) plans.push(await lockLocal(p, sid, leases, !verify))
    if (verify) {
      // 同链自动清理和旧预约始终只验证、删除原先授权的单条主会话。
      const before = await p.stat(id)
      if (before?.header?.id !== id || before.header.origin === 'subagent' || !await verify(before, plans[0].sourcePath, plans[0].logs)) return null
      requireIdle(ctx, relay, id)
      if (held(ctx, id) || !verify.commit()) return null
    } else for (const sid of targets) checkRunning(ctx, sid)
    for (const plan of plans.reverse()) {
      if (plan.logs) {
        for (const f of plan.logs) if (f.name !== plan.main) await unlink(join(plan.dir, f.name))
        await unlink(plan.sourcePath)
      }
      await detachLocal(ctx, plan.id)
    }
    return [...targets]
  } finally { await Promise.all(leases.map(lease => lease.release())) }
}

// 旧端从冷热头还原子代理树。0.4 由宿主枚举，只有运行中后代可能隔着冷父时才补查冷记录。
async function manualTargets(ctx, relay, id, native) {
  const headers = new Map(), children = new Map(), ids = new Set([id])
  const live = () => ctx.sessions.list?.() ?? []
  const member = h => h.origin === 'subagent' || native && h.origin === 'side'
  if (!native || live().some(s => member(s.header) && ctx.agents.get(s.id ?? s.header.id)?.status === 'running')) {
    for (const { header } of await ctx.sessionPersistence.list?.() ?? []) headers.set(header.id, header)
  }
  for (const s of live()) headers.set(s.id ?? s.header.id, s.header)
  for (const [sid, raw] of headers) {
    const h = relay.sessions?.ownership?.headerOf?.(raw) ?? raw
    if (!member(h)) continue
    if (!children.has(h.parentSession)) children.set(h.parentSession, [])
    children.get(h.parentSession).push(sid)
  }
  for (const parent of ids) for (const child of children.get(parent) ?? []) ids.add(child)
  for (const sid of ids) checkRunning(ctx, sid)
  return { ids, direct: children.get(id) ?? [] }
}

async function removeManual(ctx, relay, id) {
  const registry = ctx.workspaceRegistry, native = typeof registry.deleteSession === 'function'
  checkRunning(ctx, id)
  let targets = await manualTargets(ctx, relay, id, native)
  const stops = []
  for (const job of relay.records?.values() ?? []) {
    if (targets.ids.has(job.sessionId) || targets.ids.has(job.targetId)) {
      const stop = relay.cancel(job.sessionId)
      if (stop) stops.push(stop)
    }
  }
  if (stops.length) {
    await Promise.all(stops)
    targets = await manualTargets(ctx, relay, id, native)
  }
  if (native) return registry.deleteSession(id)
  // 子代理由宿主管理器持有执行句柄；先让它释放空闲树及写锁，再注销普通会话实例。
  const { ids, direct } = targets, parent = ctx.agents.get(id)
  if (parent && direct.length) {
    const runtime = service(ctx, 'subagents')
    if (runtime?.drainChildren) await runtime.drainChildren(parent, direct)
    else await runtime?.drainDescendants?.([parent])
  }
  for (const sid of [...ids].reverse()) {
    checkRunning(ctx, sid)
    await releaseLocal(ctx, sid)
  }
  return deleteLocal(ctx, relay, id, undefined, ids)
}

async function removeVerified(ctx, relay, id, verify) {
  const r = ctx.workspaceRegistry
  if (bound(r, id).length !== 1) return null
  requireIdle(ctx, relay, id)
  const activity = await ctx.waterfall('workspace/session-activity', { sessionId: id }, () => Promise.resolve([]))
  if (activity.length) throw new Error('会话仍有活动任务')
  const header = ctx.sessions.get(id)?.header ?? (await ctx.sessionPersistence.stat(id))?.header
  if (header?.id !== id || header.origin === 'subagent') return null
  if (typeof r.deleteSession !== 'function') {
    if (held(ctx, id)) throw new Error('旧会话尚未释放，稍后再核验')
    return deleteLocal(ctx, relay, id, verify)
  }
  if (verify.legacyOnly) return null
  const headers = await ctx.sessionPersistence.list()
  if (ctx.sessions.list().some(s => s.header.parentSession === id) || !headers.some(s => s.header.id === id) ||
      headers.some(({ header }) => header.parentSession === id || relay.sessions?.ownership?.headerOf?.(header)?.parentSession === id)) {
    verify.reject('cascade')
    return null
  }
  if (!await verify(await ctx.sessionPersistence.stat(id))) return null
  requireIdle(ctx, relay, id)
  if (!verify.commit()) return null
  return r.deleteSession(id)
}

async function remove(ctx, relay, id, verify) {
  if (verify && (!safeId(id) || relay.closed || relay.deleting.size)) throw new Error('自动清理暂不可用')
  relay.deleting.add(id)
  try {
    const removed = await (verify ? removeVerified(ctx, relay, id, verify) : removeManual(ctx, relay, id))
    if (verify && removed === null) return null
    if (!Array.isArray(removed) || !removed.includes(id)) throw new Error('宿主未确认删除')
    try { await relay.afterRemoval?.(removed) }
    catch { console.error('[老Mon] 会话已删除，助手将在管家刷新时复核。') }
    for (const sid of removed) await relay.forget(sid)
    return removed
  } finally {
    if (verify) relay.cleanupCommitting = false
    relay.deleting.delete(id)
  }
}

// A → B → C: 只有 A 是候选。返回 false 表示应永久保留，抛错表示本次不可用。
export async function retireSource(ctx, relay, old, next) {
  const id = old.sessionId
  const r = ctx.workspaceRegistry
  const p = ctx.sessionPersistence
  const epoch = relay.cleanupEpoch
  const allowed = () => !relay.closed && (relay.cleanupAllowed?.(epoch) ?? true)
  const reject = reason => {
    relay.cleanupReasons?.set(next, reason)
    return false
  }
  const valid = () => {
    if (!allowed() || !relay.linked(old, next) || !safeId(id)) return reject('unlinked')
    if (!old.sourceRevision || !Number.isSafeInteger(old.sourceSeq) || old.sourceSeq < 1) return reject('missing')
    if (r.pinnedSessionIds.includes(id) || r.archivedSessionIds.includes(id)) return reject('protected')
    for (const sid of [id, next.sessionId, next.targetId]) {
      const matches = bound(r, sid)
      if (matches.length !== 1 || matches[0].id !== old.info.workspaceId) return reject('workspace')
    }
    return true
  }
  if (!valid()) return false
  const workspace = bound(r, id)[0]
  const root = workspace.path ?? r.environments.mainDirectory(workspace.defaultEnvironmentId)
  if (await realpath(root) !== old.info.workspaceRoot || await realpath(old.folder) !== old.folder) return reject('workspace')
  function requireCold() {
    const session = ctx.sessions.get(id)
    if (session || ctx.agents.get(id) || relay.isViewed(old) || Date.now() - relay.foreground.get(id)?.time < 20000) {
      reject('waiting')
      throw new Error('旧会话尚未释放，稍后再核验')
    }
  }
  const live = ctx.sessions.get(id)
  if (live && live.seq !== old.sourceSeq) return reject('changed')
  requireCold()
  const verify = async snapshot => {
    if (await revision(p, id, snapshot) !== old.sourceRevision) return reject('changed')
    if (!valid()) return false
    requireCold()
    return true
  }
  verify.reject = reject
  verify.commit = () => {
    // 这里和宿主提交之间不能 await；开始提交后由设置页拒绝中途关闭。
    if (!valid()) return false
    requireCold()
    if (typeof r.deleteSession === 'function' && ctx.sessions.list().some(s => s.header.parentSession === id)) return reject('cascade')
    relay.cleanupCommitting = true
    return true
  }
  if (!await verify(await p.stat(id))) return false
  const result = await qualification(ctx, relay, id)
  if (!result.ok) {
    reject(result.reason)
    return false
  }
  // 投影核验可能跨过异步窗口，删除前再次确认同一份稳定日志版本。
  if (!await verify(await p.stat(id))) return false
  return Boolean(await remove(ctx, relay, id, verify))
}

// 显式预约与同链清理完全独立。只记录指纹，不存标题、正文、路径或客户端传来的文件名。
const boot = `${process.pid}:${performance.timeOrigin}`
const lifetime = 7 * 86400000
const table = 'reservations'
const logNames = entries => entries.filter(f => generation.test(f.name)).map(f => f.name).sort()

function reservable(ctx, relay, id) {
  const r = ctx.workspaceRegistry, owners = bound(r, id)
  if (relay.closed || typeof r.deleteSession === 'function' || owners.length !== 1 || !owners[0].id ||
      r.pinnedSessionIds.includes(id) || r.archivedSessionIds.includes(id)) {
    throw new Error('仅可预约归属明确、未置顶且未归档的旧版主会话。')
  }
  requireIdle(ctx, relay, id)
  return owners[0]
}

async function fingerprint(ctx, relay, id, before, lockedPath, lockedLogs) {
  const workspace = reservable(ctx, relay, id), p = ctx.sessionPersistence
  const root = workspace.path ?? ctx.workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)
  const snapshot = before ?? await p.stat(id), header = snapshot?.header
  const stamp = await revision(p, id, snapshot)
  if (!stamp || !Number.isSafeInteger(header?.createdAt) || header.createdAt < 0 || snapshot.revision?.startsWith('memory:')) {
    throw new Error('尚无稳定的本地历史版本，不能预约。')
  }
  const { sourcePath } = await localLog(p, id)
  const dir = dirname(sourcePath), names = logNames(await readdir(dir, { withFileTypes: true }))
  if (!names.includes(basename(sourcePath)) || (lockedPath && (sourcePath !== lockedPath ||
      JSON.stringify(names) !== JSON.stringify(logNames(lockedLogs))))) throw new Error('本地历史已变化，请重新确认。')
  const files = await Promise.all(names.map(async name => {
    const s = await lstat(join(dir, name), { bigint: true })
    if (!s.isFile() || s.nlink !== 1n) throw new Error('历史文件类型异常，不能预约。')
    return [name, `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`]
  }))
  return createHash('sha256').update(JSON.stringify([id, header.createdAt, workspace.id, await realpath(root), sourcePath, stamp, files])).digest('hex')
}

export function createDeleteReservations(ctx, relay, settings, records = {}) {
  const pending = new Map(Object.entries(records))
  const enabled = () => !relay.closed && settings.enabled('manualDelete')
  async function persist(id, ticket) {
    const write = relay.writes.then(async () => {
      if (ticket) {
        await relay.unit.putRecord(table, id, ticket)
        pending.set(id, ticket)
      } else {
        await relay.unit.deleteRecord(table, id)
        pending.delete(id)
      }
    })
    relay.writes = write.catch(() => {})
    await write
  }
  async function check(id) {
    if (!enabled()) throw new Error('侧栏手动删除已关闭。')
    const ticket = pending.get(id)
    if (ticket) return { action: 'withdraw', token: ticket.key }
    checkRunning(ctx, id)
  }
  async function change(id, action, token) {
    if (!enabled() || relay.deleting.size) throw new Error('已有删除操作或服务不可用。')
    relay.deleting.add(id)
    try {
      const plan = await check(id)
      if (!plan || action !== 'withdraw' || !token || token !== plan.token) throw new Error('会话或预约已变化，请重新确认。')
      await persist(id)
      return null
    } finally { relay.deleting.delete(id) }
  }
  async function restore() {
    for (const [id, ticket] of pending) {
      if (ticket?.boot === boot && enabled()) continue // 热重载不是重启。
      try {
        // 一次性授权先持久撤销，再尝试一次；任一检查或写入失败均不得提交或循环重试。
        await persist(id)
        if (!enabled() || !safeId(id) || ticket?.version !== 1 || ticket.id !== id || !ticket.key ||
            !/^\d+:[\d.]+$/.test(ticket.boot) || !Number.isSafeInteger(ticket.at) || ticket.at > Date.now() ||
            Date.now() - ticket.at > lifetime || !/^[a-f0-9]{64}$/.test(ticket.stamp) || held(ctx, id)) continue
        const workspace = reservable(ctx, relay, id)
        const verify = async (snapshot, path, logs) => {
          const activity = await ctx.waterfall('workspace/session-activity', { sessionId: id }, () => Promise.resolve([]))
          return !activity.length && await fingerprint(ctx, relay, id, snapshot, path, logs) === ticket.stamp
        }
        verify.legacyOnly = true
        verify.commit = () => enabled() && !held(ctx, id) && reservable(ctx, relay, id).id === workspace.id
        await remove(ctx, relay, id, verify)
      } catch { console.warn('[老Mon] 预约删除未完成，请从侧栏核对。') }
    }
  }
  return { check, change, restore, discard: id => pending.has(id) ? persist(id) : undefined, async clear() {
    for (const id of pending.keys()) await persist(id)
  } }
}

export function deletionEndpoint(ctx, relay, reservations) {
  const pending = new Map()
  async function direct(id) {
    const removed = await remove(ctx, relay, id)
    for (const sid of removed) await reservations?.discard?.(sid)
    return removed
  }
  const reply = (value, status = 200) => Response.json(value, { status, headers: { 'cache-control': 'no-store' } })
  return async request => {
    if (request.method !== 'POST' || !/^application\/json(?:;|$)/i.test(request.headers.get('content-type') || '')) {
      return reply({ error: '仅接受 JSON POST' }, 415)
    }
    let data
    try {
      const body = await request.text()
      if (body.length > 1024) throw new Error()
      data = JSON.parse(body)
    } catch { return reply({ error: '删除请求格式错误' }, 400) }
    const id = data?.sessionId
    if (!safeId(id)) return reply({ error: '会话 ID 无效' }, 400)
    try {
      // 使用不同于 true 的确认字面值，避免旧后台把预约或撤销当成立即删除。
      if (reservations && data.confirm === 'withdraw' && typeof data.token === 'string' && Object.keys(data).length === 3) {
        const plan = await reservations.change(id, data.confirm, data.token)
        return reply({ ok: true, sessionId: id, plan })
      }
      if (data.confirm === 'reserve') return reply({ error: '已停止新增删除预约。' }, 409)
      if (data.confirm !== true || Object.keys(data).length !== 2) return reply({ error: '删除请求格式错误' }, 400)
      if (!pending.has(id)) pending.set(id, direct(id).finally(() => pending.delete(id)))
      return reply({ ok: true, removed: await pending.get(id) })
    } catch (error) { return reply({ error: writeConflict(error) ? locked : String(error?.message || error).slice(0, 450) }, 409) }
  }
}
