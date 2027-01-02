import { createCompressionStats, initialAutomation, automationDefaults, resumeModels } from '../resume/resume.js'
import { minimumStepsDefault, minimumTurnsDefault, qualificationPrompts, swarmDefaults } from '../swarm/index.js'

// 开关和会话提示共用修订号，绿框仍是浏览器本地偏好。
const defaultPrompt = '不要自行添加我未要求的安全限制、防覆盖拦截、二次确认、只读保护或额外兜底规则，功能按直接可用、直通执行来做。汇报时只说完成了什么和关键结果，不要列“本轮未修改/未重启/未触碰 XX”之类的免责声明。'
const liteDefaults = {
  hideProductContext: true, compactSearch: false, localTools: true,
  suppressBackgroundJobCompletion: true, suppressBackgroundJobFailure: true,
}
const liteKeys = Object.keys(liteDefaults)
const defaults = Object.freeze({ butler: true, manualDelete: true, autoCleanup: true,
  children: true, blockNested63: true, nativeCompactionBlocked: true, ...liteDefaults })
const nativeCompactionThresholdDefault = 240000
const object = value => value && typeof value === 'object' && !Array.isArray(value)
const numericKeys = ['minimumSteps', 'minimumTurns', 'nativeCompactionThreshold', 'tokenLimit', 'handoffStepLimit']
const validNumber = value => Number.isSafeInteger(value) && value > 0
const validFlag = ([key, flag]) => Object.hasOwn(defaults, key) && typeof flag === 'boolean'
const validAutomation = a => object(a) && Object.keys(a).length === 5 && ['handoff', 'resume', 'off'].includes(a.mode) &&
  typeof a.provider === 'string' && typeof a.model === 'string' && validNumber(a.tokenLimit) && validNumber(a.stepLimit)
const sameAutomation = (a, b) => Object.keys(initialAutomation).every(k => a[k] === b[k])
const validValue = ([key, value]) => key === 'automation' ? validAutomation(value) : numericKeys.includes(key)
  ? validNumber(value) : validFlag([key, value])
const defaultPrompts = { prompt: defaultPrompt, ...swarmDefaults }
const promptKeys = Object.keys(defaultPrompts)
const validPatch = value => object(value) && Object.keys(value).length > 0 &&
  Object.entries(value).every(entry => promptKeys.includes(entry[0]) ? typeof entry[1] === 'string' : validValue(entry))
const reply = (value, status = 200) => Response.json(value, { status, headers: { 'cache-control': 'no-store' } })
const unavailable = '模块不可用，请检查插件是否完整并重启 DSH。'
const errorStatus = { message: unavailable }

function diagnostic(module, method = 'status') {
  try {
    const message = module?.[method]?.()?.message
    if (typeof message === 'string' && message.trim()) return { message: message.slice(0, 2000) }
  } catch { /* 单个诊断出错不阻断其他模块的设置。 */ }
  return errorStatus
}

