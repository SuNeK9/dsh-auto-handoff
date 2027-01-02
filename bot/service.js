import {
  BotServiceError, check, errors, validText, singleLine, initial, validate, recover, snapshot,
  findBot, create, configure, schedule, unschedule, cancelProposal, ask, finish, summarize, intake, validImage,
  checkHistory, manageConversation, checkSchedule, sessionAssistant, validSourceId, linkSession, dropSources,
} from './state.js'
import { blocked } from './policy.js'
import { activityLog } from './activity.js'
import { validDisplayHint } from './model.js'
import { randomUUID } from 'node:crypto'

export { BotServiceError }

const sessionActions = ['openSession', 'forkSession', 'pinSession', 'unpinSession', 'archiveSession', 'unarchiveSession']
const string = description => ({ type: 'string', description })
const uiSchema = {
  name: 'dsh_ui',
  description: '在主人发问的 DSH 窗口操作。listPanels 查主面板及当前选择。openWorkspace 打开工作区空白会话；connectWorkspace 只连接；startSession 发起新会话，不能据此断言创建完成。forkSession 返回分支编号但不切换。',
  parameters: { type: 'object', additionalProperties: false, required: ['action'], properties: {
    action: { type: 'string', enum: [...sessionActions, 'openWorkspace', 'connectWorkspace', 'startSession', 'editProject', 'archiveAllSessions',
      'pickDirectory', 'listDirectory', 'createDirectory', 'listPanels', 'selectPanel', 'toggleSidebar'] },
    sessionId: string('目标会话 ID；默认用关联会话，未关联时用发问时的主视图。'),
    workspaceId: string('工作区 ID（非路径）；startSession 可省略。editProject、archiveAllSessions 仅新版支持。'),
    agentPreset: string('openWorkspace、connectWorkspace 或 startSession 的智能体预设。'),
    prompt: string('startSession 的输入框草稿，不会自动发送。'),
    clearPreviousDraft: { type: 'boolean', description: 'startSession 是否清掉原草稿。' },
    allowMigration: { type: 'boolean', description: 'forkSession 是否允许来源迁移。' },
    stopActivity: { type: 'boolean', description: 'archiveSession 是否停止目标正在执行的工作。' },
    panelId: string('selectPanel 使用 listPanels 返回的面板 ID；省略则返回会话。'),
    path: string('listDirectory 的目录（默认主目录）或 createDirectory 的父目录。'),
    name: string('createDirectory 的子目录名。'),
  } },
}

// 仅驻留在该轮 work。requestId 可供各窗口看进度，领取和回执还需发问窗口独有的 client。
function windowChannel(client, signal) {
  const calls = new Map()
  let closed = false
  function close() {
    closed = true
    for (const call of calls.values()) call.reject(signal.reason ?? new Error('本轮已结束。'))
    calls.clear()
  }
  signal.addEventListener('abort', close, { once: true })
  return {
    tool: { schema: uiSchema, async run(input, id) {
      signal.throwIfAborted()
      if (closed) throw new Error('本轮已结束。')
      if (sessionActions.includes(input.action)) {
        const sessionId = input.sessionId == null || input.sessionId === '$session' ? id : input.sessionId
        if (!sessionId) throw new Error('请指定要操作的 DSH 会话。')
        input = { ...input, sessionId }
      }
      const callId = randomUUID()
      return new Promise((resolve, reject) => calls.set(callId, { id: callId, input, resolve, reject }))
    } },
    take(key) {
      const call = calls.values().next().value
      if (key !== client || !call || call.sent) return
      call.sent = true
      return { id: call.id, input: call.input }
    },
    finish(data) {
      const call = calls.get(data.id)
      if (data.client !== client || !call?.sent || (!data.error && !Object.hasOwn(data, 'result'))) return false
      calls.delete(data.id)
      if (data.error) call.reject(new Error(data.error))
      else call.resolve(data.result)
      return true
    },
    close,
  }
}

export function queue() {
  let tail = Promise.resolve()
  return fn => {
    const result = tail.then(fn)
    tail = result.catch(() => {})
    return result
  }
}

