// 只匹配宿主的四对完整文案，既不看任务状态，也不改通知偏好。
const copies = new Map([
  ['后台任务已完成', ['有一个后台任务已结束。', 'suppressBackgroundJobCompletion']],
  ['Background Job Completed', ['A background job has finished.', 'suppressBackgroundJobCompletion']],
  ['后台任务失败', ['一个后台任务未能完成，请打开 DSH Desktop 查看详情。', 'suppressBackgroundJobFailure']],
  ['Background Job Failed', ['A background job could not finish. Open DSH Desktop for details.', 'suppressBackgroundJobFailure']],
])

function matches(value, enabled) {
  if (!value || typeof value !== 'object') return false
  // 不预读第三方 getter；未知对象和异常都交还给原方法。
  const pair = copies.get(Object.getOwnPropertyDescriptor(value, 'title')?.value)
  return !!pair && enabled(pair[1]) && Object.getOwnPropertyDescriptor(value, 'body')?.value === pair[0]
}

const key = 'notifyAttention'
// Cordis 可能为同一服务给出不同代理。用实例上的包装函数识别已有安装，
// 通过原始数据描述符取原方法，不将注入作用域绑定的代理函数留给后续调用。
const wrappers = new WeakMap()

function wrap(runtime) {
  const own = Object.getOwnPropertyDescriptor(runtime, key)
  let source = own
  for (let obj = Object.getPrototypeOf(runtime); obj && !source; obj = Object.getPrototypeOf(obj)) {
    source = Object.getOwnPropertyDescriptor(obj, key)
  }
  const original = source?.value
  if (typeof original !== 'function') return
  if (own && wrappers.has(original)) return wrappers.get(original)
  if (own ? !own.configurable && !own.writable : !Object.isExtensible(runtime)) return

  const requests = new Set()
  function wrapper(...args) {
    for (const request of requests) {
      try { if (request(args[0])) return } catch { /* 判断异常时保留通知 */ }
    }
    return Reflect.apply(original, this, args)
  }
  const descriptor = own ? { ...own, value: wrapper }
    : { configurable: true, writable: true, enumerable: false, value: wrapper }
  Object.defineProperty(runtime, key, descriptor)
  const record = { requests, wrapper, own }
  wrappers.set(wrapper, record)
  return record
}

export function connectNotifications(scope, active, enabled) {
  const runtime = scope.desktopRuntime
  const record = wrap(runtime)
  if (!record) return
  const request = value => active() && matches(value, enabled)
  const { requests, wrapper, own } = record
  requests.add(request)
  return {
    dispose() {
      if (!requests.delete(request) || requests.size) return
      wrappers.delete(wrapper)
      // 只还原本模块仍持有的方法。被第三方保存的旧包装也已变成纯透传。
      if (Object.getOwnPropertyDescriptor(runtime, key)?.value !== wrapper) return
      if (own) Object.defineProperty(runtime, key, own)
      else delete runtime[key]
    },
  }
}
