import { activityProjection, installAgentList, ownStats } from './modules/swarm/stats.js'
import { installCommunication, installSettlementMarks } from './modules/children/communication.js'
import { installBot } from './bot/http.js'
import { createBotActions } from './bot/actions.js'
import { installCompression } from './modules/lite/compact.js'
import { createProgress, createResumeState, installResume, isAstra, resumeLines } from './modules/resume/resume.js'
import { installAstraImages, matchesModel } from './modules/astra/images.js'
import { createPromptScope, createSidebarCheck, excludeFromSummary, installSwarm, promptModel } from './modules/swarm/index.js'
import { openSettings } from './modules/settings/index.js'
import { installUpdater } from './modules/resume/updater.js'
import { Relay, changedSinceCompletion, limits, metrics, trigger } from './relay.js'
import { installChildDeletion } from './modules/children/delete.js'
import { installOwnership } from './modules/children/transfer.js'
import { createHistorySearch, createSessions, installReceiptStream } from './sessions.js'
import { sourceRevision, retireSource, deletionEndpoint, createDeleteReservations } from './maintenance.js'

export const name = 'local-auto-handoff'
export const inject = [
  'connection', 'storage', 'storage.backend.json', 'sessions', 'sessionController', 'sessionPersistence',
  'workspaceRegistry', 'workingDirectory', 'sessionProjections', 'agents',
]

const keys = ['sessionStats', 'contextPressure']
const actions = new Set(['status', 'start', 'continue', 'cancel', 'retry', 'view', 'setAuto'])
const sameModel = (a, b) => a?.model === b?.model && a?.provider === b?.provider
const validId = s => typeof s === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(s)
const reply = (value, status = 200) => Response.json(value, { status, headers: { 'cache-control': 'no-store' } })

export function snapshot(projections, session) {
  const read = projections.getProjections ?? projections.snapshot
  const { values, meta } = read.call(projections, session, keys)
  return metrics({
    sessionStats: meta?.sessionStats?.error ? null : (session.inheritedEventCount > 0 || session.header?.isSeeded) ? ownStats(session, values.sessionStats) : values.sessionStats,
    contextPressure: meta?.contextPressure?.error ? null : values.contextPressure,
  })
}