// 状态事务只改顶层、配置、定时项和轮次外壳。旧活动日志与提案不会原地改写；
// 只有进行中的末轮会补填已接纳的图片引用，单独隔离它的附件。
function draftState(state) {
  const copy = item => ({ ...item })
  const bots = state.bots.map(b => {
    const turns = b.turns.map(copy)
    const last = b.active && turns.at(-1)
    if (last?.files) last.files = last.files.map(copy)
    return { ...b, turns, ...(b.source && { source: copy(b.source) }), ...(b.link && { link: copy(b.link) }) }
  })
  return { ...state, bots, profiles: state.profiles.map(copy), tasks: state.tasks.map(copy) }
}

// Only the owner opens/closes the KV unit. The service serializes read-modify-publish, never model calls.
export async function createBotService(unit, model, options = {}) {
  const clock = options.clock ?? options
  const now = clock.now ? () => clock.now() : Date.now
  const later = (fn, ms) => {
    const handle = clock.setTimeout ? clock.setTimeout(fn, ms) : setTimeout(fn, ms)
    handle.unref?.()
    return handle
  }
  const clear = handle => clock.clearTimeout ? clock.clearTimeout(handle) : clearTimeout(handle)
  const timeout = options.timeoutMs ?? 120000
  check(Number.isSafeInteger(timeout) && timeout > 0 && timeout <= 2147483647, '模型超时设置无效。')
  let state, wake, closing, listing, cache
  const jobs = new Map()
  // 关闭开关的写盘窗口不再触发模型；若设置未能保存，恢复被暂缓的调度。
  const enabled = options.enabled ?? (() => true)
  const ensureOpen = () => check(!closing && enabled(), '管家服务已关闭。')
  const deferred = new Map()
  const serial = queue()
  async function save(next) {
    try { await unit.putRecord('state', 'main', next) }
    catch { throw new BotServiceError(errors.storage) }
  }
  try {
    const { tables } = await unit.loadAll()
    const stored = tables.state
    check(stored && typeof stored === 'object' && !Array.isArray(stored), '未找到管家数据表。')
    if (Object.hasOwn(stored, 'main')) {
      state = structuredClone(stored.main)
      validate(state)
      if (recover(state, now())) await save(state)
    } else {
      state = initial()
      await save(state)
    }
  } catch { throw new BotServiceError('无法读取或初始化管家数据，请检查本地存储。') }

  // Settle independently of provider cancellation: even a provider ignoring AbortSignal cannot hold up close().
  function request(call, ms, expiresAt) {
    const controller = new AbortController(), { promise: result, resolve } = Promise.withResolvers()
    let settled = false
    function settle(out, abort = false) {
      if (settled) return
      settled = true
      clear(timer)
      if (abort) controller.abort()
      resolve(out)
    }
    const timer = later(() => settle({ timedOut: true }, true), ms)
    Promise.resolve().then(() => {
      // 认领写盘或开关暂缓可能已耗尽本期投递窗口，不能挤到下一期前追发。
      if (expiresAt !== undefined && now() > expiresAt) return settle({ missed: true })
      if (!settled && enabled() && !closing) return call(controller.signal)
    }).then(value => settle({ value }), () => settle({ failed: true }))
    return { result, cancel: () => settle({ cancelled: true }, true) }
  }

  // Model discovery is only for UI requests. Never query the catalog on a timer or on startup.
  function models() {
    if (cache && now() >= cache.at && now() - cache.at < 30000) return cache.models
    if (listing) return listing.result
    listing = request(() => model.list(), 5000)
    listing.result = listing.result.then(({ value }) => {
      const unique = new Map()
      if (Array.isArray(value)) for (const row of value) {
        if (singleLine(row?.id, 512) && singleLine(row.label, 512) && !blocked(row)) {
          unique.set(row.id, { id: row.id, label: row.label, ...(row.vision === true && { vision: true }),
            ...(validDisplayHint(row.displayHint) && { displayHint: row.displayHint }) })
        }
        if (unique.size === 512) break
      }
      cache = { at: now(), models: [...unique.values()] }
      return cache.models
    }).finally(() => { listing = undefined })
    return listing.result
  }

  function complete(draft, job, out) {
    const { value } = out
    const error = out.storage ? errors.storage : out.timedOut ? errors.timeout : out.missed ? errors.missed : undefined
    if (job.method === 'answer') {
      const b = findBot(draft, job.id)
      if (job.refs && !error) {
        const images = b.turns.at(-1).files?.filter(f => f.type === 'image')
        if (images?.length === job.refs.length && job.refs.every(validImage)) images.forEach((image, i) => { image.ref = job.refs[i] })
      }
      const proposal = job.input.scheduled ? undefined : value?.proposal
      const ok = proposal !== undefined || (validText(value, 12000) && value.trim())
      finish(draft, b, error ?? (value?.missingSource ? errors.source : ok ? undefined : errors.answer), value, now(), proposal, jobs.get(job.id)?.activity)
    } else {
      const p = draft.profiles.find(p => p.id === job.id)
      delete p.summarizing
      if (error || !validText(value?.experience, 4000) || !validText(value?.trivia, 4000)) {
        p.error = error ?? errors.summary
        return
      }
      p.experience = value.experience
      p.trivia = value.trivia
      p.lastSummaryAt = now()
      p.version++
    }
  }
  function launch(job) {
    let phase = job.input.source ? '正在读取关联会话' : '正在准备上下文'
    let tools = 0, lastTool = '', unsubscribe
    const activity = job.method === 'answer' ? activityLog(now, phase, model.handoffState) : undefined
    const work = request(async signal => {
      const { source, client, ...input } = job.input
      if (activity && (source || input.targetSession)) {
        unsubscribe = model.observeAgent?.(source ?? { id: input.targetSession }, state => {
          if (signal.aborted || closing || !enabled() || jobs.get(job.id) !== work) return
          activity.native(state)
        })
      }
      if (source) {
        input.targetSession = source.id
        try { input.session = await model.excerpt(source, input.prompt, signal) }
        catch { return { missingSource: true } }
        if (signal.aborted || !enabled() || closing) return
      }
      if (client) {
        work.channel = windowChannel(client, signal)
        input.ui = work.channel.tool
      }
      return model[job.method]({ ...input, signal,
        ...(job.method === 'answer' && {
          progress(label, tool, detail) {
            if (signal.aborted || closing || jobs.get(job.id) !== work) return
            activity.progress(label, tool, detail)
            phase = label
            if (tool) { tools++; lastTool = tool; work.preview = '' }
          },
          preview(text) { if (!signal.aborted && validText(text, 12000)) work.preview = text },
          admitted(refs) { if (!signal.aborted) job.refs = structuredClone(refs) },
        }),
      })
    }, timeout, job.expiresAt)
    work.requestId = randomUUID()
    work.activity = activity
    work.progress = () => ({ phase, tools, lastTool, activity: activity?.snapshot() })
    jobs.set(job.id, work)
    void work.result.then(out => {
      unsubscribe?.()
      work.channel?.close()
      if (closing || out.cancelled) return
      return serial(async () => {
        // A reset and then a second ask can reuse the same bot id. Only the exact claim may finish.
        if (closing || jobs.get(job.id) !== work) return
        let draft = draftState(state)
        try {
          complete(draft, job, out)
          await save(draft)
        } catch {
          // The last durable claim remains non-replayable. Release the UI in memory, without another charge.
          draft = draftState(state)
          complete(draft, job, { storage: true })
        }
        adopt(draft)
      })
    })
  }
  function adopt(next, job) {
    state = next
    const active = id => state.bots.some(b => b.id === id && b.active) || state.profiles.some(p => p.id === id && p.summarizing)
    for (const [id, work] of jobs) if (!active(id)) {
      jobs.delete(id)
      work.cancel()
    }
    if (closing) return
    if (job) deferred.set(job.id, job)
    if (enabled()) {
      for (const [id, task] of deferred) if (active(id)) launch(task)
      deferred.clear()
    }
    arm()
  }

  // Exactly one wake-up for the nearest eligible deadline. Busy bots resume their own queue on completion.
  function nextDue() {
    let next
    state.tasks.forEach((t, task) => {
      if (!t.done && (!next || t.at < next.at) && !findBot(state, t.botId).active) next = { at: t.at, task }
    })
    state.profiles.forEach((p, profile) => {
      if (!p.summarizing && p.due !== undefined && (!next || p.due < next.at)) next = { at: p.due, profile }
    })
    return next
  }
  function arm(next = nextDue()) {
    if (wake !== undefined) clear(wake)
    wake = undefined
    if (!next || closing || !enabled()) return
    wake = later(() => {
      wake = undefined
      return serial(fire)
    }, Math.max(0, Math.min(next.at - now(), 2147483647)))
  }
  async function fire() {
    if (closing || !enabled()) return
    const next = nextDue()
    const at = now()
    if (!next || next.at > at) return arm(next)
    const draft = draftState(state), task = next.task !== undefined && draft.tasks[next.task]
    let job = task ? ask(draft, findBot(draft, task.botId), task.prompt, at, task) : summarize(draft, draft.profiles[next.profile])
    // Advance the occurrence/cursor on disk BEFORE dispatch. A crash may skip it, but cannot bill it twice.
    try { await save(draft) }
    catch {
      if (job) complete(draft, job, { storage: true })
      job = undefined
    }
    adopt(draft, job)
  }

  // 删除回执来自宿主内调用，绝不把清理操作作为客户端 API 暴露。
  function prune(ids, confirmed = false) {
    return serial(async () => {
      if (closing || !state.bots.some(b => b.source || b.link)) return
      const sources = new Set(state.bots.flatMap(b => [b.source?.id, b.link?.id]).filter(id => id && (!ids || ids.includes(id))))
      const gone = new Set()
      for (const id of sources) {
        try { if (confirmed || await model.gone(id)) gone.add(id) }
        catch { /* 没有可靠的删除证据，不动原身份。 */ }
      }
      if (!gone.size || closing) return
      const draft = draftState(state)
      dropSources(draft, gone)
      await save(draft)
      adopt(draft)
    })
  }

  async function run(input) {
    try {
      ensureOpen()
      check(input && typeof input === 'object' && !Array.isArray(input), '请求格式错误。')
      const data = structuredClone(input), { action, botId, sessionId } = data
      if (action === 'badge' || action === 'state') await prune()
      if (action === 'badge') return await serial(() => {
        ensureOpen()
        const { name, avatar } = state.bots[0]
        return { name, avatar, roster: state.bots.map(({ id, name, parentId, source, link }) => ({ id, name, ...(parentId && { parentId }),
          ...(source && { source: { id: source.id } }), ...(link && { link: { id: link.id } }) })) }
      })
      if (action === 'image') {
        // 只允许读取本身份问题中由 DSH 实际接纳过的图片，不直接接受外部 ref。
        function lookup() {
          for (const t of findBot(state, botId).turns) if (t.files) {
            for (const f of t.files) if (f.ref && f.ref.attachmentId === data.imageId) return f.ref
          }
        }
        const ref = await serial(lookup)
        ensureOpen()
        check(ref && validImage(ref), '图片已不可用。')
        const url = await model.image(structuredClone(ref))
        check(!closing && enabled() && await serial(lookup), '图片已不可用。')
        return { url }
      }
      if (action === 'progress' || action === 'uiResult') return await serial(() => {
        const work = jobs.get(botId)
        const current = work && work.requestId === data.requestId && !closing && enabled()
        if (action === 'uiResult') return { accepted: !!(current && work.channel?.finish(data)) }
        if (!current || !findBot(state, botId).active) return { busy: false }
        const ui = work.channel?.take(data.client)
        return { busy: true, preview: work.preview || '', ...work.progress(), ...(ui && { ui }) }
      })
      let source
      if (action === 'sessionAssistant' || (action === 'ask' && sessionId !== undefined)) {
        check(validSourceId(sessionId), '会话编号无效。')
        try { source = await model.source(sessionId, action === 'ask' ? '' : data.displayTitle, AbortSignal.timeout(8000)) }
        catch { throw new BotServiceError(errors.source) }
      }
      if (action === 'schedule') checkSchedule(data, now())
      if (action === 'state' && data.reload === true) cache = undefined
      // 旧客户端尚未携带版本时，也不能让清空前已到达、仍在等待目录的提问或回执落进新聊天。
      if ((action === 'ask' || (action === 'schedule' && data.fromChat !== undefined)) && data.historyId === undefined) {
        const current = findBot(state, botId)
        data.historyId = current.historyId ?? current.id
      }
      const local = ['unschedule', 'cancelProposal', 'stop', 'reset', 'clearHistory', 'deleteBot', 'unlink'].includes(action)
      const choices = local ? cache?.models ?? [] : await models()
      return await serial(async () => {
        ensureOpen()
        if (action === 'state') return snapshot(state, choices, jobs, model.handoffState)
        if (source && typeof model.gone === 'function') {
          try { check(!await model.gone(source.id), errors.source) }
          catch { throw new BotServiceError(errors.source) }
          ensureOpen()
        }
        const draft = draftState(state)
        const bot = () => findBot(draft, botId)
        let job
        switch (action) {
          case 'sessionAssistant': sessionAssistant(draft, source); break
          case 'unlink': {
            const b = bot()
            checkHistory(b, data.historyId)
            check(b.link, '当前未引用其他会话。')
            linkSession(b, undefined)
            break
          }
          case 'create': create(draft, data); break
          case 'settings': case 'reset': configure(draft, bot(), data, choices, now()); break
          case 'clearHistory': case 'deleteBot': manageConversation(draft, bot(), data); break
          case 'schedule': case 'ask': {
            const b = bot(), selection = choices.find(m => m.id === b.modelId)
            check(selection, errors.selection)
            // 聊天建定时由 schedule 先去重再核对历史，重复确认时应明确告知任务已存在。
            if (action === 'ask' && !b.active) checkHistory(b, data.historyId)
            if (action === 'schedule') schedule(draft, b, data, now())
            else {
              if (source) linkSession(b, source)
              if (b.source || b.link) check(data.modelId === b.modelId, '管家模型已变化，请刷新并核对后再发送。')
              job = ask(draft, b, data.prompt, now(), undefined, intake(data.attachments, selection))
              if (!job.input.source && validSourceId(data.targetSession)) job.input.targetSession = data.targetSession
              if (typeof data.client === 'string' && data.client) job.input.client = data.client
              const { reducedMotion, forcedColors } = data.display ?? {}
              if (typeof reducedMotion === 'boolean' && typeof forcedColors === 'boolean') job.input.display = { reducedMotion, forcedColors }
            }
            break
          }
          case 'cancelProposal': cancelProposal(bot(), data, now()); break
          case 'unschedule': unschedule(draft, data.taskId, now(), jobs); break
          case 'stop': {
            const b = bot()
            check(b.active && data.requestId && jobs.get(b.id)?.requestId === data.requestId, '本轮已结束，请刷新。')
            finish(draft, b, errors.stopped, undefined, now(), undefined, jobs.get(b.id)?.activity)
            break
          }
          default: throw new BotServiceError('不支持的管家操作。')
        }
        await save(draft)
        adopt(draft, job)
        return snapshot(state, choices, jobs, model.handoffState)
      })
    } catch (error) {
      if (error instanceof BotServiceError) throw error
      throw new BotServiceError('管家操作未完成，请稍后再试。')
    }
  }
  function close() {
    if (closing) return closing
    const active = new Map(jobs)
    closing = serial(async () => {
      const draft = draftState(state)
      if (recover(draft, now(), active)) await save(draft)
    })
    if (wake !== undefined) clear(wake)
    listing?.cancel()
    for (const work of jobs.values()) work.cancel()
    jobs.clear()
    deferred.clear()
    return closing
  }
  await prune()
  arm()
  return { run, close, prune, resume: () => serial(() => { if (!closing && enabled()) adopt(state) }) }
}
