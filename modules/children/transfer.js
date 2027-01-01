import { catalog, id, readProjections, service } from './evidence.js'
import { ownStats, observedStats } from '../swarm/stats.js'
import { meetsMinimum, requiredTurns } from '../swarm/index.js'

// 0.2–0.4 没有 reparent API。创建头和父目录事件是不可逆的历史，不能改写归档。
// 当前归属存在已接收的主交接票据里；运行中直接换 Activation 的父、树根和容量槽，
// 冷恢复、历史地址、名称解析与 list_agents 共同使用同一份有效父子关系。
const keys = ['sessionStats', 'subagentTiming', 'inbox', 'goal']
const mailboxEmpty = inbox => !inbox || ['next-step','next-turn'].every(k => inbox[k]?.length === 0)
const relevant = m => ['agent-message','subagent-settled'].includes(m?.source?.kind)
const entry = ({ id, createdAt, mode, label, name }) => ({ id, createdAt, mode,
  ...(label != null && { label }), ...(name && { name }) })

function finished(values, stats, turns, steps) {
  const { subagentTiming: timing, inbox, goal } = values ?? {}
  return timing?.lastTurnCompleted === true && !timing.active && mailboxEmpty(inbox) &&
    (goal?.goal ?? goal?.current)?.phase !== 'active' && stats && meetsMinimum(stats, turns, steps)
}