export function endpoint(ctx, sessions, relay, reservations, shortfall = createSidebarCheck(ctx).check) {
  const searchHistory = createHistorySearch(ctx, relay)
  // DSH's exact Fetch routes are owner-only. This is deliberately a user
  // control, not a model tool for authorizing additional sessions.
  return async request => {
    if (request.method !== 'POST' || !/^application\/json(?:;|$)/i.test(request.headers.get('content-type') || '')) {
      return reply({ error: '仅接受 JSON POST' }, 415)
    }
    const unloading = () => reply({ error: '插件正在卸载，请刷新核对。' }, 409)
    let data
    try {
      const body = await request.text()
      if (body.length > 2048) throw new Error()
      data = JSON.parse(body)
    } catch { return reply({ error: '请求格式错误' }, 400) }
    const { sessionId, action, owner, active } = data ?? {}
    if (action === 'searchHistory') {
      if (relay.closed) return unloading()
      const { scope, query } = data
      if (typeof query !== 'string' || !['current', 'global'].includes(scope) ||
          ((scope === 'current' || sessionId != null) && !validId(sessionId))) return reply({ error: '搜索参数无效' }, 400)
      if (!query.trim()) return reply({ ok: true, hits: [] })
      try {
        const page = await searchHistory({ ...data, query: query.trim() }, request.signal)
        return page ? reply(page) : reply({ error: '搜索已过期，请重新搜索' }, 400)
      } catch {
        if (relay.closed) return unloading()
        return request.signal.aborted ? reply({ error: '搜索已取消' }, 499) : reply({ error: '会话历史暂时不可用' }, 503)
      }
    }
    // 分界线属于历史消息，不跟随当前的自动模式、选模或窗口开关。
    if (action === 'resumeLines') {
      if (relay.closed) return unloading()
      if (!validId(sessionId)) return reply({ error: '会话标识无效' }, 400)
      try { return reply({ sessionId, ids: await resumeLines(ctx, sessionId, sessions.resumeCounters) }) }
      catch { return reply({ error: '续接历史暂时不可用' }, 503) }
    }
    // 侧栏只查当前可见行，独立于模型和交接状态；不激活会话，不续期查看保护。
    if (action === 'sidebarShortfalls') {
      if (relay.closed) return unloading()
      const { ids } = data
      if (!Array.isArray(ids) || !ids.length || ids.length > 10 || !ids.every(validId) ||
          new Set(ids).size !== ids.length || Object.keys(data).length !== 2) return reply({ error: '会话列表请求无效' }, 400)
      const flags = await Promise.all(ids.map(shortfall.details ?? shortfall))
      const ownSteps = Object.fromEntries(ids.flatMap((id, i) => flags[i]?.ownSteps === undefined ? [] : [[id, flags[i].ownSteps]]))
      if (relay.closed) return unloading()
      return reply({ shortfallIds: ids.filter((_, i) => flags[i]?.short ?? flags[i]), ...(Object.keys(ownSteps).length && { ownSteps }) })
    }
    if (action === 'sidebarReasons') {
      if (relay.closed) return unloading()
      if (!validId(sessionId) || Object.keys(data).length !== 2) return reply({ error: '会话标识无效' }, 400)
      try {
        const result = await shortfall.reasons(sessionId)
        return relay.closed ? unloading() : reply(result)
      } catch { return reply({ error: '侧栏核验暂时不可用' }, 503) }
    }
    // 只匹配已登记提供商的本机目录。按提供商一次返回命中显示名的 ID，不收会话或控制参数。
    if (action === 'sidebarModels') {
      if (relay.closed) return unloading()
      const { provider } = data
      if (typeof provider !== 'string' || !provider || Object.keys(data).length !== 2) return reply({ error: '模型目录请求无效' }, 400)
      try {
        const llm = ctx.get?.('llm')
        if (!llm?.listProviders().some(p => p.id === provider)) return reply({ error: '模型目录不可用' }, 404)
        const rows = await llm.listModels(provider)
        if (relay.closed) return unloading()
        const ids = rows.filter(m => m.provider === provider && typeof m.id === 'string' && promptModel(m.name)).map(m => m.id)
        return reply({ provider, ids })
      } catch { return reply({ error: '模型目录不可用' }, 503) }
    }
    if (!validId(sessionId) || !validId(owner)) return reply({ error: '会话或窗口标识无效' }, 400)
    if (!actions.has(action)) return reply({ error: '插件后台不支持此操作，请更新并重启 DSH' }, 400)
    const state = () => ({ ...relay.state(sessionId), alwaysMonitor: true })
    try {
      if (relay.closed) return unloading()
      if (action === 'status' && data.deleteCheck === true) {
        const plan = await reservations?.check(sessionId)
        return reply({ ...state(), plan })
      }
      // 手动删除预检和自动清理查看保护不激活会话、不读模型。
      if (action === 'view' || data.viewing === true && action === 'status') relay.viewing?.(sessionId)
      if (action === 'view') return reply(state())
      if (action === 'cancel') {
        const current = relay.state(sessionId)
        if (current.phase === 'idle' && data.jobId === undefined) return reply(state())
        if (!validId(data.jobId) || current.id !== data.jobId) {
          return reply({ error: '交接记录已变化，请刷新后再停止。' }, 409)
        }
        await relay.cancel(sessionId)
        return reply(state())
      }
      if (action === 'setAuto' && (typeof data.enabled !== 'boolean' || !validId(data.autoRevision))) {
        return reply({ error: '请提供本会话自动模式开关值和当前版本' }, 400)
      }
      const manual = ['start', 'retry', 'continue'].includes(action)
      const prior = manual ? relay.records?.get(sessionId) : undefined
      if (manual && relay.deleting?.has(sessionId)) return reply({ error: '此会话正在删除，无法交接' }, 409)
      // 已驻留的会话在读取期间可能收到新输入。不能把它当作点击前的历史，降级为无单直开。
      const clicked = action === 'continue' ? sessions.peek?.(sessionId) : undefined
      const clickedSeq = clicked?.seq
      let session = await sessions.get(sessionId)
      if (relay.closed) return unloading()
      if (!session && manual) session = await sessions.activate(sessionId)
      if (relay.closed) return unloading()
      if ((manual && !session) || (session && (session.id !== sessionId || session.header.delegationDepth || ['subagent', 'side'].includes(session.header.origin)))) {
        return reply({ error: '仅支持在主会话中操作交接或续接开关' }, 409)
      }
      // 切换偏好不读取达限投影，也不接管在途交接的焦点或票据。
      const readings = action === 'setAuto' ? {} : session ? snapshot(ctx.sessionProjections, session) : metrics({})
      // 继续任务是显式手动操作，不必等待自动模式的显示名查询。
      const route = session && action !== 'continue' ? sessions.selection?.(session).model : undefined
      const stillSelected = () => (!sessions.peek || sessions.peek(sessionId) === session) &&
        sameModel(route, sessions.selection?.(session).model)
      const eligible = action !== 'continue' && !!session && !!(await relay.eligible?.(route))
      const preference = sessions.automation?.()
      const resuming = !!route && preference?.mode === 'resume' && await matchesModel(ctx.get?.('llm'), sessions, route, isAstra)
      if (relay.closed) return unloading()
      const mode = preference?.mode ?? 'handoff'
      const selected = () => (!preference || sessions.automation() === preference) && !!session && stillSelected()
      const eligibility = () => {
        const autoEligible = action === 'continue' ? undefined : mode === 'handoff' && eligible && selected()
        if (mode !== 'resume') return { autoEligible }
        const agent = ctx.agents?.get(sessionId)
        const resumeAvailable = !!agent && agent.session === session && !!sessions.resumeReady?.(agent)
        const current = resuming && selected()
        return { autoEligible, resuming, resumeAvailable, resumeEligible: current && resumeAvailable,
          ...(action === 'status' && current && session.eventAt && { resumeProgress: sessions.resumeProgress?.(session) }) }
      }
      if (action === 'setAuto') {
        // 未携带模式的旧客户端只能写交接开关，避免跨窗口切模式时改错偏好。
        if (mode === 'off' || (data.automationMode ?? 'handoff') !== mode || !selected()) {
          return reply({ error: '本会话或自动模式已变化，请刷新后重试。' }, 409)
        }
        const { autoEligible, resumeEligible, resumeAvailable } = eligibility()
        if (mode === 'resume' && !resumeEligible) return reply({ error: !resuming ? '仅当前在线的 6.3 Astra 主会话可使用此开关。'
          : !resumeAvailable ? '当前会话预设没有可用的续接服务。' : '会话已变化，请刷新后重试。' }, 409)
        if (mode === 'handoff' && !autoEligible) return reply({ error: '仅支持当前在线的 6.3 Astra 或 gemini-4-neon-high 主会话，请刷新后重试' }, 409)
        await relay.setAuto(sessionId, data.enabled, data.autoRevision, mode === 'resume')
        if (relay.closed) return unloading()
        if (!selected()) return reply({ error: '会话或模式已变化，请刷新核对保存结果。' }, 409)
        return reply({ ...state(), ...eligibility() })
      }
      if (manual && relay.records?.get(sessionId) !== prior) return reply({ error: '交接记录已变化，请刷新后再操作。' }, 409)
      if (action !== 'status' && data.viewing === true) relay.viewing?.(sessionId)
      relay.focus(sessionId, owner, active === true)
      if (manual) {
        if (action === 'retry' && (!validId(data.jobId) || relay.state(sessionId).id !== data.jobId)) {
          return reply({ error: '交接记录已变化，请刷新后再重试。' }, 409)
        }
        if (action === 'start' && relay.state(sessionId).phase === 'completed') {
          return reply({ error: '原任务已完成，请刷新后点“继续任务”。' }, 409)
        }
        if (action === 'continue') {
          const current = relay.state(sessionId)
          if (current.phase !== 'completed' || !current.id || current.id !== data.completedId) {
            return reply({ error: '完成记录已变化，请刷新后再继续任务。' }, 409)
          }
          if (clicked && (clicked !== session || changedSinceCompletion(session, clickedSeq))) {
            return reply({ error: '原会话已变化或收到新输入，请核对进度后再继续任务。' }, 409)
          }
        }
        // start() claims the source synchronously. Return the busy state now,
        // keeping the stop button available while the host is doing IO.
        void relay.start(session, 'manual', owner, action === 'retry', action === 'continue').catch(report)
      }
      return reply({ ...readings, ...state(), ...eligibility(), autoModel: eligible, ...(!session && action === 'status' && { projectionOnly: true }) })
    } catch (error) { return reply({ error: String(error?.message || error).slice(0, 500) }, 409) }
  }
}

