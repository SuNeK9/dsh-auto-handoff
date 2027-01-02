import { compactResult } from './compact.js'
import { connectKit } from './kit.js'
import { connectNotifications } from './notification.js'

// 仅按注册名过滤可选片段。不搜索用户文本、路径或完整提示词。
const appParts = new Set(['harness:source', 'app:web-surface'])
const omit = part => appParts.has(part?.name) && !part.complete && !part.retire && !part.required

function simplify(assembly, hide, hint) {
  if ((!hide && !hint) || !Array.isArray(assembly?.sections) || !Array.isArray(assembly.contexts)) return assembly
  const visible = list => hide && list.some(omit) ? list.filter(part => !omit(part)) : list
  const sections = visible(assembly.sections), contexts = visible(assembly.contexts)
  if (hint) {
    const index = sections.findIndex(part => part?.name === 'tool:pwsh' && !part.retire && !part.complete)
    const part = sections[index]
    if (typeof part?.text === 'string' && part.text.trim() && !part.text.includes(hint)) {
      const next = sections === assembly.sections ? sections.slice() : sections
      next[index] = { ...part, text: `${part.text}\n${hint}` }
      return { ...assembly, sections: next, contexts }
    }
  }
  return sections === assembly.sections && contexts === assembly.contexts ? assembly : { ...assembly, sections, contexts }
}

// 每块有独立的可选注入。服务缺席时等待，撤销时作废本轮令牌，重供时重新挂载。
// 运行中的回调只检查令牌和实时配置，不在旧作用域上注册新效果。
function optional(ctx, services, requested, attach) {
  let current
  function desired() {
    try { return requested() } catch { return false }
  }
  async function stop() {
    const old = current
    current = undefined
    try { await old?.fiber?.dispose() } catch { /* 已作废，不能影响其它功能 */ }
  }
  async function sync() {
    if (current && current.key === desired() && !current.failed) return
    if (current) await stop()
    const key = desired()
    if (key === false) return
    const run = current = { key }
    try {
      run.fiber = ctx.inject(services, async scope => {
        if (current !== run) return
        if (desired() !== key) { run.failed = true; return }
        const lease = run.lease = {}
        const active = () => current === run && run.lease === lease && !!lease.value && desired() === key
        try {
          scope.effect(() => async () => {
            run.lease = undefined
            try { await lease.value?.dispose?.() } catch { /* 宿主或第三方可能已更换服务 */ }
          })
          lease.value = await attach(scope, active, key)
          run.failed = !lease.value
        } catch { run.failed = true }
      })
      await run.fiber
    } catch { run.failed = true }
  }
  function value() {
    if (current && current.key === desired()) return current.lease?.value
  }
  return { sync, stop, value }
}

export async function installLite(ctx, { config = {}, enabled } = {}) {
  let closed = false
  function on(key) {
    try { return !closed && enabled?.(key) === true } catch { return false }
  }
  const hide = () => on('hideProductContext')
  const tools = () => on('localTools')
  const completion = 'suppressBackgroundJobCompletion'
  const failure = 'suppressBackgroundJobFailure'
  const kit = optional(ctx, ['shellEnv'], () => {
    if (!tools()) return false
    const { scoopRoot = '' } = config
    return typeof scoopRoot === 'string' ? scoopRoot : false
  }, connectKit)
  const prompt = optional(ctx, ['systemPrompt'], () => hide() || tools(), (scope, active) => {
    const dispose = scope.on('system-prompt/assemble', async (_proposed, context, next) => {
      const assembled = await next()
      if (!active()) return assembled
      let hint = ''
      try {
        const local = kit.value()
        if (local) {
          const session = context?.agent?.session
          if (!session || !scope.get('workingDirectory')?.host?.(session)) hint = local.hint
        }
      } catch { /* 无法判断执行位置时，不添加本机提示 */ }
      try { return simplify(assembled, hide(), hint) } catch { return assembled }
    })
    return { dispose }
  })
  // 搜索仅使用事件总线，不依赖提示、桌面或工具服务。
  const search = optional(ctx, [], () => on('compactSearch'), (scope, active) => {
    const dispose = scope.on('tools/post-execute', async (exec, result, next) => {
      const decision = await next()
      if (!active()) return decision
      try { return compactResult(exec, result, decision) } catch { return decision }
    }, { prepend: true })
    return { dispose }
  })
  const desktop = optional(ctx, ['desktopRuntime'],
    () => (on(completion) || on(failure)) && config.desktopNotifications !== false,
    (scope, active) => connectNotifications(scope, active, on))

  const parts = [kit, prompt, search, desktop]
  let pending = Promise.resolve()
  function sync() {
    pending = pending.then(async () => {
      if (!closed) await Promise.all(parts.map(part => part.sync()))
    })
    return pending
  }
  function status() {
    if (closed) return { message: '已卸载' }
    const items = [
      ['hideProductContext', '提示精简', prompt], ['compactSearch', '搜索压缩', search],
      ['localTools', '本机工具', kit], [completion, '屏蔽成功提醒', desktop], [failure, '屏蔽失败提醒', desktop],
    ]
    const ready = [], unavailable = []
    for (const [key, label, part] of items) {
      if (on(key)) (part.value() ? ready : unavailable).push(label)
    }
    const summary = []
    if (ready.length) summary.push(`已启用：${ready.join('、')}`)
    if (unavailable.length) summary.push(`暂不可用：${unavailable.join('、')}`)
    return { message: summary.join('；') || '全部关闭' }
  }
  ctx.effect(() => async () => {
    closed = true
    await Promise.all(parts.map(part => part.stop()))
  }, '轻量助手：释放可选服务和监听')
  await sync()
  return { sync, status }
}