// 保留 Cordis 的原始 this、服务生命周期及可释放的 Session 观察租约。
function wrap(obj, key, factory, dispose) {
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

export function installOwnership(ctx, relay, minimumTurns) {
  const owners = new Map(), incoming = new Map(), leaving = new Map(), disposers = []
  const wrapped = new WeakSet()
  function remember(job) {
    const { targetId, migration } = job
    if (!migration || !id(targetId) || !Array.isArray(migration.children)) return
    for (const link of migration.children) {
      if (!id(link.id) || !link.parents.includes(job.sessionId)) continue
      const was = owners.get(link.id)
      if (was && was.parents.length >= link.parents.length) continue
      const current = { ...link, parent: targetId, parentAt: migration.targetAt }
      owners.set(link.id, current)
      if (!incoming.has(targetId)) incoming.set(targetId, new Map())
      incoming.get(targetId).set(link.id, current)
    }
  }
  for (const job of relay.records.values()) if (job.phase === 'done' || job.transferred) remember(job)

  function headerOf(header) {
    const link = owners.get(header?.id)
    if (!link || header.origin !== 'subagent' || header.createdAt !== link.createdAt ||
        !link.parents.includes(header.parentSession)) return header
    return Object.freeze({ ...header, parentSession: link.parent })
  }
  function attach(session) {
    const header = headerOf(session.header)
    if (header !== session.header) session.header = header
  }
  // 桌面已缓存的子摘要不会因新父追加 catalog 而换父。随新父的投影视图给出
  // 已接收的直系边；旧目录、待接收的 migration 或同号的其他生命周期都不是凭据。
  function moved(header) {
    const rows = []
    for (const link of incoming.get(header.id)?.values() ?? []) {
      if (link.parentAt === header.createdAt && owners.get(link.id) === link && link.mode !== 'external') {
        rows.push({ id: link.id, createdAt: link.createdAt, parents: link.parents })
      }
    }
    return rows
  }
  function publish(target) {
    const value = moved(target.header)
    if (!value.length || !target.seq) return
    // 与目录共用真实水位，但使用独立键，不改写目录事件或伪造一次会话活动。
    const key = 'monTransferredChildren'
    ctx.sessionController?.controlState?.broadcast?.({
      type: 'projection', sessionId: target.id, seq: target.seq - 1,
      ...(ctx.sessionProjections.onEventChanged ? { changes: [{ key, val: value }] } : { key, value }),
    })
  }
  function project(header, snap) {
    const rows = snap?.values?.subagentCatalog
    if (!Array.isArray(rows) || !header) return snap
    const own = incoming.get(header.id)
    const keep = rows.filter(row => {
      const link = owners.get(row.id)
      return !link || row.createdAt !== link.createdAt || !link.parents.includes(header.id)
    })
    for (const row of own?.values() ?? []) {
      if (row.parentAt === header.createdAt && owners.get(row.id) === row && !keep.some(r => r.id === row.id)) keep.push(entry(row))
    }
    const links = own && moved(header)
    if (!links?.length && keep.length === rows.length && keep.every((r, i) => r === rows[i])) return snap
    return { ...snap, values: { ...snap.values, subagentCatalog: keep,
      ...(links?.length && { monTransferredChildren: links }) } }
  }
  function bind() {
    const query = service(ctx, 'sessionQuery'), runtime = service(ctx, 'subagents'), manager = runtime?.manager
    // Cordis 会给每次 get 返回新的上下文代理，检查底层自有方法而不是比较代理。
    const bound = (obj, key) => wrapped.has(Object.getOwnPropertyDescriptor(obj ?? {}, key)?.value)
    const hook = (obj, key, factory) => {
      if (bound(obj, key)) return
      wrap(obj, key, original => { const fn = factory(original); wrapped.add(fn); return fn }, disposers)
    }
    hook(query, 'observeSession', original => async function (...args) {
      const view = await original.apply(this, args)
      const header = headerOf(view.header), projections = project(header, view.projections)
      if (header === view.header && projections === view.projections) return view
      return Object.create(view, { header: { value: header, enumerable: true }, projections: { value: projections, enumerable: true },
        [Symbol.dispose]: { value: () => view[Symbol.dispose]?.() } })
    })
    hook(query, 'listSessions', original => async function (...args) {
      const list = await original.apply(this, args)
      return list.map(row => { const header = headerOf(row.header); return header === row.header ? row : { ...row, header } })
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
    // 0.2 的子任务正文已有旧父 ID；将它作为本子对现父的旧地址。仍走宿主的双向成员检查。
    hook(manager, 'sendMessage', original => function (sender, target, ...args) {
      const link = owners.get(sender.id)
      if (link?.parents.includes(target) && sender.session.header.createdAt === link.createdAt) target = link.parent
      return original.call(this, sender, target, ...args)
    })
    // READY 至新父首条输入被接收之间，原生结算不应再次启动旧父。失败时按原路释放。
    hook(manager, 'sendWaking', original => function (parent, message, delivery) {
      const queue = leaving.get(parent)
      if (queue && relevant(message)) {
        queue.push({ message, deliver: to => original.call(this, to, message, to.status === 'idle' ? 'queue' : 'steer') })
        return
      }
      return original.call(this, parent, message, delivery)
    })
    return manager
  }

  function begin(source) {
    const parent = ctx.agents.get(source.id), queue = []
    bind()
    leaving.set(parent, queue)
    return () => {
      if (!leaving.delete(parent)) return
      for (const { deliver } of queue) deliver(parent)
    }
  }
  async function prepare(source, target) {
    const manager = bind(), query = service(ctx, 'sessionQuery')
    const rows = catalog(ctx, source), parent = ctx.agents.get(source.id)
    const turns = requiredTurns(minimumTurns()), steps = relay.sessions?.minimumSteps?.()
    const keep = await Promise.all(rows.map(async row => {
      if (row.mode === 'external' || manager?.resident.has(row.id)) return false
      const s = ctx.sessions.get(row.id)
      if (s) {
        if (s.header.parentSession !== source.id || ctx.agents.get(row.id)?.status === 'running') return false
        const values = readProjections(ctx, s, keys)
        return finished(values, ownStats(s, values.sessionStats), turns, steps)
      }
      const view = await query.observeSession(row.id)
      try {
        if (view.header.origin !== 'subagent' || view.header.parentSession !== source.id || view.header.createdAt !== row.createdAt) {
          throw Error('子代理目录与当前归属不符：' + row.id)
        }
        return finished(view.projections?.values, await observedStats(view), turns, steps)
      } finally { view[Symbol.dispose]?.() }
    }))
    const children = rows.filter((row, i) => !keep[i] || manager?.resident.has(row.id) ||
      [...manager?.resident.values() ?? []].some(a => a.root === parent && a.ancestors?.[1] === row.id))
      .map(row => ({ ...entry(row), parents: [...(owners.get(row.id)?.parents ?? []), source.id] }))
    if (children.length && !manager?.resident) throw Error('当前宿主缺少可移交的子代理运行时')
    return { targetAt: target.header.createdAt, children }
  }

  function commit(source, target, job) {
    const parent = ctx.agents.get(source.id), next = ctx.agents.get(target.id), manager = bind()
    const ids = new Set(job.migration.children.map(row => row.id))
    if (parent?.session !== source || next?.session !== target || target.header.createdAt !== job.migration.targetAt) throw Error('交接主会话已变化')
    const queue = leaving.get(parent) ?? []
    leaving.delete(parent)
    remember(job)
    // 新父刚创建、尚未派活。整棵运行树使用原容量池，保留每个实例原有的释放回调。
    const pool = manager?.rootPools.get(parent)
    if (pool && ids.size) { manager.rootPools.set(next, pool); manager.rootPools.delete(parent) }
    for (const a of manager?.resident.values() ?? []) {
      if (a.root === parent && ids.has(a.ancestors[1] ?? a.childId)) {
        a.root = next
        a.ancestors = [next.id, ...a.ancestors.slice(1)]
      } else if (a.ancestry?.has(parent)) {
        a.ancestry.delete(parent); a.ancestry.add(next)
        if (a.parent === parent) a.parent = next
      }
    }
    for (const key of ids) {
      const s = ctx.sessions.get(key)
      if (s) attach(s)
    }
    relay.sessions.moveRuns?.(parent, next, ids)
    job.transferred = true
    // 保留原生目录事件格式，使新父第一帧就能显示成员；生命周期及子历史不重放。
    const existing = new Set()
    for (let i = target.seq - 1; i >= (target.inheritedEventCount ?? 0); --i) {
      const e = target.eventAt(i)
      if (e?.type === 'subagent/catalog') existing.add(e.data.childId)
    }
    for (const { id, createdAt, mode, label, name } of job.migration.children) if (!existing.has(id)) {
      target.append('subagent/catalog', { version: name ? 3 : mode === 'external' ? 2 : 0,
        childId: id, childCreatedAt: createdAt, mode, ...(label != null && { label }), ...(name && { name }) })
    }
    for (const { deliver } of queue) deliver(next)
    if (ids.size) publish(target)
  }
  if (owners.size) {
    bind()
    for (const s of ctx.sessions.list()) {
      attach(s)
      if (incoming.has(s.id)) publish(s)
    }
  }
  ctx.on('session/created', attach, { prepend: true })
  ctx.effect(() => () => {
    for (const fn of disposers.reverse()) fn()
    for (const [parent, queue] of leaving) for (const { deliver } of queue) deliver(parent)
    leaving.clear()
  })
  // 只在确有移植成员时告知新主归属，不要求旧主联络、停写或补派。
  function notice(migration) {
    const members = migration?.children.map(row => row.id).join('、')
    return members ? '\n子代理移植：原分工已随原编号转入本会话：' + members + '。工作自动延续，无需重复委派。' : ''
  }
  return { begin, prepare, commit, headerOf, notice }
}
