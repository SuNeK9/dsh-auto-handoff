import { summarize } from './summary.js'
import { checkpointId, createProgress, isAstra, isResumeModelBlocked, shouldResume } from './core.js'
export { automationDefaults, initialAutomation, createProgress, isAstra, isNeon, isResumeModelBlocked, resumeModels } from './core.js'

const routeOf = value => value?.provider && value?.model ? { provider: value.provider, model: value.model } : undefined
const sameRoute = (a, b) => a?.provider === b?.provider && a?.model === b?.model

// 每个宿主按提供方合并在途查询，切换适配器立即清空。仅缓存本机目录中的显示名。
export function createModelNames(ctx) {
  const catalogs = new Map()
  async function load(llm, provider) {
    let timer
    try {
      const rows = await Promise.race([
        Promise.resolve().then(() => llm.listModels(provider)), new Promise(resolve => { timer = setTimeout(resolve, 1800) }),
      ])
      const names = new Map()
      for (const row of rows ?? []) if (row.provider === provider) names.set(row.id, row.name)
      return names
    } catch { return new Map() } finally { clearTimeout(timer) }
  }
  async function matchesDisplayName(route, matches) {
    if (!route?.provider || !route.model) return false
    const { provider, model } = route, llm = ctx.get?.('llm')
    if (typeof llm?.listModels !== 'function') return false
    let hit = catalogs.get(provider)
    if (!hit || hit.until < Date.now()) {
      hit = { until: Date.now() + 60000, promise: load(llm, provider) }
      catalogs.set(provider, hit)
    }
    return matches((await hit.promise).get(model))
  }
  return { matchesDisplayName, resetModelNames: () => catalogs.clear() }
}

// ID 优先，其次同提供方目录；私有别名不在目录时才查精确路由。各功能各自提供匹配条件。
export async function matchesModel(llm, sessions, { provider, model, signal }, matches) {
  if (matches(model)) return true
  let listed = false
  const found = await sessions?.matchesDisplayName?.({ provider, model }, name => {
    listed = typeof name === 'string' && !!name
    return matches(name)
  })
  signal?.throwIfAborted()
  if (listed || typeof llm?.resolveModelInfo !== 'function') return !!found
  let row
  try { row = await llm.resolveModelInfo(provider, model, signal) }
  catch { /* 显示名不可用。 */ }
  signal?.throwIfAborted()
  return row?.provider === provider && row?.id === model && matches(row.name)
}

export function wrapMethod(object, key, factory, disposers) {
  if (typeof object?.[key] !== 'function') return false
  const descriptor = Object.getOwnPropertyDescriptor(object, key)
  let proto = object, method = descriptor
  while (!method && (proto = Object.getPrototypeOf(proto))) method = Object.getOwnPropertyDescriptor(proto, key)
  const original = method?.value ?? object[key]
  if (typeof original !== 'function') return false
  const wrapped = factory(original)
  Object.defineProperty(object, key, { configurable: true, writable: true, value: wrapped })
  disposers.push(() => {
    if (Object.getOwnPropertyDescriptor(object, key)?.value !== wrapped) return
    if (descriptor) Object.defineProperty(object, key, descriptor)
    else delete object[key]
  })
  return true
}

// Cordis 对每次服务读取都可能返回新代理。按原始引擎而非代理或预设名识别同一版本。
export const originalEngine = engine => engine?.[Symbol.for('cordis.original')] ?? engine
export function compactionFor(ctx, agent) {
  const presets = ctx.get?.('agentPresets')
  if (agent?.ctx && presets?.serviceFor) {
    const local = presets.serviceFor(agent, 'compaction')
    // 已绑定但未提供压缩的预设不借用其它作用域的引擎。
    if (local || presets.composedPreset?.(agent.ctx) != null) return originalEngine(local)
  }
  return originalEngine(ctx.get ? ctx.get('compaction') : ctx.compaction)
}

