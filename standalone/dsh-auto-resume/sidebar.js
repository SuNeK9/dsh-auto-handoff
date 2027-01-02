// 由 standalone/sidebar-build.mjs 从完整版生成；侧栏模型与自动续接资格分别判断。
import { activityProjection, ownStats, observedStats } from './stats.js'

const reply = (value, status = 200) => Response.json(value, { status, headers: { 'cache-control': 'no-store' } })
const id = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(value)
const service = (ctx, name) => typeof ctx.get === 'function' ? ctx.get(name) : ctx[name]
function readProjections(ctx, s, keys) {
  const projections = ctx.sessionProjections
  const snap = (projections.getProjections ?? projections.snapshot).call(projections, s, keys)
  if (!snap.values || snap.error || keys.some(k => snap.meta?.[k]?.error || snap.meta?.[k]?.registered === false) ||
      (snap.asOfSeq != null && snap.asOfSeq !== s.seq - 1)) throw new Error('无法核对会话投影')
  return snap.values
}

const modelAllowsAuto = name => typeof name === 'string' && ((name.includes('6.3') && /astra/i.test(name)) || /(?:^|[^a-z0-9_-])gemini[- ]4[- ]neon[- ]high(?![a-z0-9_-])/i.test(name))
function promptModel(name) {
  if (!modelAllowsAuto(name)) return false
  // 只看最后一个路由段。保留既有的 GPT/DSH 前缀、紧凑写法、反序和 Fast/Free 显示名，
  // 不把提供方名、16.3、6.30、Astral 或其他 Neon 档位当成目标型号。
  const leaf = name.slice(name.lastIndexOf('/') + 1).trim()
  return /(?:^|[: ])gemini[- ]4[- ]neon[- ]high(?: (?:free|freeslow|模型))?$/i.test(leaf) ||
    /(?:^|[: _-])(?:v?6\.3[- _]*astra|astra[- _]*(?:fast[- _]+)?v?6\.3)(?:[- _](?:fast|free|freeslow|模型))?$/i.test(leaf)
}

const minimumStepsDefault = 16
const minimumTurnsDefault = 1
const positive = n => Number.isSafeInteger(n) && n > 0
const requiredTurns = value => positive(value) ? value : undefined
const natural = n => Number.isSafeInteger(n) && n >= 0
const meetsMinimum = (stats, turns, steps = minimumStepsDefault) => stats.steps >= steps && stats.turns >= turns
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

// 投影的 seq 指向 descriptor。旧式无序号快照只在没有继承前缀时沿用模式和标签。
function ownDescriptor(row, { subagent }, source, end, floor = source.inheritedEventCount ?? 0) {
  if (subagent?.mode !== row.mode || subagent.label !== row.label) return false
  const { seq } = subagent
  return seq === undefined ? floor === 0 : natural(seq) && seq >= floor && seq < end && source.isOwnSeq?.(seq) !== false
}

// 列表与明细只认同一份自身计数。达标、在途或身份不符时不回读历史。
async function shortfall(values, stats, row, turns, steps, worked) {
  if (!stats || meetsMinimum(stats, turns, steps) || !emptyInbox(values.inbox)) return
  if (row) {
    const timing = values.subagentTiming
    if (typeof timing?.lastTurnCompleted !== 'boolean' || timing.active) return
    if (timing.lastTurnCompleted) return stats
  }
  if (await worked()) return stats
}

