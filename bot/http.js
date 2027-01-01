import { readFile } from 'node:fs/promises'
import { createBotService, BotServiceError } from './service.js'
import { createBotModel } from './model.js'
import { diyModels, startDiy } from './actions.js'

const json = (body, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
const maxBytes = 9 * 1024 * 1024

// 使用 DSH 的 owner-only 路由。只允许管家自身的指令，不转发任意宿主命令。
export function botEndpoint(service, defaultAvatar, ctx) {
  return async request => {
    if (request.method !== 'POST' || !/^application\/json(?:;|$)/i.test(request.headers.get('content-type') ?? '')) {
      return json({ error: '仅支持 JSON POST。' }, 415)
    }
    if (!service) return json({ error: '管家存储未就绪，请检查插件后重启。' }, 503)
    let data
    try {
      if (Number(request.headers.get('content-length')) > maxBytes) return json({ error: '请求过大。' }, 413)
      const bytes = await request.arrayBuffer()
      if (bytes.byteLength > maxBytes) return json({ error: '请求过大。' }, 413)
      data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      if (bytes.byteLength > 256 * 1024 && !(data?.action === 'ask' && data.attachments?.length)) return json({ error: '请求过大。' }, 413)
    } catch { return json({ error: '请求内容无效。' }, 400) }
    try {
      if (data?.action === 'diyModels') return json(await diyModels(ctx))
      if (data?.action === 'diyStart') return json(await startDiy(ctx, data))
      const result = await service.run(data)
      return json(data.action === 'badge' ? { ...result, defaultAvatar } : result)
    } catch (error) {
      if (data?.action === 'diyModels') return json({ error: '无法读取 DSH 会话模型，请重新加载。' }, 503)
      if (data?.action === 'diyStart') return json({ error: error.message || '无法开启 DIY 会话。' }, 409)
      if (error instanceof BotServiceError) return json({ error: error.message }, 409)
      return json({ error: '管家服务暂不可用。' }, 503)
    }
  }
}

export async function installBot(ctx, enabled = () => true, actions) {
  let service, unit, defaultAvatar, disposed = false
  let tail = Promise.resolve()
  const active = () => !disposed && enabled()
  async function stop() {
    const old = service, db = unit
    service = unit = undefined
    try { await old?.close() } finally { await db?.close() }
  }
  async function change() {
    if (!active()) return stop()
    if (service) return service.resume()
    try {
      const [db, image] = await Promise.allSettled([
        ctx.storage.backend.get('json').kv.open({
          name: 'local_mon_butler', version: 1, tables: ['state'], hasGlobal: false,
        }),
        defaultAvatar ? undefined : readFile(new URL('../assets/mon.webp', import.meta.url)),
      ])
      if (db.status === 'rejected') throw db.reason
      unit = db.value
      if (image.status === 'rejected') throw image.reason
      if (!active()) return stop()
      if (image.value) defaultAvatar = `data:image/webp;base64,${image.value.toString('base64')}`
      service = await createBotService(unit, createBotModel(ctx, actions), { enabled: active })
      if (!active()) await stop()
    } catch {
      await stop()
      throw new Error('管家启动失败，请检查管家存储与插件目录。')
    }
  }
  function sync() {
    const result = tail.then(change)
    tail = result.catch(() => {})
    return result
  }
  ctx.effect(() => () => { disposed = true; return sync() })
  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/mon-butler', methods: ['POST'], requestBody: 'buffered',
    fetch: request => active() ? botEndpoint(service, defaultAvatar, ctx)(request) : json({ error: '管家已关闭，请先在「老Mon 模块」中开启。' }, 409),
  }), 'local-auto-handoff: bot')
  try { await sync() }
  catch { console.error('[老Mon] 无法初始化管家，请检查管家存储与插件目录。') }
  ctx.on?.('api-session/removed', id => {
    void service?.prune([id]).catch(() => console.error('[老Mon] 会话助手清理未保存，将在刷新时复核。'))
  })
  return { sync, removed: ids => service?.prune(ids, true), status: () => ({ message: !active() ? '已关闭，定时服务已停止。' : service ? '管家与定时服务运行中。' : '管家启动失败，请检查存储后重新开启。' }) }
}