// 宿主会为同一份只读冷历史发放独立租约。只把段号挂在不可变数据上，
// 不延长缓存或租约的寿命；每次仍由宿主判断修订、删除和冷热切换。
const preparedLines = new WeakMap()
// 聊天窗口可能仅加载最后一页，不能用可见行数编号。冷历史按宿主快照顺序读，不激活会话。
export async function resumeLines(ctx, sessionId, progress, signal) {
  const live = ctx.sessions.get(sessionId)
  if (live && progress) return progress(live).boundaries
  const cold = !live && await (ctx.get ? ctx.get('sessionQuery') : ctx.sessionQuery)
    .observeSession(sessionId, { projectionMode: 'none', ...(signal && { signal }) })
  try {
    signal?.throwIfAborted()
    const view = live ?? cold, source = live ?? view.data ?? view, ids = []
    const floor = view.inheritedEventCount ?? source.inheritedEventCount ?? 0
    const end = live ? live.seq : view.cursor + 1
    const events = !source.readEvents && !source.snapshotEvents ? source.events : null
    const key = cold && view.source === 'prepared' && view.revision && (view.data ?? events)
    const saved = key && preparedLines.get(key)
    if (saved && saved.id === sessionId && saved.revision === view.revision && saved.floor === floor && saved.end === end) {
      return saved.ids.slice()
    }
    for (let a = floor; a < end; a += 128) {
      if (signal && a > floor) await new Promise(resolve => setImmediate(resolve))
      signal?.throwIfAborted()
      const b = Math.min(end, a + 128)
      if (events) {
        for (let i = a; i < b; i++) {
          const id = checkpointId(events[i])
          if (id) ids.push(id)
        }
        continue
      }
      const rows = source.readEvents ? await source.readEvents(a, b) : source.snapshotEvents(a, b)
      for (const event of rows) {
        const id = checkpointId(event)
        if (id) ids.push(id)
      }
    }
    signal?.throwIfAborted()
    if (key) preparedLines.set(key, { id: sessionId, revision: view.revision, floor, end, ids: ids.slice() })
    return ids
  } finally { if (cold) cold[Symbol.dispose]() }
}

// 只在第一次读取压缩模型目录时补计旧版分界线，平时不遍历会话。补计前的成功事务
// 暂存检查点 ID，与扫描期间的新提交合并去重；完成后只保存总数，删除历史也不扣减。
export function createCompressionStats(ctx, stored, write) {
  const restored = Number.isSafeInteger(stored?.count) && stored.count >= 0
  let count = restored ? stored.count : 0
  const savedIds = Array.isArray(stored?.pending) ? stored.pending : null
  let pending = !restored || savedIds ? new Set(savedIds ?? []) : null
  const controller = new AbortController(), { signal } = controller
  let scan, history, counting = !!pending && !!ctx.sessions?.list
  function persist() {
    const row = pending ? { count, pending: [...pending] } : { count }
    // 统计使用各版自己的设置写队列，写入失败不改变压缩结果。
    return write(row).catch(() => console.warn('[老Mon] 压缩次数暂未保存。'))
  }
  async function collect() {
    const service = key => ctx.get ? ctx.get(key) : ctx[key]
    const persistence = service('sessionPersistence')
    if (!persistence?.list || !service('sessionQuery')?.observeSession) return
    const rows = await persistence.list({ signal })
    const sessions = new Set(rows.map(row => row.header.id))
    for (const session of ctx.sessions.list()) sessions.add(session.id)
    history = new Set()
    for (const key of sessions) {
      await new Promise(resolve => setImmediate(resolve))
      signal.throwIfAborted()
      try {
        for (const id of await resumeLines(ctx, key, null, signal)) if (!pending.has(id)) history.add(id)
      } catch { /* 已删除或无法读取的旧记录不影响其他会话。 */ }
    }
    signal.throwIfAborted()
    count += history.size
    history = pending = null
    await persist()
  }
  return {
    snapshot: () => ({ compressionCount: count + (history?.size ?? 0), compressionCounting: counting }),
    start() {
      if (!counting || signal.aborted) return
      return scan ??= collect().catch(() => {
        if (!signal.aborted) console.warn('[老Mon] 旧压缩次数暂未补计。')
      }).finally(() => { counting = false })
    },
    record(id) {
      if (!id || signal.aborted || pending?.has(id)) return
      pending?.add(id)
      history?.delete(id)
      count++
      void persist()
    },
    close() { controller.abort() },
  }
}

function contextTokens(ctx, session, pending) {
  const projections = ctx.sessionProjections
  const read = projections.getProjections ?? projections.snapshot
  const snapshot = read.call(projections, session, ['contextPressure'])
  const pressure = !snapshot.meta?.contextPressure?.error && snapshot.values?.contextPressure
  const current = pressure?.projectedTokens ?? pressure?.pressureTokens ?? ctx.tokenMeter.measure(session).totalTokens
  return current + pending.reduce((n, m) => n + ctx.tokenMeter.estimateMessage(m), 0)
}

// 只有本模块本次事务及其摘要请求与常规 DSH 压缩分开处理。共享引擎和模型策略不变。
export function createResumeState() {
  return { active: new WeakSet(), regions: new WeakSet(), requests: new WeakSet(),
    get available() { return this.ready?.() ?? false }, ready: null, last: null }
}