// 只读当前可见父行及其直系目录。活动/清退中的子不下结论，冷记录变更才重读；不保留历史或消息。
function createSidebarCheck(ctx, minimumTurns = () => minimumTurnsDefault, minimumSteps = () => minimumStepsDefault) {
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
  function child(h, parent, row) {
    return h?.id === row.id && h.origin === 'subagent' && h.parentSession === parent &&
      h.delegationDepth === 1 && h.createdAt === row.createdAt
  }
  function idle(s, end) {
    const agent = ctx.agents.get(s.id)
    return ctx.sessions.get(s.id) === s && s.seq === end && (!agent || agent.status === 'idle' &&
      (!agent.session || agent.session === s) && !agent.inbox?.nextTurn?.length && !agent.inbox?.nextStep?.length)
  }
  // 异常结束可能需要回看整个自身区间。只缓存布尔值，序号或继承边界变化即重查。
  const work = new WeakMap()
  async function worked(s, end) {
    const saved = work.get(s), floor = s.inheritedEventCount ?? 0
    if (saved?.end === end && saved.floor === floor) return saved.value
    const value = await endedWithWork(s, end, floor)
    work.set(s, { end, floor, value })
    return value
  }
  function entries(rows) {
    if (!Array.isArray(rows)) return []
    return rows.filter(r => id(r?.id) && natural(r.createdAt) && ['continuable', 'one-shot'].includes(r.mode) &&
      (r.label == null || typeof r.label === 'string'))
      .map(({ id, createdAt, mode, label }) => ({ id, createdAt, mode, label }))
  }
  function share(token, read) {
    if (!inflight.has(token)) inflight.set(token, read().finally(() => inflight.delete(token)))
    return inflight.get(token)
  }
  function cold(key, turns, parent, row, steps) {
    return share(JSON.stringify([key, steps, turns, parent, row]), () => observe(key, turns, parent, row, steps))
  }
  async function observe(key, turns, parent, row, steps) {
    if (live(key)) return
    const stat = await service(ctx, 'sessionPersistence').stat(key)
    const valid = h => row ? child(h, parent, row) : main(h, key)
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
      const source = view.data ?? view, end = cursor + 1, floor = view.inheritedEventCount ?? source.inheritedEventCount
      const unavailable = k => p.meta?.[k]?.error || p.meta?.[k]?.registered === false
      if (row && (childKeys.some(unavailable) || !ownDescriptor(row, p.values, source, end, floor))) return
      const stats = await observedStats(view)
      const ended = () => endedWithWork(source, end, floor)
      if (row) {
        const missing = await shortfall(p.values, stats, row, turns, steps, ended)
        if (missing) {
          const { id, origin, createdAt, parentSession, delegationDepth } = stat.header
          value = { missing, revision: stat.revision, header: { id, origin, createdAt, parentSession, delegationDepth } }
        }
      } else {
        const rows = unavailable('subagentCatalog') ? [] : entries(p.values.subagentCatalog)
        const missing = !unavailable('sessionStats') && !unavailable('inbox') &&
          await shortfall(p.values, stats, row, turns, steps, ended)
        value = { rows, missing, revision: stat.revision, ...((floor > 0 || view.header.isSeeded) && { ownSteps: stats?.steps ?? null }) }
      }
    } finally { view[Symbol.dispose]() }
    const latest = await service(ctx, 'sessionPersistence').stat(key)
    if (latest?.revision !== stat.revision || !valid(latest.header) || latest.header.createdAt !== stat.header.createdAt || live(key)) return
    if (cache.size >= 2048) cache.delete(cache.keys().next().value)
    cache.set(key, { revision: stat.revision, turns, steps, created: stat.header.createdAt, parent, mode: row?.mode, label: row?.label, value })
    return value
  }
  async function unchanged(key, revision) {
    try { return (await service(ctx, 'sessionPersistence').stat(key))?.revision === revision }
    catch { return false }
  }
  async function member(parent, row, turns, steps) {
    if (running.has(row.id)) return
    const s = ctx.sessions.get(row.id), end = s?.seq
    let missing, header, revision
    if (s) {
      if (ended.get(s) !== end || !child(s.header, parent, row) || !idle(s, end)) return
      const values = readProjections(ctx, s, childKeys)
      if (!ownDescriptor(row, values, s, end)) return
      missing = await shortfall(values, ownStats(s, values.sessionStats), row, turns, steps, () => worked(s, end))
    } else {
      const state = await cold(row.id, turns, parent, row, steps)
      if (!state) return
      ;({ missing, header, revision } = state)
    }
    const current = () => !running.has(row.id) && child(s?.header ?? header, parent, row) &&
      (s ? ended.get(s) === end && idle(s, end) : !live(row.id))
    if (missing && current()) return { item: { id: row.id, label: row.label ?? '', ...missing }, current, revision }
  }
  async function inspect(key, turns, steps) {
    const s = ctx.sessions.get(key), end = s?.seq
    const current = () => s ? main(s.header, key) && idle(s, end) : !live(key)
    let rows, catalog, ownSteps, missing, revision
    if (s) {
      if (!main(s.header, key)) return false
      const values = readProjections(ctx, s, mainKeys)
      const stats = ownStats(s, values.sessionStats)
      if (s.inheritedEventCount > 0 || s.header.isSeeded) ownSteps = stats?.steps ?? null
      if (current()) missing = await shortfall(values, stats, undefined, turns, steps, () => worked(s, end))
      catalog = values.subagentCatalog
    } else {
      const state = await cold(key, turns, undefined, undefined, steps)
      if (!state) return false
      ;({ rows, missing, ownSteps, revision } = state)
    }
    // 只为本次请求保存游标。普通列表命中主会话时连子目录也不展开。
    let index = 0
    async function next() {
      rows ??= entries(catalog)
      while (index < rows.length && ctx.sessions.get(key) === s) {
        try {
          const hit = await member(key, rows[index++], turns, steps)
          if (hit && ctx.sessions.get(key) === s) return hit
        } catch { /* 单个子记录不可读不影响其他子代理。 */ }
      }
    }
    const first = missing && current() ? { item: { id: key, label: '主会话', ...missing }, current } : await next()
    async function collect() {
      const hits = []
      for (let hit = first; hit; hit = await next()) hits.push(hit)
      // 续查期间前面的命中可能已重启或达标。冷记录只核对修订，不再打开历史。
      for (const hit of hits) if (hit.revision) hit.stale = !await unchanged(hit.item.id, hit.revision)
      if (revision && rows.length && !await unchanged(key, revision) || ctx.sessions.get(key) !== s) return []
      return hits.filter(hit => !hit.stale && hit.current()).map(hit => hit.item)
    }
    return { ownSteps, first, collect }
  }
  function query(key, all) {
    const turns = requiredTurns(minimumTurns()), steps = minimumSteps()
    const token = `${steps}:${turns}:${key}`
    // 首查一结束就释放，明细续查不能让新列表沿用已恢复运行的旧命中。
    return share(`${all ? 'all' : 'list'}:${token}`, async () => {
      const state = await share(`head:${token}`, () => inspect(key, turns, steps).catch(() => false))
      if (!all) return state && { short: !!state.first, ownSteps: state.ownSteps }
      const items = state?.first ? await state.collect() : []
      return { minimumSteps: steps, minimumTurns: turns, items }
    })
  }
  const check = async key => !!(await query(key, false)).short
  check.details = key => query(key, false)
  check.reasons = key => query(key, true)
  return { start, finish, check }
}

