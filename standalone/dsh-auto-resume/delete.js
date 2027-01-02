import { basename, dirname, join, resolve } from 'node:path'
import { lstat, readdir, realpath, unlink } from 'node:fs/promises'

export const generation = /^session(?:\.v[1-9]\d*)?\.jsonl(?:\.zstd)?$/
const bound = (registry, id) => registry.list().filter(w => w.sessionIds.includes(id))

// 0.2/0.3 没有 deleteSession，普通会话的控制器只保留 Agent，不保留 AgentHandle。
// 调用该实例在 Cordis 中注册的完整 teardown，让宿主关闭日志、释放写锁并注销会话。
export async function releaseLocal(ctx, id) {
  const agent = ctx.agents.get(id)
  if (!agent) return
  const effects = agent.loopCtx?.fiber?._disposables
  const label = `agentLoop.scope(${id})`
  const dispose = Array.from(effects ?? []).find(fn => fn[Symbol.for('cordis.effect')]?.label === label)
  if (dispose) await dispose()
}

export async function localLog(p, id, allowMissing = false) {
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
  const r = service(ctx, 'workspaceRegistry')
  const cache = ctx.get?.('sessionProjectionCache')
  await cache?.requireTable?.().delete(id)
  if (r.pinnedSessionIds.includes(id)) await r.unpinSession(id)
  if (r.archivedSessionIds.includes(id)) await r.unarchiveSession(id)
  for (const workspace of bound(r, id)) await workspace.detachSession(id)
  ctx.emit('api-session/removed', id)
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

export async function deleteLocked(ctx, targets, check, allowMissing = true) {
  const p = service(ctx, 'sessionPersistence'), leases = [], plans = []
  try {
    for (const sid of targets) plans.push(await lockLocal(p, sid, leases, allowMissing))
    if (check && !await check(plans)) return null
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

export function branch(headers, id, native, ownership) {
  const children = new Map(), ids = new Set([id])
  for (const [sid, raw] of headers) {
    const h = ownership?.headerOf?.(raw) ?? raw
    if (h.origin !== 'subagent' && !(native && h.origin === 'side')) continue
    if (!children.has(h.parentSession)) children.set(h.parentSession, [])
    children.get(h.parentSession).push(sid)
  }
  for (const parent of ids) for (const child of children.get(parent) ?? []) ids.add(child)
  return { ids, direct: children.get(id) ?? [] }
}

function service(ctx, key) {
  if (typeof ctx.get !== 'function') return ctx[key]
  const value = ctx.get(key)
  return value || (key === 'sessionPersistence' || key === 'workspaceRegistry' ? ctx[key] : undefined)
}

// 保留 Cordis 的原始 this、服务生命周期及可释放的 Session 观察租约。
export function wrap(obj, key, factory, dispose) {
  if (typeof obj?.[key] !== 'function') return
  const descriptor = Object.getOwnPropertyDescriptor(obj, key)
  let proto = obj, method = descriptor
  while (!method && (proto = Object.getPrototypeOf(proto))) method = Object.getOwnPropertyDescriptor(proto, key)
  const value = factory(method.value)
  Object.defineProperty(obj, key, { configurable: true, writable: true, value })
  dispose.push(() => {
    if (Object.getOwnPropertyDescriptor(obj, key)?.value !== value) return
    if (descriptor) Object.defineProperty(obj, key, descriptor)
    else delete obj[key]
  })
}

export function bindCatalog(ctx, hook, headerOf, project) {
  const query = service(ctx, 'sessionQuery'), manager = service(ctx, 'subagents')?.manager
  hook(query, 'observeSession', original => async function (...args) {
    const view = await original.apply(this, args)
    const header = headerOf(view.header), projections = project(header, view.projections)
    if (header === view.header && projections === view.projections) return view
    return Object.create(view, { header: { value: header, enumerable: true }, projections: { value: projections, enumerable: true },
      [Symbol.dispose]: { value: () => view[Symbol.dispose]?.() } })
  })
  // 0.2 的 api-session.list 对驻留和冷会话分别走两个服务的 cachedSnapshot。
  const projectRead = original => function (s, ...args) {
    return project(s?.header ?? s, original.call(this, s, ...args))
  }
  for (const key of ['getProjections','snapshot','getProjectionsFromCache','cachedSnapshot']) {
    hook(ctx.sessionProjections, key, projectRead)
  }
  hook(service(ctx, 'sessionProjectionCache'), 'cachedSnapshot', projectRead)
  hook(manager?.host, 'catalogOf', original => function (s) {
    return project(s.header, { values: { subagentCatalog: original.call(this, s) } }).values.subagentCatalog
  })
}

// 父历史的 subagent/catalog 只有追加，没有撤销事件。以 ID + 创建时间识别被删的那一代，
// 既过滤原生后续推送，又处理已经物化的目录、冷快照以及移交前后的父目录。
function hideDeleted(ctx, deleted, ownership, dispose) {
  const keep = row => {
    const record = deleted.get(row.id)
    return !record || row.mode === 'external' || (record.createdAt !== row.createdAt && !record.prior?.includes(row.createdAt))
  }
  const filter = rows => rows.every(keep) ? rows : rows.filter(keep)
  const projections = ctx.sessionProjections
  const wire = (projections?.viewCells ?? projections?.registrations)?.get('subagentCatalog')?.def?.wire
  wrap(wire, 'view', original => function (state) { return filter(original.call(this, state)) }, dispose)
  if (ownership?.filterCatalog) return ownership.filterCatalog(keep)
  const hook = (obj, key, factory) => wrap(obj, key, factory, dispose)
  bindCatalog(ctx, hook, h => h, (_, snap) => {
    const rows = snap?.values?.subagentCatalog
    if (!Array.isArray(rows)) return snap
    const subagentCatalog = filter(rows)
    return subagentCatalog === rows ? snap : { ...snap, values: { ...snap.values, subagentCatalog } }
  })
}

async function stopLocal(ctx, root, ids, runtime) {
  const parent = ctx.agents.get(root.parentSession)
  // 只能对所选子项 drain；若对父执行 drainDescendants 会同时停掉兄弟任务。
  if (parent && runtime?.drainChildren) await runtime.drainChildren(parent, [root.id])
  const manager = runtime?.manager
  for (const id of [...ids].reverse()) {
    const activation = manager?.resident?.get(id)
    if (activation) await manager.dispose(activation)
    const agent = ctx.agents.get(id)
    if (agent?.status === 'running') {
      agent.cancel({ kind: 'user' })
      await agent.whenIdle()
    }
    await releaseLocal(ctx, id)
  }
}

// 0.4 的主会话入口只接受没有在世父项的根。对已选子树复用相同的停止、写锁和工作区提交过程。
async function deleteNative(ctx, registry, ids) {
  const reservations = await registry.acquireDeletionReservations(ids[0], ids)
  try {
    let failure
    try { for (const item of [...reservations].reverse()) await item.delete() }
    catch (error) { failure = error }
    const { gone, remaining } = await registry.enqueueOperation(() => registry.forgetDeletedSessions(ids))
    registry.announceDeletion(gone)
    for (const id of gone) {
      await service(ctx, 'sessionProjectionCache')?.requireTable?.().delete(id)
      ctx.emit('api-session/removed', id)
    }
    if (failure) throw failure
    if (remaining.length) throw new Error('部分子代理历史仍在使用。')
    return gone
  } finally { await registry.releaseReservations(reservations) }
}

export function installChildDeletion(ctx, unit, records = {}, ownership, write = fn => fn()) {
  const deleted = new Map(Object.entries(records))
  const pending = new Map(), dispose = []
  let tail = Promise.resolve(), bound = false
  function bind() {
    if (bound) return
    hideDeleted(ctx, deleted, ownership, dispose)
    bound = true
  }
  if (deleted.size) bind()
  ctx.effect(() => async () => {
    await tail
    for (const release of dispose.reverse()) release()
  })

  async function erase(id, registry, native) {
    const persistence = service(ctx, 'sessionPersistence')
    const headers = new Map()
    for (const { header } of await persistence.list()) headers.set(header.id, header)
    for (const s of ctx.sessions.list()) headers.set(s.id, s.header)
    const raw = headers.get(id)
    if (raw?.origin !== 'subagent') throw new Error('未找到该本地子代理。')
    const root = ownership?.headerOf?.(raw) ?? raw
    const { ids } = branch(headers, id, native, ownership)
    const runtime = service(ctx, 'subagents'), cleanup = []
    // 删除导致的停止不应再以「分工结束」唤醒父会话，其他代理照常结算。
    wrap(runtime?.manager, 'notifySettlement', original => function (activation, ...args) {
      if (!ids.has(activation.childId)) return original.call(this, activation, ...args)
    }, cleanup)
    try {
      let removed
      if (native) removed = await deleteNative(ctx, registry, [...ids])
      else {
        await stopLocal(ctx, root, ids, runtime)
        removed = await deleteLocked(ctx, ids)
      }
      // 整棵分支的内部目录已随父日志一起删除，只需在幸存的父目录摘掉入口。
      const previous = deleted.get(id), record = { createdAt: root.createdAt }
      if (previous) record.prior = [...(previous.prior ?? []), previous.createdAt]
      deleted.set(id, record)
      bind()
      await write(() => unit.putRecord('deleted_children', id, record))
      return removed
    } finally { for (const release of cleanup.reverse()) release() }
  }

  return id => {
    if (pending.has(id)) return pending.get(id)
    const registry = service(ctx, 'workspaceRegistry')
    const native = typeof registry?.acquireDeletionReservations === 'function'
    const result = (native ? registry.deletionTail : tail).then(() => erase(id, registry, native))
      .finally(() => pending.delete(id))
    tail = result.catch(() => {})
    if (native) registry.deletionTail = tail
    pending.set(id, result)
    return result
  }
}
