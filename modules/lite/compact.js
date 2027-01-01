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

function wrapMethod(object, key, factory, disposers) {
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

// 强制开启，不读取 Lite 开关。所有公开入口、0.4 的内部切换/恢复路径和摘要流均在发出前检查。
export async function installCompression(ctx, sessions) {
  if (typeof ctx?.inject !== 'function') return
  await ctx.inject(['compaction', 'llm'], scope => {
    const compaction = scope.compaction ?? scope.get?.('compaction')
    const llm = scope.llm ?? scope.get?.('llm')
    const disposers = [], liveRoutes = new WeakMap()
    const remember = payload => {
      const agent = payload?.agent
      if (!agent) return
      const selected = route(payload.modelSelection) ?? current(agent) ?? route(agent.options)
      if (selected) liveRoutes.set(agent, selected)
      else liveRoutes.delete(agent)
    }
    // modelSelection 与该步请求共用同一上下文；每步覆盖旧快照，避免切换后沿用旧 header。
    if (typeof scope.on === 'function') {
      const off = scope.on('agent/pre-step', (payload, next) => { remember(payload); return next() }, { prepend: true })
      if (typeof off === 'function') disposers.push(off)
      const assembled = scope.on('system-prompt/assemble', async (_proposed, context, next) => {
        const result = await next()
        const selected = route(context?.modelSelection) ?? route(result?.variables)
        if (context?.agent && selected) liveRoutes.set(context.agent, selected)
        return result
      }, { prepend: true })
      if (typeof assembled === 'function') disposers.push(assembled)
    }
    const selectedRoute = agent => liveRoutes.get(agent) ?? current(agent) ?? route(agent?.options) ?? route(agent?.session?.requestHeader?.()?.config)
    const guard = async (agent, explicit) => await targetRoute(route(explicit) ?? selectedRoute(agent), sessions)
    const noAuto = original => async function (...args) {
      if (await guard(args[0], args[1]?.config ?? args[1])) return null
      return original.apply(this, args)
    }
    const noManual = original => async function (...args) {
      if (await guard(args[0])) throw blocked()
      return original.apply(this, args)
    }
    const noRegion = original => async function (...args) {
      if (await guard(args[2])) throw blocked()
      return original.apply(this, args)
    }
    // compactIfNeeded/compactPressure 覆盖 pressure、overflow、switchedHeader；compactRange 覆盖所有最终写面。
    wrapMethod(compaction, 'compactIfNeeded', noAuto, disposers)
    wrapMethod(compaction, 'compactPressure', noAuto, disposers)
    wrapMethod(compaction, 'compactNow', noManual, disposers)
    wrapMethod(compaction, 'compactRegion', noRegion, disposers)
    wrapMethod(compaction, 'compactRange', noRegion, disposers)
    wrapMethod(compaction, 'summarize', original => async function (...args) {
      if (await guard(args[1])) throw blocked()
      return original.apply(this, args)
    }, disposers)
    // 防止宿主新增未公开的 compaction 分支绕过服务入口；普通请求和非目标摘要路由原样通过。
    wrapMethod(llm, 'stream', original => function (request, ...args) {
      if (request?.purpose !== 'compaction') return original.call(this, request, ...args)
      const self = this
      return (async function* () {
        if (await targetRoute(request, sessions)) throw blocked()
        yield* original.call(self, request, ...args)
      })()
    }, disposers)
    scope.effect(() => () => { for (const dispose of disposers.reverse()) dispose() })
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