export async function installSidebar(ctx, settings) {
  await ctx.sessionProjections.register?.(activityProjection)
  const { start, finish, check: shortfall } = createSidebarCheck(ctx,
    () => settings().minimumTurns ?? minimumTurnsDefault, () => settings().minimumSteps ?? minimumStepsDefault)
  const off = [ctx.on('subagent/start', start), ctx.on('subagent/end', finish)]
  let closed = false
  ctx.effect(() => () => {
    closed = true
    for (const dispose of off) if (typeof dispose === 'function') dispose()
  })
  const unloading = () => reply({ error: '插件正在卸载，请刷新核对。' }, 409)
  return async data => {
    const { action, sessionId } = data ?? {}
    if (action === 'sidebarShortfalls') {
      if (closed) return unloading()
      const { ids } = data
      if (!Array.isArray(ids) || !ids.length || ids.length > 10 || !ids.every(id) ||
          new Set(ids).size !== ids.length || Object.keys(data).length !== 2) return reply({ error: '会话列表请求无效' }, 400)
      const flags = await Promise.all(ids.map(shortfall.details ?? shortfall))
      const ownSteps = Object.fromEntries(ids.flatMap((id, i) => flags[i]?.ownSteps === undefined ? [] : [[id, flags[i].ownSteps]]))
      if (closed) return unloading()
      return reply({ shortfallIds: ids.filter((_, i) => flags[i]?.short ?? flags[i]), ...(Object.keys(ownSteps).length && { ownSteps }) })
    }
    if (action === 'sidebarReasons') {
      if (closed) return unloading()
      if (!id(sessionId) || Object.keys(data).length !== 2) return reply({ error: '会话标识无效' }, 400)
      try {
        const result = await shortfall.reasons(sessionId)
        return closed ? unloading() : reply(result)
      } catch { return reply({ error: '侧栏核验暂时不可用' }, 503) }
    }
    // 只匹配已登记提供商的本机目录。按提供商一次返回命中显示名的 ID，不收会话或控制参数。
    if (action === 'sidebarModels') {
      if (closed) return unloading()
      const { provider } = data
      if (typeof provider !== 'string' || !provider || Object.keys(data).length !== 2) return reply({ error: '模型目录请求无效' }, 400)
      try {
        const llm = service(ctx, 'llm')
        if (!llm?.listProviders().some(p => p.id === provider)) return reply({ error: '模型目录不可用' }, 404)
        const rows = await llm.listModels(provider)
        if (closed) return unloading()
        const ids = rows.filter(m => m.provider === provider && typeof m.id === 'string' && promptModel(m.name)).map(m => m.id)
        return reply({ provider, ids })
      } catch { return reply({ error: '模型目录不可用' }, 503) }
    }
    return reply({ error: '无效的侧栏操作。' }, 400)
  }
}
