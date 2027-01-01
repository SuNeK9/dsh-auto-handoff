import { marker, summarize } from './summary.js'
import { matchesModel } from '../astra/images.js'
import { compactionFor, wrapMethod } from '../lite/compact.js'

export const automationDefaults = Object.freeze({ tokenLimit: 230000, stepLimit: 95 })
export const initialAutomation = Object.freeze({ mode: 'resume', provider: 'm', model: 'group/free', ...automationDefaults })
export const isAstra = name => typeof name === 'string' && /(?:^|\D)6\.3(?!\d)/.test(name) && /astra/i.test(name)
const routeOf = value => value?.provider && value?.model ? { provider: value.provider, model: value.model } : undefined
const sameRoute = (a, b) => a?.provider === b?.provider && a?.model === b?.model
const handingOver = new Set(['requesting', 'waiting', 'creating', 'sending', 'done'])

export async function resumeModels(llm) {
  if (!llm?.listProviders) return []
  const lists = await Promise.allSettled(llm.listProviders().map(async ({ id: provider }) => {
    const rows = await llm.listModels(provider)
    return rows.filter(row => row.provider === provider && row.id && !isAstra(row.name) && !isAstra(row.id)
      && (!row.inputModalities || row.inputModalities.includes('text')))
      .map(row => ({ provider, model: row.id, name: row.name || row.id }))
  }))
  return lists.flatMap(row => row.status === 'fulfilled' ? row.value : [])
}

function checkpointId(e) {
  if (e.type !== 'user/message' || e.surfaceOp?.op !== 'replace') return
  const { source, content } = e.data
  if (source?.kind === 'compact-checkpoint' && source.sourceCommandId === undefined &&
      typeof source.compactionId === 'string' && source.compactionId &&
      content?.some(block => block.type === 'text' && block.text === marker)) return source.compactionId
}

// 聊天窗口可能仅加载最后一页，不能用可见行数编号。冷历史按宿主快照顺序读，不激活会话。
export async function resumeLines(ctx, sessionId, progress) {
  const live = ctx.sessions.get(sessionId)
  if (live) return progress(live).boundaries
  const view = await ctx.get('sessionQuery').observeSession(sessionId, { projectionMode: 'none' })
  try {
    const source = view.data ?? view, ids = []
    const floor = view.inheritedEventCount ?? source.inheritedEventCount ?? 0
    for (let a = floor; a <= view.cursor; a += 128) {
      const b = Math.min(view.cursor + 1, a + 128)
      const rows = source.readEvents ? await source.readEvents(a, b)
        : source.snapshotEvents ? source.snapshotEvents(a, b) : source.events.slice(a, b)
      for (const event of rows) {
        const id = checkpointId(event)
        if (id) ids.push(id)
      }
    }
    return ids
  } finally { view[Symbol.dispose]() }
}

// 只追加本分支的累计统计。续接只移动基准，不改会话轮次、步数或历史。
// 重启时从同一份事件流恢复基准和段键，失败、取消及仅生成摘要都不移动基准。
export function createProgress() {
  const progress = new WeakMap()
  return session => {
    let state = progress.get(session)
    const floor = session.inheritedEventCount ?? 0
    if (!state || state.floor !== floor || state.next > session.seq) {
      state = { floor, next: floor, totalSteps: 0, turns: 0, baseSteps: 0, segment: null, boundaries: [],
        get steps() { return this.totalSteps - this.baseSteps } }
      progress.set(session, state)
    }
    while (state.next < session.seq) {
      const e = session.eventAt(state.next++)
      if (e.type === 'step/end') {
        state.totalSteps++
        if (state.lastTurn !== e.data.turn) state.turns++
        state.lastTurn = e.data.turn
      }
      const id = checkpointId(e)
      if (id) {
        state.boundaries.push(id)
        state.baseSteps = state.totalSteps
        state.segment = `session-${id}`
      }
    }
    return state
  }
}

// 继承的助手回复可能仍在待发送历史里，但没有本分支对应的 step/end。
// 同一条步数线独立核对可见助手消息，不能和新增步数相加，也不算进合格统计。
function visibleReplies(session) {
  let count = 0
  for (const seq of session.surface.nodes) if (session.eventAt(seq).type === 'assistant/message') count++
  return count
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

export function installResume(ctx, sessions, relay, settings, resume) {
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
  const busy = s => relay.closed || !relay.resumeEnabled(s.id) || relay.deleting.has(s.id) || handingOver.has(relay.records.get(s.id)?.phase)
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
    if (!route || await matches(route)) throw new Error('请在老Mon模块中选择另一款压缩模型')
    signal.throwIfAborted()
    if (!valid()) return null
    const check = () => {
      if (!valid()) throw new Error('模式或会话状态已变化，取消本次续接')
    }
    // 0.4 的 compactRegion 还调用 compactRange 和 routedBudgets；沿用所选预设依赖，只替换本次摘要。
    const local = { ctx: engine.ctx ?? ctx, regionDependencies: engine.regionDependencies, compactRange: engine.compactRange,
      routedBudgets: engine.routedBudgets?.bind(engine), pressureFailures: engine.pressureFailures,
      async summarize(input, _owner, abort) {
        const result = await summarize(ctx, input, route, abort, resume.requests, check)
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
    const enabled = config.mode === 'resume' && !busy(session)
    if (!enabled && !state.segment) return next()
    // 开关可在查显示名、选摘要模型或等待分段结果时关闭又重开；旧步骤不能借新版本提交。
    const revision = relay.autoRevision(session.id)
    const valid = () => enabled && resume.ready === ready && config === settings.automation() &&
      relay.autoRevision(session.id) === revision && !busy(session)
    const route = selected ?? routeOf(agent.model?.current?.()) ?? routeOf(session.requestHeader?.()?.config) ?? routeOf(agent.options)
    if (!await matches(route)) return next()
    signal.throwIfAborted()
    if (state.segment) outgoing.set(session, { ...route, segment: state.segment })
    if (!valid()) return next()
    const engine = compactionFor(ctx, agent)
    if (!compatible(engine)) {
      report({ steps: state.steps, tokens: contextTokens(ctx, session, messages) }, 'error', '当前会话预设没有兼容的压缩引擎')
      return next()
    }
    resume.active.add(agent)
    try {
      const tokens = contextTokens(ctx, session, messages)
      const { steps, totalSteps, turns } = state
      const nodes = session.surface.nodes
      const due = tokens >= config.tokenLimit || steps >= config.stepLimit ||
        (nodes.length >= config.stepLimit && visibleReplies(session) >= config.stepLimit)
      let compacted = false
      if (due && nodes.some(seq => {
        const e = session.eventAt(seq)
        return e.type !== 'system/message' && e.data.source?.kind !== 'compact-checkpoint'
      })) {
        const event = { tokens, steps, totalSteps, turns, provider: config.provider, model: config.model }
        report(event, 'running')
        try {
          compacted = !!await compact(agent, engine, config, signal, valid)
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