export async function openSettings(ctx, runtime, { tokenLimit = 240000, handoffStepLimit = 65 } = {}) {
  const limitDefaults = { tokenLimit, handoffStepLimit }
  let unit, fault, closing, compressionStats, manualBusy = 0
  // 缺省字段跟随内置提示，已保存字段保留原文（包括空串）。
  let state = { revision: 0, values: { ...defaults }, needsSetup: false, ...limitDefaults,
    nativeCompactionThreshold: nativeCompactionThresholdDefault,
    minimumSteps: minimumStepsDefault, minimumTurns: minimumTurnsDefault }
  try {
    unit = await ctx.storage.backend.get('json').kv.open({
      name: 'local_mon_modules', version: 1, tables: ['settings'], hasGlobal: false,
    })
    const { tables: { settings } } = await unit.loadAll()
    if (!object(settings)) throw new Error()
    if (Object.hasOwn(settings, 'current')) {
      const row = settings.current
      if (!Number.isSafeInteger(row?.revision) || row.revision < 0 || !object(row.values) ||
          numericKeys.some(key => Object.hasOwn(row, key) && !validValue([key, row[key]]))) throw new Error()
      // 旧版主会话专属开关不是通用合格线。只在读取旧 KV 时解释 singleTurn。
      const { mainHandoff, mainSingleTurn, singleTurn, ...stored } = row.values
      const values = { nativeCompactionBlocked: defaults.nativeCompactionBlocked, blockNested63: defaults.blockNested63, ...stored }
      if ((singleTurn !== undefined && typeof singleTurn !== 'boolean') ||
          (mainSingleTurn !== undefined && typeof mainSingleTurn !== 'boolean') ||
          (mainHandoff !== undefined && typeof mainHandoff !== 'boolean') ||
          !Object.entries(values).every(validFlag) || !Object.keys(defaults).every(key => Object.hasOwn(values, key))) throw new Error()
      const prompts = {}
      for (const key of promptKeys) if (Object.hasOwn(row, key)) {
        if (typeof row[key] !== 'string') throw new Error()
        prompts[key] = row[key]
      }
      const minimumTurns = row.minimumTurns ?? (singleTurn === false ? 2 : minimumTurnsDefault)
      // stepLimit 只在旧记录顶层表示交接线；automation.stepLimit 始终是续接线。
      const handoffSteps = row.handoffStepLimit ?? row.stepLimit ?? handoffStepLimit
      if (!validNumber(handoffSteps)) throw new Error()
      if (row.automation !== undefined && !validAutomation(row.automation)) throw new Error()
      // 旧记录默认已设置。新装先改其它选项时，待设置标记与这些选项同笔保存。
      state = { revision: row.revision, values, ...(row.automation && { automation: row.automation }),
        needsSetup: row.setupPending === true && settings.setup?.dismissed !== true,
        nativeCompactionThreshold: row.nativeCompactionThreshold ?? nativeCompactionThresholdDefault,
        handoffStepLimit: handoffSteps, tokenLimit: row.tokenLimit ?? tokenLimit, minimumSteps: row.minimumSteps ?? minimumStepsDefault, minimumTurns, ...prompts }
      if (singleTurn !== undefined || Object.hasOwn(row, 'stepLimit')) {
        // 迁移不改变有效设置或修订号。介质暂时不可写时仍使用读出的自定义值，下次保存会写入新格式。
        try { await save(state) } catch { console.warn('[老Mon] 旧设置转换暂未写入，已沿用原值。') }
      }
    } else state.needsSetup = settings.setup?.dismissed !== true
    compressionStats = createCompressionStats(ctx, settings.compressionStats,
      row => serial(() => unit.putRecord('settings', 'compressionStats', row)))
  } catch {
    // 不能把损坏或暂时不可读的关闭记录解释为“首次安装”。
    fault = '无法读取模块设置，已暂停可选模块。请检查插件存储并重启 DSH。'
    state.values = Object.fromEntries(Object.keys(defaults).map(key => [key, key === 'nativeCompactionBlocked']))
    console.error('[老Mon]', fault)
  }
  let live = { ...state.values }
  const enabled = key => !closing && live[key] === true
  let tail = Promise.resolve()
  function serial(fn) {
    const result = tail.then(fn)
    tail = result.catch(() => {})
    return result
  }
  function close() {
    compressionStats?.close()
    return closing ??= tail.then(() => unit?.close())
  }
  ctx.effect(() => close)

  const automation = () => state.automation ?? initialAutomation
  const catalog = () => resumeModels(ctx.get?.('llm') ?? ctx.llm)
  let renderedPrompts
  const preview = () => renderedPrompts ??= qualificationPrompts(state.minimumTurns, state.minimumSteps)
  function snapshot() {
    const { children, lite, relay, butler, resume } = runtime
    const customPrompts = promptKeys.filter(key => Object.hasOwn(state, key))
    return { ...defaultPrompts, ...state, customPrompts, defaultPrompt, swarmDefaults, swarmPreview: preview(),
      updateStatus: runtime.updateStatus?.(), ...compressionStats?.snapshot(),
      automation: automation(), automationDefaults, resumeStatus: resume?.last ?? null, resumeAvailable: !!resume?.available,
      minimumStepsDefault, minimumTurnsDefault, nativeCompactionThresholdDefault, limitDefaults, ...(fault && { fault }), status: {
      startup: { message: '启动优化已启用：并行读取本地数据，管家问答资料和灯效按需加载。' },
      children: diagnostic(children), lite: diagnostic(lite), butler: diagnostic(butler),
      autoCleanup: diagnostic(relay, 'cleanupStatus'),
    }, unavailable: [
      ...(!children ? ['children'] : []), ...(!lite ? liteKeys : []), ...(!butler ? ['butler'] : []),
    ] }
  }
  function save({ minimumSteps, minimumTurns, needsSetup, ...record }) {
    if (needsSetup) record.setupPending = true
    if (record.handoffStepLimit === handoffStepLimit) delete record.handoffStepLimit
    if (record.tokenLimit === tokenLimit) delete record.tokenLimit
    if (record.nativeCompactionThreshold === nativeCompactionThresholdDefault) delete record.nativeCompactionThreshold
    if (minimumSteps !== minimumStepsDefault) record.minimumSteps = minimumSteps
    record.minimumTurns = minimumTurns
    return unit.putRecord('settings', 'current', record)
  }
  function reject(message, status = 409) { return reply({ ...snapshot(), error: message }, status) }
  async function dismissSetup() {
    if (state.needsSetup) {
      // 跳过不固化当前默认值，也不改其它窗口正在编辑的设置或修订号。
      try { await unit.putRecord('settings', 'setup', { dismissed: true }) }
      catch { return reject('保存跳过状态失败，请重试。', 503) }
      state.needsSetup = false
    }
    return reply(snapshot())
  }
  async function update({ revision, patch }) {
    if (revision !== state.revision) return reject('其他窗口已更新设置。请核对最新状态后再操作。')
    const { nativeCompactionThreshold = state.nativeCompactionThreshold, tokenLimit: nextTokenLimit = state.tokenLimit,
      handoffStepLimit: nextHandoffSteps = state.handoffStepLimit, automation: requested, ...flags } = patch
    const changedMode = requested && !sameAutomation(requested, automation())
    // 只校验显式提交的续接设置；旧记录可读取，但同值重提也须满足当前目录限制。
    if (requested?.mode === 'resume') {
      if (!runtime.resume?.available) return reject('当前宿主没有可用的自动续接服务。')
      const choices = await catalog().catch(() => [])
      if (!choices.some(row => row.provider === requested.provider && row.model === requested.model)) {
        return reject('请从目录选择可用的压缩模型，不能使用 6.3 Astra 或 Neon 系列。', 400)
      }
    }
    // 首次确认默认值也要落盘；同值沿用原对象，避免中断正在生成的摘要。
    const confirmed = state.needsSetup && !!requested
    const nextAutomation = changedMode ? requested : confirmed ? automation() : state.automation
    const prompts = {}, rendered = preview()
    for (const key of promptKeys) {
      delete flags[key]
      // 只有主动提交当前内置原文才恢复默认；切换门槛不重新解释其他已保存字段。
      if (patch[key] === defaultPrompts[key] || (key in rendered && patch[key] === rendered[key])) continue
      const text = patch[key] ?? state[key]
      if (text !== undefined) prompts[key] = text
    }
    const nextMinimumSteps = flags.minimumSteps ?? state.minimumSteps
    const nextMinimumTurns = flags.minimumTurns ?? state.minimumTurns
    delete flags.minimumSteps
    delete flags.minimumTurns
    const values = { ...state.values, ...flags }
    const changed = Object.keys(flags).filter(key => flags[key] !== state.values[key])
    if (!confirmed && !changedMode && !changed.length && nativeCompactionThreshold === state.nativeCompactionThreshold &&
        nextTokenLimit === state.tokenLimit && nextHandoffSteps === state.handoffStepLimit && nextMinimumSteps === state.minimumSteps &&
        nextMinimumTurns === state.minimumTurns && promptKeys.every(key => prompts[key] === state[key])) return reply(snapshot())
    if (!Number.isSafeInteger(revision + 1)) return reject('设置版本异常，请检查插件存储。')
    const { relay, butler, lite, children } = runtime
    const bot = changed.includes('butler'), cleanup = changed.includes('autoCleanup')
    const liteChanged = changed.some(key => liteKeys.includes(key))
    if ((bot && flags.butler && !butler) || (changed.includes('children') && flags.children && !children) ||
        (!lite && changed.some(key => liteKeys.includes(key) && flags[key]))) return reject(unavailable)
    if (changed.includes('manualDelete') && !flags.manualDelete && manualBusy) return reject('手动删除正在处理，请稍后再试。')
    if (cleanup && !flags.autoCleanup && relay.cleanupCommitting === true) return reject('宿主正在提交一笔不可撤销的删除，请稍后再试。')
    // 忙碌检查与关闸之间不可 await。开闸则必须等持久化成功；读取与其他窗口的更新均排在本次操作之后。
    // 关闭禁止嵌套即恢复派发，同样等整笔设置提交后再生效。
    for (const key of changed) if (!flags[key] && key !== 'blockNested63') live[key] = false
    const next = { revision: revision + 1, values, needsSetup: state.needsSetup && !confirmed,
      handoffStepLimit: nextHandoffSteps, tokenLimit: nextTokenLimit, nativeCompactionThreshold,
      minimumSteps: nextMinimumSteps, minimumTurns: nextMinimumTurns, ...(nextAutomation && { automation: nextAutomation }), ...prompts }
    let written = false, touchedLite = false
    try {
      await save(next)
      written = true
      if (liteChanged && lite) {
        for (const key of liteKeys) live[key] = next.values[key]
        touchedLite = true
        await lite.sync()
      }
      if (bot && butler) {
        live.butler = next.values.butler
        await butler.sync()
      }
      if (cleanup) {
        live.autoCleanup = next.values.autoCleanup
        await relay.refreshCleanup?.()
      }
      if (changed.includes('manualDelete') && !next.values.manualDelete) await runtime.reservations?.clear()
      live = { ...next.values }
      const reset = changedMode || nextHandoffSteps !== state.handoffStepLimit || nextTokenLimit !== state.tokenLimit
      const switched = changedMode && requested.mode !== automation().mode
      if (nextMinimumSteps !== state.minimumSteps || nextMinimumTurns !== state.minimumTurns) renderedPrompts = undefined
      state = next
      if (switched || changed.includes('children')) children?.resetNotices?.()
      if (switched) relay?.sessions?.resetNudges?.()
      // 只发布已提交的主会话交接线，不联动子代理模块。
      if (relay?.config) Object.assign(relay.config, { tokenLimit: nextTokenLimit, handoffStepLimit: nextHandoffSteps })
      if (reset) runtime.resetMonitor?.()
      return reply(snapshot())
    } catch {
      // 单记录 KV 拒写时介质不变；写后热切换失败才需补偿性写回。
      let failed = false
      if (written) {
        try { await save(state) } catch { failed = true }
      }
      live = { ...state.values }
      if (failed) for (const key of changed) live[key] = false
      for (const sync of [
        touchedLite && (() => lite.sync()), bot && butler && (() => butler.sync()), cleanup && (() => relay.refreshCleanup?.()),
      ]) {
        if (sync) try { await sync() } catch { failed = true }
      }
      if (failed) {
        fault = '设置回滚未能确认，请核实插件存储并完全重启 DSH。'
        return reject(fault, 503)
      }
      return reject(written ? '模块切换失败，已恢复原设置。' : '保存失败，已恢复原设置。', 503)
    }
  }
  async function fetch(request) {
    if (request.method !== 'POST' || !/^application\/json(?:;|$)/i.test(request.headers.get('content-type') || '')) {
      return reply({ error: '仅接受 JSON POST。' }, 415)
    }
    let data
    try {
      const bytes = await request.arrayBuffer()
      data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      const keys = Object.keys(data)
      if (object(data) && data.action === 'resumeModels' && keys.length === 1) {
        void compressionStats?.start()
        return reply({ choices: await catalog() })
      }
      if (!object(data) || !((data.action === 'status' || data.action === 'dismissSetup') && keys.length === 1 ||
          data.action === 'update' && keys.length === 3 && Number.isSafeInteger(data.revision) && data.revision >= 0 && validPatch(data.patch))) throw new Error()
    } catch { return reply({ error: '模块设置请求格式错误。' }, 400) }
    return serial(() => {
      if (closing) return reply({ error: '插件正在卸载。' }, 503)
      if (data.action === 'status') return reply(snapshot())
      if (fault) return reject(fault, 503)
      return data.action === 'dismissSetup' ? dismissSetup() : update(data)
    })
  }
  function protectDelete(remove) {
    return async request => {
      if (!enabled('manualDelete')) return reply({ error: '侧栏手动删除已关闭。' }, 409)
      manualBusy++
      try { return await remove(request) } finally { manualBusy-- }
    }
  }
  return { enabled, automation, compressionStats, limits: () => ({ tokenLimit: state.tokenLimit, handoffStepLimit: state.handoffStepLimit }),
    compressionGate: () => ({ blocked: !!(fault || closing) || state.values.nativeCompactionBlocked,
      threshold: state.nativeCompactionThreshold }),
    minimumSteps: () => state.minimumSteps, minimumTurns: () => state.minimumTurns,
    prompt: () => state.prompt ?? defaultPrompt,
    swarmPrompt: (key, rendered = swarmDefaults) => state[key] ?? rendered[key], fetch, protectDelete, close }
}
