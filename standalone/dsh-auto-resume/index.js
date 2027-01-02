import { createCompressionStats, createModelNames, createResumeState, installResume, resumeLines, matchesModel } from './resume.js'
import { createProgress, isAstra, automationDefaults, initialAutomation, resumeModels } from './core.js'
import { installChildDeletion } from './delete.js'
import { installSidebar } from './sidebar.js'
import { installAstraImages, installCommunication, installSettlementMarks } from './images.js'
import { installAgentList } from './stats.js'
import { installUpdater } from './updater.js'

export const name = 'local-auto-resume'
// 桌面版的压缩引擎可能仅存在于各个原生预设内，不能依赖根 compaction 服务。
export const inject = ['llm', 'sessions', 'agents', 'sessionProjections', 'tokenMeter', 'connection', 'storage', 'storage.backend.json']
const positive = n => Number.isSafeInteger(n) && n > 0
const reply = (body, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
const error = (message, status = 400) => reply({ error: message }, status)
const runtime = ({ enabled, provider, model, stepLimit, tokenLimit }) => ({
  mode: enabled ? 'resume' : 'off', provider, model, stepLimit, tokenLimit,
})

function selected(ctx, agent) {
  const current = agent.model?.current?.()
  if (current) return current
  // 0.2 的下次选模由会话控制器投影，可能不同于上一轮的请求头。
  const p = ctx.sessionProjections
  const row = (p.getProjections ?? p.snapshot).call(p, agent.session, ['modelSelection']).values?.modelSelection
  return row?.next ?? row?.lastUsed ?? agent.session.requestHeader?.()?.config ??
    ctx.get('agentDefaultModel')?.currentSelection?.() ?? agent.options
}

export async function apply(ctx, config = {}) {
  // 沿用独立版 v1 的 settings.current；单会话偏好另存同表，不改变旧版设置结构。
  const unit = await ctx.storage.backend.get('json').kv.open({
    name: 'local_auto_resume', version: 1, tables: ['settings', 'deleted_children'], hasGlobal: false,
  })
  let writes = Promise.resolve(), compressionStats
  ctx.effect(() => async () => { compressionStats?.close(); await writes; await unit.close() })
  const { tables: { settings: records, deleted_children } } = await unit.loadAll()
  compressionStats = createCompressionStats(ctx, records.compressionStats,
    row => enqueue(() => unit.putRecord('settings', 'compressionStats', row)))
  function enqueue(commit) {
    const result = writes.then(commit)
    writes = result.catch(() => {})
    return result
  }
  const deleteChild = installChildDeletion(ctx, unit, deleted_children, undefined, enqueue)
  const initial = config.provider && config.model ? config : initialAutomation
  // 只看全局记录，不把注入的初始模型或单会话开关当作已保存的续接配置。
  const { setupPending, ...saved } = records.current ?? {}
  let needsSetup = records.setup?.dismissed !== true && (!Object.hasOwn(records, 'current') || setupPending === true)
  let settings = { enabled: true, provider: initial.provider, model: initial.model, ...automationDefaults,
    minimumSteps: 16, minimumTurns: 1, ...saved, blockNested63: saved.blockNested63 !== false }
  const sidebar = await installSidebar(ctx, () => settings)
  let automation = runtime(settings)
  const sessions = { resumeCounters: createProgress(), ...createModelNames(ctx) }
  installAstraImages(ctx, sessions, installCommunication(ctx, sessions))
  const thresholds = { sessions, minimumSteps: () => settings.minimumSteps, minimumTurns: () => settings.minimumTurns }
  installAgentList(ctx, thresholds)
  installSettlementMarks(ctx, thresholds)
  const resume = createResumeState()
  const controls = {
    enabled: id => records[`session_${id}`]?.enabled !== false,
    revision: id => records[`session_${id}`]?.revision ?? 0,
  }
  installResume(ctx, sessions, controls, {
    compressionStats, automation: () => automation,
    enabled: key => settings[key] === true,
  }, resume)

  const updateStatus = installUpdater(ctx, import.meta.url)
  const status = () => ({ settings, last: resume.last, available: resume.available, needsSetup,
    ...compressionStats.snapshot(), updateStatus: updateStatus() })
  async function dismissSetup() {
    if (needsSetup) {
      await unit.putRecord('settings', 'setup', { dismissed: true })
      needsSetup = false
    }
    return reply(status())
  }
  async function persist(next, pending, nextAutomation = automation) {
    await unit.putRecord('settings', 'current', pending ? { ...next, setupPending: true } : next)
    settings = next
    needsSetup = pending
    automation = nextAutomation
  }
  async function setBlockNested63({ blockNested63 }) {
    if (typeof blockNested63 !== 'boolean') return error('请指定禁止 6.3 嵌套子代理的开关值。')
    if (blockNested63 !== settings.blockNested63) await persist({ ...settings, blockNested63 }, needsSetup)
    return reply(status())
  }
  async function preferences(body) {
    if (body.action === 'read') void compressionStats.start()
    const choices = await resumeModels(ctx.llm)
    if (body.action === 'save') {
      const { enabled, provider, model, tokenLimit, stepLimit, blockNested63 = settings.blockNested63,
        minimumSteps = settings.minimumSteps, minimumTurns = settings.minimumTurns } = body.settings ?? {}
      if (typeof enabled !== 'boolean' || typeof blockNested63 !== 'boolean' || ![tokenLimit, stepLimit, minimumSteps, minimumTurns].every(positive)) {
        return error('开关必须为布尔值，上下文、步数和轮次阈值都需要填写正整数。')
      }
      const choice = choices.find(item => item.provider === provider && item.model === model)
      if (enabled && !choice) return error('请选择可用的压缩模型，不能使用 6.3 Astra 或 Neon 系列。')
      if (enabled && !resume.available) return error('当前宿主没有可用的续接服务。', 409)
      const next = { enabled, blockNested63, tokenLimit, stepLimit, minimumSteps, minimumTurns,
        provider: choice?.provider ?? settings.provider, model: choice?.model ?? settings.model }
      const nextAutomation = runtime(next)
      const changed = Object.keys(nextAutomation).some(key => nextAutomation[key] !== automation[key])
      // 只改达标线或派发开关不算确认续接，也不取消正在生成的摘要。
      const pending = needsSetup && !changed && (minimumSteps !== settings.minimumSteps ||
        minimumTurns !== settings.minimumTurns || blockNested63 !== settings.blockNested63)
      await persist(next, pending, changed ? nextAutomation : automation)
    }
    return reply({ ...status(), choices, defaults: automationDefaults })
  }

  async function sessionStatus({ action, sessionId, enabled }) {
    const change = action === 'setAuto'
    if (change && typeof enabled !== 'boolean') return error('请指定本会话自动续接开关值。')
    const session = ctx.sessions.get(sessionId), agent = ctx.agents.get(sessionId)
    const main = session && agent?.session === session && !session.header.delegationDepth && !['subagent', 'side'].includes(session.header.origin)
    const route = main && selected(ctx, agent)
    // ID 和显示名共用一次查询。Neon High 可显示早期红框，但续接仍仅限 Astra。
    let astra = false
    const lightModel = !!(route?.provider && route.model && await matchesModel(ctx.llm, sessions, route, name => {
      astra = isAstra(name)
      return astra || /(?:^|[^a-z0-9_-])gemini[- ]4[- ]neon[- ]high(?![a-z0-9_-])/i.test(name)
    }))
    const eligible = astra && !!resume.ready?.(agent)
    if (change) {
      if (!eligible) return error('仅可设置当前预设支持续接的在线 6.3 Astra 主会话。', 409)
      const current = selected(ctx, agent)
      if (ctx.agents.get(sessionId) !== agent || current?.provider !== route.provider || current?.model !== route.model) {
        return error('会话或模型已变化，请刷新后重试。', 409)
      }
      if (controls.enabled(sessionId) !== enabled) {
        const key = `session_${sessionId}`, value = { enabled, revision: controls.revision(sessionId) + 1 }
        await unit.putRecord('settings', key, value)
        records[key] = value
      }
    }
    const progress = session ? sessions.resumeProgress(session) : { steps: null, totalSteps: null, turns: null, stepLimit: settings.stepLimit }
    const { minimumSteps, minimumTurns } = settings
    return reply({ sessionId, enabled: controls.enabled(sessionId), eligible, lightModel, active: settings.enabled, progress, minimumSteps, minimumTurns })
  }

  async function handle(request) {
    const body = await request.json().catch(() => null)
    const { action, sessionId } = body ?? {}
    try {
      if (typeof action !== 'string') return error('无效的自动续接操作。')
      if (action.startsWith('sidebar')) return await sidebar(body)
      if (action === 'status' && sessionId === undefined) return reply(status())
      if (action === 'read') return await preferences(body)
      if (action === 'dismissSetup') return await enqueue(dismissSetup)
      if (action === 'setBlockNested63') return await enqueue(() => setBlockNested63(body))
      if (action !== 'save') {
        if (typeof sessionId !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(sessionId)) return error('会话标识无效。')
        if (action === 'deleteSubagent') {
          try { return reply({ ok: true, removed: await deleteChild(sessionId) }) }
          catch (e) { return error(String(e?.message || '子代理删除失败。'), 409) }
        }
        if (action === 'resumeLines') return reply({ sessionId, ids: await resumeLines(ctx, sessionId, sessions.resumeCounters) })
        if (action === 'status') return await sessionStatus(body)
        if (action !== 'setAuto') return error('无效的自动续接操作。')
      }
      // JSON 后端每次发布整个单元，设置和底栏写入需要共用一条提交队列。
      return await enqueue(() => action === 'save' ? preferences(body) : sessionStatus(body))
    } catch (e) { return error(String(e?.message || '自动续接服务暂不可用。'), 503) }
  }
  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/auto-resume', methods: ['POST'], requestBody: 'buffered', fetch: handle,
  }), '自动续接')
}