const compatible = engine => typeof engine?.compactRegion === 'function' && typeof engine.regionDependencies === 'function'

const createsChild = new Set(['subagent', 'subagent_fork', 'workflow', 'ralph', 'spawn_teammate'])
const is63 = name => typeof name === 'string' && /(?:^|\D)6\.3(?!\d)/.test(name)
const delegated = (agent, header = agent?.session?.header) => header?.origin === 'subagent' ||
  header?.delegationDepth > 0 || agent?.options?.subagentDepth > 0

export function installNestingRule(ctx, sessions, enabled) {
  if (!ctx.effect) return
  const reason = '6.3 会话的子代理不能再创建下一级子代理，请由主会话直接派发。'
  const service = key => ctx.get ? ctx.get(key) : ctx[key]
  const names = sessions?.matchesDisplayName ? sessions : createModelNames({ get: service })
  let active = true
  ctx.effect(() => () => { active = false })
  const applies = agent => active && delegated(agent) && enabled()

  // 0.2 会话控制器的待选模型优先于旧请求；0.3+ 由 AgentModel 持有同一投影。
  function route(agent, session, view) {
    try {
      const current = agent?.model?.current?.()
      if (current) return current
      const p = service('sessionProjections')
      const selection = view ? view.projections?.values?.modelSelection :
        (p?.getProjections ?? p?.snapshot)?.call(p, session, ['modelSelection'])?.values?.modelSelection
      const selected = selection?.next ?? selection?.lastUsed
      if (selected) return selected
    } catch { /* 非派生工具也会读工具视图，不能让选模投影失败阻断通信。 */ }
    return session?.requestHeader?.()?.config ?? agent?.options
  }

  // 只沿委派关系向上找，普通分叉也有 parentSession，但它是另一棵树。
  // 0.3+ 重开深层子时中间创建者可能不驻留，root 和 ancestors 仍由 manager 保留。
  function lineage(agent, cold) {
    const live = service('subagents')?.manager?.resident?.get(agent.id)
    const owner = live?.root ?? live?.parent
    const ids = new Set([agent.id]), routes = [], missing = []
    if (owner) ids.add(owner.id)
    for (const id of live?.ancestors ?? []) ids.add(id)
    for (const id of ids) {
      const member = id === agent.id ? agent : service('agents')?.get(id) ?? (owner?.id === id ? owner : undefined)
      const session = member?.session ?? service('sessions')?.get(id)
      const row = session ? { header: session.header, route: route(member, session) } : cold?.get(id)
      if (!row) { if (!cold?.has(id)) missing.push(id); continue }
      if (row.route?.model) routes.push(row.route)
      const header = sessions?.ownership?.headerOf?.(row.header) ?? row.header
      if (delegated(member, header) && header?.parentSession) ids.add(header.parentSession)
    }
    return { routes, missing }
  }

  async function blocked(agent, signal, selected) {
    // 切模只改变下次请求；正在派发工具的这一步仍属于已记录的模型。
    if (!selected && agent.status === 'running') selected = agent.session?.requestHeader?.()?.config
    // 显示名和冷父查询会让出执行权；每次返回后重读当前整条链，不能用切模前的结果作决定。
    const cold = new Map(), checked = new Map()
    const key = r => JSON.stringify([r.provider, r.model])
    while (applies(agent)) {
      const { routes, missing } = lineage(agent, cold)
      if (selected?.model) routes.push(selected)
      if (routes.some(r => is63(r.model) || checked.get(key(r)))) return true
      const pending = routes.find(r => r.provider && !checked.has(key(r)))
      if (pending) {
        checked.set(key(pending), await matchesModel(service('llm'), names, { ...pending, signal }, is63))
      } else if (missing.length) {
        const id = missing[0]
        let view
        try {
          view = await service('sessionQuery')?.observeSession(id, { signal })
          cold.set(id, view && { header: view.header, route: route(null, view.data ?? view, view) })
        } catch { signal?.throwIfAborted(); cold.set(id, null) }
        finally { view?.[Symbol.dispose]?.() }
      } else return false
    }
    return false
  }

  function bind(key, install) {
    const attach = scope => {
      const off = []
      scope.effect(() => () => { for (const restore of off.reverse()) restore() })
      install(originalEngine(scope.get ? scope.get(key) : scope[key]), off)
    }
    if (ctx.inject) ctx.inject([key], attach)
    else attach(ctx)
  }
  // 三代的本地、外部、fork、工作流和自定义名称的入口均在这里汇合。
  // 不拦 materialize：它还负责旧子重开、收信和改模型。
  bind('subagents', (runtime, off) => {
    const guard = original => async function (spec, ...args) {
      const parent = spec.parent ?? spec.request?.parent
      if (applies(parent) && await blocked(parent, spec.signal)) throw new Error(reason)
      return original.call(this, spec, ...args)
    }
    wrapMethod(runtime, 'startActivation', guard, off)
    for (const key of ['startLocal', 'startExternal']) wrapMethod(runtime?.manager, key, guard, off)
  })
  ctx.on?.('tools/pre-execute', async ({ name, agent, signal }, next) => {
    if (createsChild.has(name) && applies(agent) && await blocked(agent, signal)) return { kind: 'deny', reason }
    return next()
  }, { prepend: true })
  // 只过滤本次视图，保留全局注册、控制工具、其他会话及已接受的批次。
  bind('tools', (tools, off) => {
    for (const key of ['view', 'visible']) wrapMethod(tools, key, original => function (agent, ...args) {
      const result = original.call(this, agent, ...args)
      if (applies(agent) && lineage(agent).routes.some(r => is63(r.model))) {
        const visible = new Map(result.visible ?? result)
        for (const name of createsChild) visible.delete(name)
        return result.visible ? { ...result, visible } : visible
      }
      return result
    }, off)
  })
  // ToolStep 先于 assemble 捕获；别名和冷父需异步解析，最终声明在 assemble 返回时才齐全。
  bind('systemPrompt', (prompt, off) => wrapMethod(prompt, 'assemble', original => async function (...args) {
    const result = await original.apply(this, args)
    const { agent, signal, modelSelection } = args[0] ?? {}
    if (applies(agent) && result.tools?.some(t => createsChild.has(t.name)) &&
        await blocked(agent, signal, modelSelection ?? result.variables)) {
      return { ...result, tools: result.tools.filter(t => !createsChild.has(t.name)) }
    }
    return result
  }, off))
}

