import { AsyncLocalStorage } from 'node:async_hooks'
import { promptModel } from '../swarm/index.js'

// 仅按实际路由 ID 或提供方目录中的真实显示名判断目标模型；不读取用户文本或提示词。
const own = (value, key) => value && typeof value[key] === 'function'
const route = value => value && typeof value.provider === 'string' && typeof value.model === 'string'
  ? { provider: value.provider, model: value.model } : undefined
const current = agent => {
  try { return route(agent?.model?.current?.()) } catch { return undefined }
}
const targetRoute = async (value, sessions) => {
  const selected = route(value)
  if (!selected) return false
  if (promptModel(selected.model)) return true
  try {
    return await sessions?.matchesDisplayName?.(selected, promptModel) === true
  } catch { return false }
}

export const compressionBlockedCode = 'LOCAL_AUTO_HANDOFF_COMPACTION_BLOCKED'
export const compressionBlockedMessage = '当前模型禁止 DSH 上下文压缩，已在发送前阻止压缩请求。'
function blocked() {
  const error = new Error(compressionBlockedMessage)
  error.code = compressionBlockedCode
  error.compactionBlocked = true
  return error
}

export function wrapMethod(object, key, factory, disposers) {
  if (!own(object, key)) return false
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

// 与 Basic 的摘要选路保持一致：优先已回答的请求，按精确 provider/model 应用单模型覆盖。
async function summaryRoute(engine, agent) {
  const answered = await engine.answeredRoute
  const target = route(answered?.stateOf(agent.session)) ?? route(agent.session?.requestHeader?.()?.config) ?? route(agent.options)
  const config = engine.config
  const policy = config?.modelPolicies?.find(p => p.provider === target?.provider && p.model === target?.model)
  const provider = policy?.summarizationProvider ?? config?.summarizationProvider
  const model = policy?.summarizationModel ?? config?.summarizationModel
  return provider && model ? { provider, model } : target
}

function permitted(ctx, session, getGate) {
  try {
    const gate = getGate?.()
    if (gate?.blocked !== false || !Number.isSafeInteger(gate.threshold) || gate.threshold < 1 || !session) return false
    const projections = ctx.sessionProjections
    const read = projections.getProjections ?? projections.snapshot
    const snapshot = read.call(projections, session, ['contextPressure'])
    const pressure = snapshot.values.contextPressure
    if (snapshot.error || snapshot.meta?.contextPressure?.error || pressure?.error) return false
    const tokens = pressure.projectedTokens === undefined ? pressure.pressureTokens : pressure.projectedTokens
    return Number.isSafeInteger(tokens) && tokens >= gate.threshold
  } catch { return false }
}

// Cordis 对每次服务读取都可能返回新代理。按原始引擎而非代理或预设名识别同一版本。
const originalEngine = engine => engine?.[Symbol.for('cordis.original')] ?? engine
export function compactionFor(ctx, agent) {
  const presets = ctx.get?.('agentPresets')
  if (agent?.ctx && presets?.serviceFor) {
    const local = presets.serviceFor(agent, 'compaction')
    // 已绑定但未提供压缩的预设不借用其它作用域的引擎。
    if (local || presets.composedPreset?.(agent.ctx) != null) return originalEngine(local)
  }
  return originalEngine(ctx.get ? ctx.get('compaction') : ctx.compaction)
}

// 全局流与选模监听只安装一份，压缩入口按每个实际引擎安装一次。
export async function installCompression(ctx, sessions, getGate, resume) {
  if (typeof ctx?.inject !== 'function') return
  await ctx.inject(['llm'], scope => {
    const llm = scope.llm ?? scope.get?.('llm')
    if (!llm) return
    const disposers = [], liveRoutes = new WeakMap(), pendingRoutes = new WeakMap()
    const engines = new WeakSet(), detach = new Set()
    const calls = new AsyncLocalStorage()
    function attach(engine) {
      const compaction = originalEngine(engine)
      if (!compaction || engines.has(compaction)) return
      // 旧版本可由在用会话保留，直到最后一位使用者退出。引擎和插件谁先卸载都要还原方法。
      const undo = []
      const reset = () => {
        detach.delete(off)
        engines.delete(compaction)
        for (const dispose of undo.reverse()) dispose()
      }
      const off = compaction.ctx?.effect?.(() => reset) ?? reset
      detach.add(off)
      engines.add(compaction)
      guardEngine(compaction, undo)
    }
    const bind = agent => attach(compactionFor(scope, agent))
    const remember = payload => {
      const agent = payload?.agent
      if (!agent) return
      bind(agent)
      // 0.2 在 pre-step 前已组装本步路由，但事件不带 modelSelection。
      const selected = route(payload.modelSelection) ?? pendingRoutes.get(agent) ?? current(agent) ?? route(agent.options)
      pendingRoutes.delete(agent)
      if (selected) liveRoutes.set(agent, selected)
      else liveRoutes.delete(agent)
    }
    // modelSelection 与该步请求共用同一上下文；每步覆盖旧快照，避免切换后沿用旧 header。
    bind()
    for (const agent of scope.get?.('agents')?.list?.() ?? []) bind(agent)
    if (typeof scope.on === 'function') {
      const listen = (...args) => {
        const off = scope.on(...args)
        if (typeof off === 'function') disposers.push(off)
      }
      listen('agent/created', ({ agent }) => { bind(agent) })
      listen('agent-preset/selected', id => { bind(scope.get?.('agents')?.get(id)) })
      // internal/service 默认只向相同隔离组广播。后注册的预设服务也要在首次调用前接入。
      listen('internal/service', (key, engine) => { if (key === 'compaction' && engine) attach(engine) }, { global: true })
      listen('agent/pre-step', (payload, next) => { remember(payload); return next() }, { prepend: true })
      listen('system-prompt/assemble', async (_proposed, context, next) => {
        const result = await next()
        const selected = route(context?.modelSelection) ?? route(result?.variables)
        if (context?.agent) {
          if (selected) {
            pendingRoutes.set(context.agent, selected)
            liveRoutes.set(context.agent, selected)
          } else pendingRoutes.delete(context.agent)
        }
        return result
      }, { prepend: true })
    }
    function guardEngine(compaction, undo) {
      const guard = (key, index, automatic = false) => wrapMethod(compaction, key, original => async function (...args) {
        const agent = args[index], parent = calls.getStore()
        if ((key === 'compactRegion' || key === 'compactRange') && resume?.regions.has(this)) return original.apply(this, args)
        if ((key === 'compactPressure' || key === 'compactIfNeeded' && args[1] === 'pressure') && resume?.active.has(agent)) return null
        const nested = parent?.active && parent.agent === agent
        const explicit = automatic && route(args[1]?.config ?? args[1])
        // 自动路径优先本步已组装路由；手动路径优先最近一次已落地请求路由，不能沿用初始 options。
        const selected = explicit || (nested && parent.selected) ||
          (automatic && liveRoutes.get(agent)) || current(agent) ||
          route(agent?.session?.requestHeader?.()?.config) || route(agent?.options)
        const gated = (nested && parent.gated) || await targetRoute(selected, sessions) ||
          await targetRoute(await summaryRoute(compaction, agent), sessions)
        const call = {
          agent, session: agent?.session, selected, gated, active: true,
          lifetime: nested && parent.session === agent?.session ? parent.lifetime : undefined,
        }
        call.lifetime ??= call
        try {
          if (gated && !permitted(ctx, call.session, getGate)) throw blocked()
          return await calls.run(call, () => original.apply(this, args))
        } catch (error) {
          if (automatic && error?.code === compressionBlockedCode) return null
          throw error
        } finally { call.active = false }
      }, undo)
      guard('compactIfNeeded', 0, true)
      guard('compactPressure', 0, true)
      guard('compactNow', 0)
      guard('compactRegion', 2)
      guard('compactRange', 2)
      guard('summarize', 1)
    }
    // 捕获创建迭代器的调用，不按模型或会话 ID 缓存许可。重试可能改道，首次消费时再核实。
    wrapMethod(llm, 'stream', original => function (request, ...args) {
      if (request?.purpose !== 'compaction' || resume?.requests.has(request)) return original.call(this, request, ...args)
      const self = this, call = calls.getStore()
      return (async function* () {
        const target = await targetRoute(request, sessions)
        const associated = call?.lifetime?.active && call.session?.id != null && request.sessionId === call.session.id
        if ((target || (associated && call.gated)) && (!associated || !permitted(ctx, call.session, getGate))) throw blocked()
        yield* original.call(self, request, ...args)
      })()
    }, disposers)
    scope.effect(() => () => {
      calls.disable()
      for (const dispose of disposers.reverse()) dispose()
      for (const off of detach) off()
    })
  })
}

// 只压缩与原生完整页面逐字相符的模型展示，绝不从结构化值还原隐藏内容。
function pathsPage(text, paths) {
  if (!Array.isArray(paths) || paths.length < 3 || paths.length > 1000) return
  if (paths.some(p => typeof p !== 'string' || !p || /[\r\n]/.test(p)) || text !== paths.join('\n')) return
  let common = paths[0]
  for (const path of paths) {
    let n = 0
    while (n < common.length && common[n] === path[n]) n++
    common = common.slice(0, n)
    if (!common) return
  }
  const prefix = common.slice(0, Math.max(common.lastIndexOf('/'), common.lastIndexOf('\\')) + 1)
  if (!prefix || paths.some(p => p.length === prefix.length)) return
  return `共同前缀 ${JSON.stringify(prefix)}，以下按原顺序拼接：\n` + paths.map(p => p.slice(prefix.length)).join('\n')
}

function matchesPage(text, matches) {
  if (!Array.isArray(matches) || matches.length < 2 || matches.length > 1000) return
  const groups = new Map()
  for (const item of matches) {
    if (typeof item?.path !== 'string' || !item.path || /[\r\n]/.test(item.path) ||
        !Number.isSafeInteger(item.lineNumber) || item.lineNumber < 1 || typeof item.line !== 'string' || /[\r\n]/.test(item.line)) return
    if (!groups.has(item.path)) groups.set(item.path, [])
    groups.get(item.path).push(`${item.lineNumber}: ${item.line}`)
  }
  const native = [], short = []
  for (const [path, rows] of groups) {
    native.push(`${path}\nLine ${rows.join('\nLine ')}`)
    short.push(`${path}\n${rows.join('\n')}`)
  }
  if (text !== `Found ${matches.length} matches\n\n${native.join('\n\n')}`) return
  return `${matches.length} 处匹配（行号: 内容）\n${short.join('\n\n')}`
}

export function compactResult(exec, result, decision) {
  if (!['glob','grep'].includes(exec?.name) || exec.parent || exec.signal?.aborted ||
      result?.isError !== false || result.value?.incomplete !== undefined || decision?.kind !== 'accept' ||
      'content' in decision || 'value' in decision || !Array.isArray(result.content) || result.content.length !== 1) return decision
  const block = result.content[0]
  if (block?.type !== 'text' || typeof block.text !== 'string' || block.text.length > 512000) return decision
  const smaller = exec.name === 'glob' ? pathsPage(block.text, result.value?.paths) : matchesPage(block.text, result.value?.matches)
  if (!smaller || Buffer.byteLength(smaller) >= Buffer.byteLength(block.text)) return decision
  return { ...decision, content: [{ ...block, text: smaller }] }
}