function report(error) { console.error('[dsh-auto-handoff]', error) }

async function optional(label, install) {
  try { return await install() }
  catch { console.error(`[老Mon] ${label}未能加载，其他模块可继续使用。`) }
}

export async function apply(ctx, config = {}) {
  await ctx.sessionProjections.register?.(activityProjection)
  const sessions = createSessions(ctx)
  sessions.resumeCounters = createProgress()
  const runtime = { resume: createResumeState() }
  let compressionGate
  await installCompression(ctx, sessions, () => compressionGate?.(), runtime.resume)
  const prompts = createPromptScope(ctx, sessions)
  installAstraImages(ctx, sessions, installCommunication(ctx, sessions, prompts.project))
  // 两个 KV 互不依赖。先等两边都结算再启用功能，不能按默认偏好抢跑。
  const [prefs, tickets] = await Promise.allSettled([
    openSettings(ctx, runtime, limits(config)),
    Promise.resolve().then(() => ctx.storage.backend.get('json').kv.open({
      name: 'local_auto_handoff', version: 1, tables: ['jobs', 'monitor', 'reservations', 'transfers', 'deleted_children'], hasGlobal: false,
    })),
  ])
  if (prefs.status === 'rejected') {
    if (tickets.status === 'fulfilled') await tickets.value.close()
    throw prefs.reason
  }
  if (tickets.status === 'rejected') throw tickets.reason
  const settings = prefs.value, unit = tickets.value
  compressionGate = settings.compressionGate
  sessions.automation = settings.automation
  sessions.cleanupEnabled = () => settings.enabled('autoCleanup')
  sessions.minimumTurns = settings.minimumTurns
  sessions.minimumSteps = settings.minimumSteps
  sessions.childEnabled = () => settings.enabled('children') && !!runtime.children
  sessions.revision = (source, seq, pause) => sourceRevision(ctx, source, seq, pause)
  sessions.retire = (old, next, owner) => sessions.cleanupEnabled() && retireSource(ctx, owner, old, next)
  let relay
  try {
    runtime.relay = relay = new Relay(sessions, unit, { timeoutSeconds: config.timeoutSeconds, ...settings.limits() })
    relay.afterRemoval = ids => runtime.butler?.removed(ids)
    let installing = true
    // 只重叠独立读取。子代理监听安装完毕后才恢复主票据、计时器和清理保护。
    const children = optional('子代理移植', async () => {
      const { installChildren } = await import('./modules/children/index.js')
      return installChildren(ctx, { sessions, relay, resuming: runtime.resume.active,
        enabled: () => settings.enabled('children') && (installing || !!runtime.children) })
    })
    let snapshot
    try { snapshot = await unit.loadAll() }
    finally { runtime.children = await children; installing = false }
    await relay.restore(snapshot)
    sessions.ownership = installOwnership(ctx, relay, settings.minimumTurns, snapshot.tables.transfers)
    runtime.deleteChild = installChildDeletion(ctx, unit, snapshot.tables.deleted_children, sessions.ownership, commit => {
      const write = relay.writes.then(commit)
      relay.writes = write.catch(report)
      return write
    })
    sessions.moveRuns = (parent, next, ids) => {
      runtime.children?.move(parent, next, ids)
      sessions.moveSwarm?.(parent, next, ids)
    }
    runtime.reservations = createDeleteReservations(ctx, relay, settings, snapshot.tables.reservations)
  } catch (error) {
    if (relay) await relay.close()
    else await unit.close()
    throw error
  }
  ctx.effect(() => () => relay.close())
  // 独立于 Lite，在每次会话组装时读取已提交的原文；注册随注入作用域释放。
  await ctx.inject(['systemPrompt'], scope => prompts.register(scope, settings.prompt))
  sessions.resumeReady = agent => runtime.resume.ready?.(agent) ?? false
  const handingOver = new Set(['requesting', 'waiting', 'creating', 'sending', 'done'])
  const resumeControls = {
    enabled: id => !relay.closed && relay.resumeEnabled(id) && !relay.deleting.has(id) && !handingOver.has(relay.records.get(id)?.phase),
    revision: id => relay.autoRevision(id), exclude: excludeFromSummary, pressureHandled: true,
  }
  await ctx.inject(['llm', 'tokenMeter'], scope => installResume(scope, sessions, resumeControls, settings, runtime.resume))
  const thresholds = { sessions, minimumSteps: settings.minimumSteps, minimumTurns: settings.minimumTurns }
  installAgentList(ctx, thresholds)
  installSettlementMarks(ctx, thresholds)
  const shortfall = installSwarm(ctx, relay, settings.swarmPrompt, settings.minimumTurns, prompts)
  installReceiptStream(ctx, relay)
  sessions.onEnd(event => { if (!relay.closed) void relay.end(event).catch(report) })
  // 热重载时 firstLiveSeq 可能早于插件挂载；不补跑挂载前的历史投影。
  const baseline = relay.monitorFrom
  runtime.resetMonitor = () => {
    for (const session of ctx.sessions.list()) baseline.set(session, session.seq)
  }
  runtime.resetMonitor()
  ctx.sessionProjections.onChanged((session, key, value, seq) => {
    try {
      if (relay.closed || !keys.includes(key) || seq < (baseline.get(session) ?? 0) ||
          settings.automation().mode !== 'handoff' || ctx.agents.get(session.id)?.status !== 'running') return
      const reason = trigger(session, key, value, seq, relay.config)
      if (!reason || !relay.mayMonitor(session, seq)) return
      const prior = relay.records.get(session.id), revision = relay.autoRevision(session.id), automation = settings.automation()
      // 退出投影回调后再读会话模型，避免推进同级投影游标。
      queueMicrotask(async () => {
        try {
          const stopped = () => relay.closed || seq < (baseline.get(session) ?? 0) || ctx.sessions.get(session.id) !== session || relay.records.get(session.id) !== prior ||
            relay.autoRevision(session.id) !== revision || settings.automation() !== automation || runtime.resume.active.has(ctx.agents.get(session.id))
          if (stopped()) return
          const route = sessions.selection(session).model
          if (!await relay.eligible(route) || stopped()) return
          const current = sessions.selection(session).model
          if (sameModel(route, current)) {
            await relay.start(session, reason, undefined, false, false, seq)
          }
        } catch (error) { report(error) }
      })
    } catch (error) { report(error) }
  })
  let installing = true
  const remove = settings.protectDelete(deletionEndpoint(ctx, relay, runtime.reservations, runtime.deleteChild))
  const control = endpoint(ctx, sessions, relay, runtime.reservations, shortfall)
  const actions = createBotActions(ctx, { sessions, relay, settings: settings.fetch, remove, control })
  const [butler, lite] = await Promise.all([
    optional('管家', () => installBot(ctx, () => settings.enabled('butler'), actions)),
    optional('Lite', async () => {
      const { installLite } = await import('./modules/lite/index.js')
      return installLite(ctx, { config, enabled: key => settings.enabled(key) && (installing || !!runtime.lite) })
    }),
  ])
  runtime.butler = butler
  runtime.lite = lite
  installing = false
  await runtime.reservations.restore()
  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/auto-handoff', methods: ['POST'], requestBody: 'buffered',
    fetch: control,
  }), 'local-auto-handoff: controls')
  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/auto-handoff-delete', methods: ['POST'], requestBody: 'buffered',
    fetch: remove,
  }), 'local-auto-handoff: local deletion')
  runtime.updateStatus = installUpdater(ctx, import.meta.url)
  ctx.effect(() => settings.close)
  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/mon-modules', methods: ['POST'], requestBody: 'buffered', fetch: settings.fetch,
  }), 'local-auto-handoff: module settings')
}