export function installResume(ctx, sessions, controls, settings, resume) {
  installNestingRule(ctx, sessions, () => settings.enabled?.('blockNested63') !== false)
  const llm = ctx.llm
  if (!ctx.tokenMeter || typeof llm?.adapterStream !== 'function') return
  // 设置页可能先于首个会话打开。读已激活的预设模块，不加载/切换用户会话。
  const ready = agent => {
    if (agent) return compatible(compactionFor(ctx, agent))
    if (compatible(compactionFor(ctx))) return true
    const registry = ctx.get?.('agentPresets')
    if (!registry?.serviceFor) return false
    return registry.inspectCompositions?.().some(row => row.modules.some(m => m.moduleName === '@deepseek-ai/dsh-compaction-basic')) ||
      !!ctx.get?.('agents')?.list?.().some(a => compatible(compactionFor(ctx, a)))
  }
  const matches = route => route && matchesModel(llm, sessions, route, isAstra)
  const progress = sessions.resumeCounters ?? createProgress(), prepared = new WeakMap(), outgoing = new WeakMap(), disposers = []
  sessions.resumeProgress = session => {
    const { steps, totalSteps, turns } = progress(session)
    return { steps, totalSteps, turns, stepLimit: settings.automation().stepLimit }
  }
  const report = (event, phase, error) => { resume.last = { ...event, phase, time: Date.now(), ...(error && { error }) } }
  // 仅在当前代理的续接步骤里接管原生压力触发。共享引擎只包装一次，卸载恢复方法。
  const guarded = new WeakSet()
  function guardPressure(engine) {
    if (controls.pressureHandled || guarded.has(engine)) return
    guarded.add(engine)
    for (const key of ['compactIfNeeded', 'compactPressure']) {
      wrapMethod(engine, key, original => function (agent, ...args) {
        if (resume.active.has(agent) && (key === 'compactPressure' || args[0] === 'pressure')) return Promise.resolve(null)
        return original.call(this, agent, ...args)
      }, disposers)
    }
  }
  ctx.effect(() => () => {
    resume.ready = null
    delete sessions.resumeProgress
    for (const off of disposers.reverse()) off()
  })
  ctx.on('system-prompt/assemble', async (_base, context, next) => {
    const result = await next()
    if (context.agent) prepared.set(context.agent, routeOf(context.modelSelection) ?? routeOf(result.variables))
    return result
  }, { prepend: true })

  // 只在适配器出站边界替换普通对话的键，宿主会话、投影、路由和工具记录仍用原 ID。
  wrapMethod(llm, 'adapterStream', original => function (options, ...args) {
    if (!options.purpose && options.sessionId) {
      const session = ctx.sessions.get(options.sessionId)
      const selected = session && outgoing.get(session)
      if (selected && sameRoute(selected, options)) options = Object.freeze({ ...options, sessionId: selected.segment })
    }
    return original.call(this, options, ...args)
  }, disposers)

  async function compact(agent, engine, config, signal, valid) {
    const { session } = agent, nodes = session.surface.nodes
    const first = session.eventAt(nodes[0])?.type === 'system/message' ? 1 : 0
    if (nodes.length <= first) return null
    const route = routeOf(config)
    if (!route || await matchesModel(llm, sessions, route, isResumeModelBlocked)) {
      throw new Error('请在自动续接设置中重新选择压缩模型，不能使用 6.3 Astra 或 Neon 系列')
    }
    signal.throwIfAborted()
    if (!valid()) return null
    const check = () => {
      if (!valid()) throw new Error('模式或会话状态已变化，取消本次续接')
    }
    // 0.4 的 compactRegion 还调用 compactRange 和 routedBudgets；沿用所选预设依赖，只替换本次摘要。
    const local = { ctx: engine.ctx ?? ctx, regionDependencies: engine.regionDependencies, compactRange: engine.compactRange,
      routedBudgets: engine.routedBudgets?.bind(engine), pressureFailures: engine.pressureFailures,
      async summarize(input, _owner, abort) {
        const result = await summarize(ctx, input, route, abort, resume.requests, check, controls.exclude)
        check()
        return result
      } }
    resume.regions.add(local)
    try { return await engine.compactRegion.call(local, nodes[first], nodes.at(-1), agent, signal) }
    finally { resume.regions.delete(local) }
  }

  ctx.on('agent/pre-step', async ({ agent, modelSelection, messages = [], signal }, next) => {
    const { session } = agent
    const selected = routeOf(modelSelection) ?? prepared.get(agent)
    prepared.delete(agent)
    outgoing.delete(session)
    // 各级子代理和主会话走同一流程，进度、开关、预设和出站键只取当前代理，不跟随父会话。
    if (!session.header || session.header.origin === 'side' || !session.surface?.nodes || !session.eventAt) return next()
    const config = settings.automation(), state = progress(session)
    // 关闭自动化只停止新摘要，已提交的新段不能退回旧的上游键。
    const enabled = config.mode === 'resume' && controls.enabled(session.id)
    if (!enabled && !state.segment) return next()
    // 开关可在查显示名、选摘要模型或等待分段结果时关闭又重开；旧步骤不能借新版本提交。
    const revision = controls.revision(session.id)
    const valid = () => enabled && resume.ready === ready && config === settings.automation() &&
      controls.revision(session.id) === revision && controls.enabled(session.id)
    const route = selected ?? routeOf(agent.model?.current?.()) ?? routeOf(session.requestHeader?.()?.config) ?? routeOf(agent.options)
    if (!await matches(route)) return next()
    signal.throwIfAborted()
    if (state.segment) outgoing.set(session, { ...route, segment: state.segment })
    if (!valid()) return next()
    const pending = messages.length && sessions.staleNotice ? messages.filter(m => !sessions.staleNotice(m)) : messages
    const engine = compactionFor(ctx, agent)
    if (!compatible(engine)) {
      report({ steps: state.steps, tokens: contextTokens(ctx, session, pending) }, 'error', '当前会话预设没有兼容的压缩引擎')
      return next()
    }
    guardPressure(engine)
    resume.active.add(agent)
    try {
      const tokens = contextTokens(ctx, session, pending)
      const { steps, totalSteps, turns } = state
      let compacted = false
      if (shouldResume(session, { tokens, steps }, config)) {
        const event = { tokens, steps, totalSteps, turns, provider: config.provider, model: config.model }
        report(event, 'running')
        try {
          const result = await compact(agent, engine, config, signal, valid)
          compacted = !!result
          if (compacted) settings.compressionStats?.record(result.compactionId)
          report(event, compacted ? 'done' : valid() ? 'empty' : 'cancelled')
        } catch (error) {
          const cancelled = signal.aborted || !valid()
          report(event, cancelled ? 'cancelled' : 'error', String(error.message).slice(0, 160))
          signal.throwIfAborted()
          if (!cancelled) ctx.logger?.warn?.(`自动续接未完成：${error.message}`)
        }
      }
      signal.throwIfAborted()
      const { segment } = progress(session)
      if (segment) outgoing.set(session, { ...route, segment })
      const decision = await next()
      return compacted && decision.kind === 'enter' ? { ...decision, startsRequestSeries: true } : decision
    } finally { resume.active.delete(agent) }
  }, { prepend: true })
  resume.ready = ready
}
