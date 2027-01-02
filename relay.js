import { ownStats } from './modules/swarm/stats.js'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { answer, assistantText, continuation, handoffTitle, instructions, projectName, readDocument, receiptRule } from './document.js'

import { modelAllowsAuto } from './bot/policy.js'
export { modelAllowsAuto }

const active = new Set(['requesting', 'waiting', 'creating', 'sending'])
const retentionReasons = new Map([
  ['waiting', '旧会话仍被宿主占用或正在查看，释放后再核验'],
  ['busy', '旧会话仍有活动或暂时无法安全核验，稍后重试'],
  ['missing', '未取得交接时的可靠日志版本，保留旧会话'],
  ['changed', '交接后日志已变更或版本无法核实，保留旧会话'],
  ['protected', '旧会话已置顶或归档，不自动删除'],
  ['workspace', '工作区归属或项目路径无法唯一核实，保留旧会话'],
  ['cascade', '存在附属会话或无法排除级联删除风险，保留旧会话'],
  ['unlinked', '缺少唯一、完整的同链交接证明，保留旧会话'],
  ['absent', '前驱交接记录已不存在，不推测替代会话'],
  ['disabled', '关闭期间的交接不补删'],
  ['unqualified', '旧会话未达到自动清理所需的步数或轮数门槛，保留旧会话'],
  ['unverified', '未通过安全核验，保留旧会话'],
])
const project = info => {
  const root = resolve(info.root)
  return process.platform === 'win32' ? root.toLowerCase() : root
}
const sameProject = (a, b) => a.sessionId === b.sessionId && a.workspaceId === b.workspaceId &&
  a.workspaceRoot === b.workspaceRoot && !!a.externalRoot === !!b.externalRoot && !!a.standalone === !!b.standalone && project(a) === project(b)
export const HANDOFF_POLICY = 'draft-first-v2'
const legacyActivityPauses = new Set([
  '子代理或其后代仍在运行、驻留或清退，请先在原父会话核实停写、处理完报告后重试，勿重复委派',
  '子代理仍在运行或清退中，等待宿主结算',
])
const legacyRoundsPause = error => /^\d+ 个子代理或后代未达门槛（[a-zA-Z0-9_-]{1,160}：(?:可核实有效工作仅 \d+\/17 轮|无法核实至少 17 轮有效工作)），(?:一次性原代理无法续接|当前宿主不能保证原代理仅作实质只读审查)，已暂停交接(?:，未重派)?$/.test(error)
const historicalPause = '历史暂停：旧版活动或 17 轮规则曾拦截本次自动交接；挂载不会补发。只有确认未发出备单请求且后续新的用户工作回合实际达限时，才会重新监测；已投递记录请手动核对或重试。'
// 旧票据可能来自轮数触发；新票据只使用上下文或步数。
const autoReasons = new Set(['steps', 'turns', 'context'])
const legacyPaused = job => {
  if (!job || job.phase !== 'paused' || job.policy === HANDOFF_POLICY || !autoReasons.has(job.reason) ||
      job.targetId || job.file || job.digest || job.folder || job.sourceSeq != null || job.sourceRevision ||
      job.turnId || job.turnEndSeq != null || job.goalEndSeq != null || job.reviewed || job.reasked ||
      typeof job.sourceRequest !== 'string' || !Number.isSafeInteger(job.startedSeq)) return false
  const error = typeof job.error === 'string' ? job.error : ''
  return legacyActivityPauses.has(error) || legacyRoundsPause(error)
}
const stateError = job => legacyPaused(job) ? historicalPause : job?.error
const message = e => String(e?.message || e).slice(0, 500)
const missingReceipt = '旧会话未返回本次交接就绪标记，请检查回复'
// 旧版缺标记（含错号）、轮中断与纯超时等暂停都曾写 fresh:true，不能一概重读。
const wrongDocumentId = error => /^交接编号不匹配/.test(error)
const receiptRetry = job => job?.phase === 'paused' && !job.extend && !job.targetId && !job.digest &&
  (job.retryReceipt === true || (job.fresh === true && (wrongDocumentId(job.error) || !job.file &&
    (job.error === missingReceipt || /^会话本轮未正常结束（[^）]+）$/.test(job.error)))))

// seq 是下一事件的位置。备单可能在轮中插入，补发也可能来自另一轮、另一 RPC。
// 只认最近轮尾和它的最后一条 assistant；不跨越半轮、工具调用或失败轮去找旧标记。
export function latestReceipt(source, { id, sessionId, reason, startedSeq }) {
  if (!source || source.id !== sessionId || ['subagent', 'side'].includes(source.header?.origin) ||
      !Number.isSafeInteger(startedSeq) || startedSeq < 0 || !Number.isSafeInteger(source.seq) ||
      typeof source.eventAt !== 'function') return
  const from = Math.max(startedSeq, source.inheritedEventCount ?? 0)
  let turnId, endSeq
  for (let i = source.seq - 1; i >= from; i--) {
    const e = source.eventAt(i)
    if (e?.seq !== i) return
    if (e.type === 'turn/end') {
      if (endSeq != null || e.data?.reason?.kind !== 'completed' || !Number.isSafeInteger(e.data.turn)) return
      turnId = e.data.turn
      endSeq = i + 1
    } else if (e.type === 'assistant/message') {
      const { turn, message, interrupted } = e.data ?? {}
      if (endSeq == null || turn !== turnId || interrupted) return
      const text = assistantText(message)
      if (text) return { result: answer(text, id, reason), turnId, endSeq }
      return
    } else if (['turn/start', 'step/start', 'tool/call', 'tool/result', 'user/message', 'agent/inbox/spliced'].includes(e.type)) return
  }
}

// 其他会话的报告和目录变化不要求重新备单；同一批中有真实用户输入仍按新输入处理。
const memberReport = item => ['agent-message', 'subagent-settled', 'team-message', 'local-auto-handoff-child-alert', 'local-auto-handoff-child-review'].includes(item?.source?.kind)
function memberEvent(e) {
  if (e?.type === 'user/message') return memberReport(e.data)
  const items = e?.type === 'agent/inbox/spliced' && e.data?.inserted
  return Array.isArray(items) && items.some(memberReport) && items.every(m => memberReport(m) || m?.source?.kind === 'runtime-context')
}

// 仅核对完成后的事件类型，重命名等元数据变动不使已备好的交接单失效。
export function changedSinceCompletion(source, seq) {
  if (seq == null || source.seq === seq) return false
  if (!Number.isSafeInteger(seq) || seq < 0 || source.seq < seq) return true
  for (let i = seq; i < source.seq; i++) {
    const e = source.eventAt(i)
    if (memberEvent(e)) continue
    if (!e || ['turn/start', 'user/message', 'agent/inbox/spliced', 'assistant/message', 'tool/result'].includes(e.type) ||
        e.type.startsWith('tool-workflow/')) return true
  }
  return false
}

// 只看来源类型，不保存消息正文。已消费的原生通知可能位于独立回合内。
function lateUpdates(source, from) {
  let report = false, conflict = false, work = false
  const inspect = item => {
    const kind = item?.source?.kind
    if (memberReport(item)) return
    if (['job-settled', 'tool-jobs'].includes(kind)) report = true
    else if (kind !== 'runtime-context') conflict = true
  }
  if (from > source.seq) conflict = true
  for (let i = from; i < source.seq; i++) {
    const e = source.eventAt(i)
    if (e?.seq !== i) { conflict = true; break }
    if (e.type === 'user/message') inspect(e.data)
    else if (e.type === 'agent/inbox/spliced') {
      if (!Array.isArray(e.data?.inserted)) conflict = true
      else e.data.inserted.forEach(inspect)
    } else if (['turn/start', 'assistant/message', 'tool/result'].includes(e.type)) work = true
    else if (e.type === 'job/settled') report = true
    else if ((e.type === 'goal/change' && e.data?.operation !== 'pause') || e.type === 'job/registered' || e.type.startsWith('tool-workflow/')) conflict = true
  }
  return { report, conflict: conflict || work && !report }
}

export function limits(raw = {}) {
  const defaults = { handoffStepLimit: 65, tokenLimit: 240000, timeoutSeconds: 900 }
  if (raw.handoffStepLimit === undefined && raw.stepLimit !== undefined) raw = { ...raw, handoffStepLimit: raw.stepLimit }
  for (const key of Object.keys(defaults)) {
    const value = raw[key] ?? defaults[key]
    if (!Number.isSafeInteger(value) || value < 1 || (key === 'timeoutSeconds' && value > 86400)) {
      throw new Error(`交接配置 ${key} 无效`)
    }
    defaults[key] = value
  }
  return defaults
}

const count = n => Number.isFinite(n) && n >= 0 ? n : null
export function metrics({ sessionStats, contextPressure: p }) {
  return { steps: count(sessionStats?.steps), tokens: count(p?.projectedTokens ?? p?.pressureTokens) }
}

// The projection callback is already a live event, not a snapshot. Never read
// another projection here: on Desktop doing so can advance a sibling's cursor.
export function trigger(session, key, value, seq, config) {
  if (['subagent', 'side'].includes(session.header.origin) || !Number.isInteger(seq) || seq < (session.firstLiveSeq ?? 0)) return
  if (session.header.delegationDepth || !['sessionStats', 'contextPressure'].includes(key) || seq < (session.inheritedEventCount ?? 0)) return
  const event = session.eventAt(seq)
  if (!event || event.seq !== seq) return
  if (key === 'sessionStats') {
    if (event.type !== 'step/end') return
    // 同批事件可能已写到这一步之后，分支只算当前投影游标以前的自有步数。
    const stats = session.inheritedEventCount > 0 || session.header.isSeeded ? ownStats(session, value, seq + 1) : value
    if (Number.isSafeInteger(stats?.steps) && stats.steps >= config.handoffStepLimit) return 'steps'
    return
  }
  if (!['turn/end', 'session/header', 'session/fork'].includes(event.type)
      && metrics({ contextPressure: value }).tokens >= config.tokenLimit) return 'context'
}

// One record per source. Installing the record in memory is synchronous, and
// every external side effect is preceded by a durable write. Replacing the
// object invalidates all previous async continuations (including on cancel).
export class Relay {
  constructor(sessions, unit, config, log = console.error) {
    this.sessions = sessions
    this.unit = unit
    this.config = limits(config)
    this.log = log
    this.records = new Map()
    this.monitorPrefs = new Map()
    this.monitorPending = new Set()
    this.monitorFrom = new WeakMap()
    this.monitorTurns = new WeakMap()
    this.recoveryFrom = new WeakMap()
    this.foreground = new Map()
    this.viewed = new WeakMap()
    this.timers = new Map()
    this.settling = new Map()
    this.writes = Promise.resolve()
    this.closed = false
    this.deleting = new Set()
    this.cleanup = Promise.resolve()
    this.cleanupTimers = new Map()
    this.cleanupReasons = new WeakMap()
    this.cleanupEpoch = 0
    this.cleanupCommitting = false
    this.pendingDone = new WeakSet()
    this.unsavedSkips = new WeakSet()
  }

  mainBusy() {
    for (const job of this.records.values()) if (active.has(job.phase) || this.pendingDone.has(job)) return true
    return false
  }

  cleanupAllowed(epoch = this.cleanupEpoch) {
    return !this.closed && epoch === this.cleanupEpoch && (!this.sessions.cleanupEnabled || this.sessions.cleanupEnabled() === true)
  }

  async refreshCleanup() {
    // 关后即开也不能复用原先在途的核验。交接超时与清理定时分开，互不影响。
    this.cleanupEpoch++
    for (const timer of this.cleanupTimers.values()) clearTimeout(timer)
    this.cleanupTimers.clear()
    if (this.closed) return
    const enabled = this.cleanupAllowed(), writes = []
    for (const job of this.records.values()) {
      if (active.has(job.phase) && ((!enabled && !job.cleanupSkipped) || this.unsavedSkips.has(job))) {
        job.cleanupSkipped = true
        // 尚未准入的请求随首次写入保存；已有单沿原写队列落盘，不换号、不重置等待。
        if (job.info) {
          this.unsavedSkips.add(job)
          writes.push(this.save(job).then(() => this.unsavedSkips.delete(job)))
        }
      }
      if (enabled && job.phase === 'done' && job.previous) this.scheduleCleanup(job, 30000)
    }
    // 全部同步关闸后才等待。失败交给设置层回滚，回滚刷新时只补写未保存的保护。
    if (writes.length && (await Promise.allSettled(writes)).some(r => r.status === 'rejected')) {
      throw new Error('在途交接的自动清理保护未能保存')
    }
  }

  async restore(snapshot) {
    const { tables } = snapshot ?? await this.unit.loadAll()
    // 旧版没有 monitor 表。停止一次交接的 cancelled 票据不是会话关闭偏好。
    for (const [sid, pref] of Object.entries(tables.monitor ?? {})) {
      if (typeof pref?.enabled !== 'boolean' || (pref.resumeEnabled !== undefined && typeof pref.resumeEnabled !== 'boolean') ||
          typeof pref.revision !== 'string' || !pref.revision) {
        throw new Error('会话自动交接偏好异常，停止加载以避免错误触发')
      }
      this.monitorPrefs.set(sid, pref)
    }
    for (const [sid, job] of Object.entries(tables.jobs)) {
      if (job.sessionId !== sid || !job.id || !job.phase) throw new Error('交接记录异常，停止加载以避免重复接力')
      this.records.set(sid, job)
      // 旧版本可能只保存了关状态。恢复等待或转暂停前先保护原单，写失败则停止加载。
      if (active.has(job.phase) && !this.cleanupAllowed() && !job.cleanupSkipped) {
        job.cleanupSkipped = true
        await this.save(job)
      }
      if (job.phase === 'waiting' && job.deadline > Date.now()) this.arm(job)
      else if (active.has(job.phase)) {
        await this.pause(job, '等待超时或服务已重启，请核对进度再重试', job.phase === 'waiting')
      }
    }
    // 仅恢复有明确前驱的新版交接；1.0.0 的归档记录不授权任何删除。
    await this.refreshCleanup()
  }

  autoRevision(sid) { return this.monitorPrefs.get(sid)?.revision ?? 'default' }

  resumeEnabled(sid) { return !this.monitorPending.has(sid) && this.monitorPrefs.get(sid)?.resumeEnabled !== false }

  async setAuto(sid, enabled, revision, resume = false) {
    const name = resume ? '自动续接' : '自动交接'
    if (this.closed || this.deleting.has(sid) || this.records.get(sid)?.phase === 'done') throw new Error('本会话已不可更改')
    if (typeof enabled !== 'boolean' || this.monitorPending.has(sid) || revision !== this.autoRevision(sid)) {
      throw new Error(`本会话${name}设置已变化，请刷新后重试`)
    }
    const current = this.monitorPrefs.get(sid) ?? { enabled: true }
    const field = resume ? 'resumeEnabled' : 'enabled'
    if (enabled === (current[field] ?? true)) return
    // 关闭时立即拦截新事件，开启时等落盘再放行。与 jobs 共用一个 KV 写队列。
    const session = !resume && enabled && this.sessions.peek?.(sid)
    const pref = { ...current, [field]: enabled, revision: randomUUID() }
    this.monitorPending.add(sid)
    const write = this.writes.then(async () => {
      await this.unit.putRecord('monitor', sid, pref)
      this.monitorPrefs.set(sid, pref)
      // seq 是下一个事件的编号；连同保存期间发生、尚未送达投影的事件一起跳过。
      if (session && Number.isSafeInteger(session.seq)) this.monitorFrom.set(session, session.seq)
    })
    this.writes = write.catch(e => this.log(`会话${name}设置保存失败`, e))
    try { await write }
    catch { throw new Error(`本会话${name}设置保存失败，请刷新后重试`) }
    finally { this.monitorPending.delete(sid) }
  }

  state(sessionId) {
    const j = this.records.get(sessionId)
    const automationMode = this.sessions.automation?.().mode ?? 'handoff'
    return { sessionId, phase: j?.phase ?? 'idle', id: j?.id, reason: j?.reason,
      ...(automationMode === 'resume' && { resumeEnabled: this.monitorPrefs.get(sessionId)?.resumeEnabled !== false }),
      automationMode, autoEnabled: automationMode === 'handoff' && (this.monitorPrefs.get(sessionId)?.enabled ?? true), autoRevision: this.autoRevision(sessionId),
      handoffPolicy: HANDOFF_POLICY,
      ...(receiptRetry(j) && { retryReceipt: true }),
      ...(j?.correcting && { correcting: true }),
      ...(j?.phase === 'completed' && { directContinue: true }),
      ...(this.settling.has(j) && { waitingFor: this.settling.get(j).reason }),
      owner: j?.owner, error: stateError(j), targetId: j?.targetId,
      handoffStepLimit: this.config.handoffStepLimit, tokenLimit: this.config.tokenLimit }
  }

  focus(sid, owner, visible) {
    if (visible) this.foreground.set(sid, { owner, time: Date.now() })
    else if (this.foreground.get(sid)?.owner === owner) this.foreground.delete(sid)
  }

  viewing(sessionId, now = Date.now()) {
    const job = this.records.get(sessionId)
    if (job?.phase === 'done') this.viewed.set(job, now)
  }

  isViewed(job) { return Date.now() - this.viewed.get(job) < 90000 }

  current(j) { return !this.closed && this.records.get(j.sessionId) === j }

  // Chain even across projects: DSH's JSON KV unit leaves ordering to its owner.
  save(job) {
    const row = JSON.parse(JSON.stringify(job))
    const write = this.writes.then(() => this.unit.putRecord('jobs', row.sessionId, row))
    this.writes = write.catch(e => this.log('交接状态保存失败', e))
    return write
  }

  async change(job, patch) {
    if (!this.current(job)) return false
    Object.assign(job, patch)
    await this.save(job)
    return this.current(job)
  }

  async finish(job, patch) {
    if (!this.current(job)) return
    clearTimeout(this.timers.get(job.sessionId))
    this.timers.delete(job.sessionId)
    this.settling.get(job)?.wake()
    this.settling.delete(job)
    const next = { ...job, ...patch }
    if (job.correcting) {
      delete next.correcting
      if (next.phase === 'paused') next.retryReceipt = true
    }
    if (next.phase === 'done') this.pendingDone.add(next)
    this.records.set(job.sessionId, next)
    try { await this.save(next) } catch (e) {
      // Never report success or advance after a failed persistence barrier.
      if (this.current(next)) Object.assign(next, { phase: 'paused', error: `无法保存交接状态：${message(e)}`, previous: undefined })
    } finally { this.pendingDone.delete(next) }
  }

  pause(job, error, fresh = false) {
    return this.finish(job, { phase: 'paused', error: message(error), fresh })
  }

  arm(job) {
    clearTimeout(this.timers.get(job.sessionId))
    const timer = setTimeout(() => {
      void this.pause(job, this.timeoutMessage(job), job.phase === 'waiting')
    }, Math.max(1, job.deadline - Date.now()))
    timer.unref?.()
    this.timers.set(job.sessionId, timer)
  }

  cancel(sessionId, endSeq) {
    const job = this.records.get(sessionId)
    if (!job || (!active.has(job.phase) && job.phase !== 'paused')) return
    const stoppedSeq = endSeq ?? this.sessions.peek?.(sessionId)?.seq ?? job.startedSeq
    return this.finish(job, { phase: 'cancelled', error: undefined, stoppedSeq })
  }

  requestDelivered(session, sourceRequest) {
    if (!session || typeof session.eventAt !== 'function' || !Number.isSafeInteger(session.seq) ||
        typeof sourceRequest !== 'string' || !sourceRequest) return undefined
    try {
      for (let i = 0; i < session.seq; i++) {
        const event = session.eventAt(i)
        if (!event || event.seq !== i) return undefined
        if (event.type === 'user/message') {
          const source = event.data?.source
          if (source?.kind === 'user' && source.rpcId === sourceRequest) return true
        } else if (event.type === 'agent/inbox/spliced') {
          if (!Array.isArray(event.data?.inserted)) return undefined
          if (event.data.inserted.some(item => item?.source?.kind === 'user' && item.source.rpcId === sourceRequest)) return true
        }
      }
      return false
    } catch { return undefined }
  }

  // 旧版空闲关闭记录没有序号，只按挂载后的实时事件监测。新版停止不在本轮
  // 重新触发；宿主可能到下一轮才领取此前的 steer，单独的旧请求也不是新工作。
  mayMonitor(session, seq) {
    if (this.sessions.automation && this.sessions.automation().mode !== 'handoff') return false
    if (this.deleting.has(session.id) || this.monitorPending.has(session.id) || this.monitorPrefs.get(session.id)?.enabled === false ||
        seq < (this.monitorFrom.get(session) ?? 0)) return false
    const job = this.records.get(session.id)
    if (!job) return true
    const legacy = legacyPaused(job)
    if ((!legacy && !['cancelled', 'completed'].includes(job.phase)) || !Number.isSafeInteger(seq) || seq < (session.firstLiveSeq ?? 0)) return false
    // sourceRequest 是旧版建单前分配的编号，不是已发送证明；只有完整日志明确没有
    // 对应 user 或 spliced 事件时才允许历史暂停进入新回合判断。
    if (legacy && this.requestDelivered(session, job.sourceRequest) !== false) return false
    const boundary = legacy ? job.startedSeq : (job.stoppedSeq ?? job.completedSeq)
    if (boundary == null) return true
    if (!Number.isSafeInteger(boundary) || boundary < 0 || seq < boundary) return false
    // Session 只追加，但投影可能看见整批事件。只从本次 seq 倒扫，遇到轮界就不再合并旧摘要。
    const { sourceRequest } = job
    const prev = this.monitorTurns.get(session)
    const same = prev?.job === job && prev.boundary === boundary && prev.sourceRequest === sourceRequest && prev.legacy === legacy
    let hasStart = false, oldRequest = false, newInput = false, worked = false
    const inspectInput = item => {
      const source = item?.source
      if (source?.kind !== 'user') return
      if (sourceRequest && source.rpcId === sourceRequest) oldRequest = true
      else newInput = true
    }
    for (let i = seq; i >= boundary; i--) {
      if (same && i === prev.seq) {
        hasStart = prev.hasStart
        oldRequest ||= prev.oldRequest
        newInput ||= prev.newInput
        worked ||= prev.worked
        break
      }
      const event = session.eventAt(i)
      if (!event || event.seq !== i) return false
      if (event.type === 'turn/end') break
      if (event.type === 'turn/start') {
        hasStart = !legacy || i > boundary
        break
      }
      if (['step/end', 'assistant/message', 'tool/result'].includes(event.type)) worked = true
      if (event.type === 'user/message') inspectInput(event.data)
      else if (event.type === 'agent/inbox/spliced') {
        if (!Array.isArray(event.data?.inserted)) return false
        event.data.inserted.forEach(inspectInput)
      }
    }
    // 同轮取消后没有 turn/start 也要缓存；迟到的投影按原逻辑倒扫，不回退游标。
    if (!same || seq > prev.seq) {
      this.monitorTurns.set(session, { job, boundary, sourceRequest, seq, legacy, hasStart, oldRequest, newInput, worked })
    }
    return legacy ? hasStart && newInput && worked : hasStart && (newInput || (worked && !oldRequest))
  }

  // A project stays reserved until completion, cancellation or pause. Never
  // enqueue a second writer behind it: its task may no longer be current then.
  reserve(job, info) {
    for (const other of this.records.values()) {
      if (job !== other && active.has(other.phase) && other.info && project(other.info) === project(info)) {
        throw new Error('同一目录的另一会话正在交接，请稍后重试')
      }
    }
    job.info = info
  }

  async eligible(model) {
    // 不能把服务商名或两个不同字段的部分命中拼成一次命中。
    return modelAllowsAuto(model?.model) || !!(await this.sessions.matchesDisplayName?.(model, modelAllowsAuto))
  }

  async mainJobs(job, source) {
    const current = () => this.current(job) && !this.deleting.has(job.sessionId)
    if (!source || source.id !== job.sessionId || ['subagent', 'side'].includes(source.header.origin)) throw new Error('原主会话已变化，无法核验后台作业')
    if (typeof this.sessions.checkMainJobs !== 'function') throw new Error('缺少主会话后台作业核验服务，已暂停交接')
    let delay = 350
    try {
      while (current()) {
        if (Date.now() >= job.deadline) throw new Error(this.timeoutMessage(job))
        try {
          const verify = await this.sessions.checkMainJobs(source, current)
          if (typeof verify !== 'function') throw new Error('无法复核主会话后台作业，已暂停交接')
          const assert = () => {
            if (!current()) throw new Error('本次交接已停止')
            verify()
          }
          assert()
          return assert
        } catch (error) {
          if (!current() || error?.code !== 'HANDOFF_WAIT') throw error
          // 等待不续期、不轮询模型、不追加会话步骤。总超时和停止都由 finish 唤醒。
          await new Promise(resolve => {
            const timer = setTimeout(resolve, Math.min(delay, Math.max(1, job.deadline - Date.now())))
            this.settling.set(job, { reason: message(error), wake() { clearTimeout(timer); resolve() } })
          })
          delay = Math.min(4000, delay * 2)
        }
      }
      throw new Error('本次交接已停止')
    } finally { this.settling.delete(job) }
  }

  timeoutMessage(job) {
    const reason = this.settling.get(job)?.reason
    return reason ? `交接等待超时：${reason}。请核对原会话后重试` : '交接等待超时，请检查旧会话后重试'
  }

  async requestDocument(job, source) {
    // 只请求当前主会话备单，不介入其他会话的工作。
    const beforeSend = () => {
      if (!this.current(job) || this.deleting.has(job.sessionId)) throw new Error('本次交接已停止')
      const prior = this.recoveryFrom.get(job)
      if (prior && this.requestDelivered(source, prior.sourceRequest) !== false) {
        throw new Error('历史交接请求已有投递，停止自动恢复，请手动核对')
      }
      if (source?.id !== job.sessionId || ['subagent', 'side'].includes(source.header.origin) ||
          (this.sessions.peek && this.sessions.peek(job.sessionId) !== source)) throw new Error('原主会话已变化，不能请求备单')
      if (job.reason !== 'manual' && this.sessions.selection) {
        const route = this.sessions.selection(source).model
        if (route?.provider !== job.info.model?.provider || route?.model !== job.info.model?.model) {
          throw new Error('原会话模型已变更，请核对后重试')
        }
      }
    }
    const review = job.reviewed ? '上次备单后收到本会话后台作业收尾报告，请核对结果后按下述新编号及路径补单；报告不是新授权。' : ''
    beforeSend()
    await this.sessions.prompt(job.sessionId, review + instructions(job), 'steer', job.sourceRequest, job.info, () => {
      beforeSend()
      if (job.reviewed && lateUpdates(source, job.reviewFrom).conflict) throw new Error('原会话已有新输入，已停止补单')
    })
    await this.change(job, { phase: 'waiting' })
  }

  // 管家代办与点击重试共用同一票据；只有明确交办时才可向原模型请求补发。
  assistReceipt(session, owner) {
    return this.start(session, 'manual', owner, true, false, undefined, true)
  }

  async start(session, reason, owner, retry = false, extend = false, eventSeq, assist = false) {
    if (!['manual', 'context', 'steps'].includes(reason) || session.header.delegationDepth) return
    if (this.closed || this.deleting.has(session.id) || ['subagent', 'side'].includes(session.header.origin)) return
    const sessionId = session.id
    const last = this.records.get(sessionId)
    if (extend && (reason !== 'manual' || last?.phase !== 'completed')) return
    if (retry) {
      extend = last?.extend === true
      if (last?.phase !== 'paused') return
      reason = assist ? 'manual' : last.reason
    } else if (reason !== 'manual' ? !this.mayMonitor(session, eventSeq) : last && !extend && last.phase !== 'cancelled') return
    const now = Date.now()
    const front = this.foreground.get(sessionId)
    const recovery = !retry && reason !== 'manual' && legacyPaused(last)
      ? { sourceRequest: last.sourceRequest } : undefined
    // 继续任务没有旧会话请求。即使重启后重试，也不能退回请求交接单的流程。
    const reread = retry && receiptRetry(last)
    const resume = retry && (!last.fresh || extend || reread)
    const job = resume ? { ...last } : {
      sessionId, id: randomUUID(), started: now, startedSeq: session.seq, reason, retention: 'keep-previous-v1',
      policy: HANDOFF_POLICY, createRequest: randomUUID(), targetRequest: randomUUID(),
    }
    // 落盘后即使在核验中重启，仍只重读回执，不会走首次投递。未核验的旧路径不复用。
    if (reread) Object.assign(job, { reason, retryReceipt: true, file: undefined, turnId: undefined, turnEndSeq: undefined, goalEndSeq: undefined })
    if (!this.cleanupAllowed() || ((retry || extend) && last.cleanupSkipped)) job.cleanupSkipped = true
    if (!resume && extend) {
      job.extend = true
      job.info = last.info
      job.isolated = last.isolated
      if (last.file && !changedSinceCompletion(session, last.completedSeq)) {
        // 只接续完成时登记的这份单。原编号和时间用于重新核验，不能按点击时间计。
        const { id, started, file, digest, folder, completedSeq } = last
        Object.assign(job, { id, started, file, digest, folder, completedSeq })
      } else job.completedSeq = session.seq
    } else if (!resume) job.sourceRequest = randomUUID()
    Object.assign(job, {
      phase: extend || job.file ? (job.targetId ? 'sending' : 'creating') : 'requesting',
      owner: owner || (front && now - front.time < 20000 ? front.owner : undefined),
      error: undefined, fresh: false, deadline: now + this.config.timeoutSeconds * 1000,
    })
    this.records.set(sessionId, job)
    if (recovery) this.recoveryFrom.set(job, recovery)
    this.arm(job)
    try {
      const info = await this.sessions.describe(session)
      if (!this.current(job)) return
      if (reason !== 'manual' && (!await this.eligible(info.model) || (!retry && this.sessions.automation && this.sessions.automation().mode !== 'handoff'))) {
        if (!this.current(job)) return
        if (retry) return await this.pause(job, '请先切回 6.3 Astra 或 gemini-4-neon-high 再重试')
        clearTimeout(this.timers.get(sessionId))
        this.timers.delete(sessionId)
        if (last) this.records.set(sessionId, last)
        else this.records.delete(sessionId)
        return
      }
      if (!this.current(job)) return
      if (extend && (!job.info || job.info.sessionId !== sessionId || !job.info.workspaceRoot)) {
        throw new Error('完成记录缺少原项目位置，无法直接打开新会话')
      }
      if (job.info && !sameProject(job.info, info)) {
        throw new Error('原会话的项目或工作区已改变，不能继续交接')
      }
      if (extend && !job.file && info.root === info.workspaceRoot && job.isolated !== true) {
        throw new Error('只有工作区根目录，无法确认原项目。请停止本次交接，重新手动交接，可用本次编号的专用位置备单。')
      }
      this.reserve(job, info)
      // 首次请求前冻结引用。重试或备单直开只认原目标，无单询问不接管后来的目标。
      if (!resume) job.goalRef = extend ? (job.file ? last.goalRef : null)
        : retry ? last.goalRef : this.sessions.goalRef?.(session)
      if (!await this.change(job, {})) return
      if (reread) {
        if (this.sessions.peek && this.sessions.peek(sessionId) !== session) throw new Error('原主会话已变化，请刷新后重试')
        // 代办可以接续原自动备单；核对时按原始请求的回执协议，不把新的手动请求当作自动完成。
        const receipt = latestReceipt(session, last)
        let correct = !receipt?.result
        if (assist && receipt?.result?.file) {
          // 回执已改对而单首行仍是混合编号时，代办仍需原模型纠正。其他核验错误沿用原流程。
          try { await readDocument({ ...job, file: receipt.result.file }) }
          catch (e) { correct = wrongDocumentId(e.message) }
          if (!this.current(job)) return
        }
        if (!correct) return await this.acceptReceipt(job, receipt.result, receipt.turnId, receipt.endSeq)
        if (!assist) return await this.pause(job, missingReceipt, true)
        // 只换本次补发消息的 RPC，保留原交接编号、时间和目标创建请求。
        const prompt = `主人要求继续手动交接。请核对本次交接单，首行应为 <!-- AUTO_HANDOFF:${job.id} -->。如本次误用了旧编号只纠正编号，保留正文；若尚未保存则按本次原交接要求补齐。不要继续业务工作或派工。原样复制本次完整编号，路径替换为实际写入的相对路径。${receiptRule}\n[AUTO_HANDOFF_READY] ${job.id} HANDOFF.md`
        if (!await this.change(job, { sourceRequest: randomUUID(), retryReceipt: undefined, correcting: true })) return
        const sent = await this.sessions.prompt(sessionId, prompt, 'steer', job.sourceRequest, job.info, () => {
          if (!this.current(job) || this.deleting.has(sessionId)) throw new Error('本次交接已停止')
        })
        if (sent?.accepted !== true) throw new Error('宿主未确认接收单行回执补正请求')
        return await this.change(job, { phase: 'waiting' })
      }
      if (extend || job.file) return await this.forward(job)
      await this.requestDocument(job, session)
    } catch (e) { await this.pause(job, e) }
  }

  async end({ sessionId, text, aborted, error, turnId, requestIds, endSeq }) {
    const prev = this.records.get(sessionId)
    if (!prev || prev.retryReceipt || !['requesting', 'waiting'].includes(prev.phase)) return
    if (prev.correcting && requestIds && !requestIds.includes(prev.sourceRequest)) return
    if (error) {
      if (prev.phase === 'waiting' || requestIds?.includes(prev.sourceRequest)) {
        return this.finish(prev, { phase: 'paused', error: message(error), retryReceipt: true, fresh: true })
      }
      return this.pause(prev, error, true)
    }
    if (aborted) return this.cancel(sessionId, endSeq)
    if (!prev.info) return
    const legacy = prev.reason === 'manual' && text === `[AUTO_TASK_COMPLETED] ${prev.id}`
    const result = legacy ? { complete: true } : answer(text, prev.id, prev.reason)
    // A steer arriving just past the last step can be consumed next turn.
    if (requestIds && !requestIds.includes(prev.sourceRequest)) return
    if (!result) {
      if (requestIds) await this.finish(prev, { phase: 'paused', error: missingReceipt, retryReceipt: true, fresh: true })
      return
    }
    return this.acceptReceipt(prev, result, turnId, endSeq)
  }

  async acceptReceipt(prev, result, turnId, endSeq) {
    const { sessionId } = prev
    if (result.complete && (prev.reason !== 'manual' || prev.extend)) {
      const completed = { phase: 'completed', retryReceipt: undefined, turnId, completedSeq: endSeq ?? this.sessions.peek?.(sessionId)?.seq }
      if (!result.file) return this.finish(prev, completed)
      try {
        const source = await this.sessions.get(sessionId)
        const completedSeq = endSeq ?? source?.seq
        const info = await this.sessions.describe(source)
        if (!sameProject(prev.info, info)) throw new Error('备单时原项目或工作区已改变')
        if (!this.current(prev)) return
        const { hash, folder, isolated } = await readDocument({ ...prev, file: result.file })
        return this.finish(prev, { ...completed, file: result.file, digest: hash, folder, isolated, completedSeq })
      } catch (e) { return this.pause(prev, e, true) }
    }
    if (result.complete && !result.file) {
      if (prev.correcting) return this.pause(prev, missingReceipt, true)
      if (prev.reasked) return this.pause(prev, '仍未收到交接单，请重试立即交接', true)
      // 同一交接号只补请一次。替换旧记录和请求号，迟到的旧回执不重复发起。
      const next = { ...prev, phase: 'requesting', sourceRequest: randomUUID(), reasked: true }
      this.records.set(sessionId, next)
      this.arm(next)
      try {
        const source = await this.sessions.get(sessionId)
        const info = await this.sessions.describe(source)
        if (!sameProject(prev.info, info)) throw new Error('原项目已变化，停止补请交接单')
        if (!await this.change(next, {})) return
        await this.requestDocument(next, source)
      } catch (e) { await this.pause(next, e) }
      return
    }
    const job = { ...prev, phase: 'creating', turnId, file: result.file, turnEndSeq: endSeq }
    if (job.correcting) {
      delete job.correcting
      job.retryReceipt = true
    }
    if (job.goalRef) job.goalEndSeq = endSeq
    this.records.set(sessionId, job)
    this.arm(job)
    // 不能在这里先 await：宿主可能在 I/O 期间已从 idle 进入下一轮 Goal。
    try {
      this.sessions.disarmGoal?.(sessionId, job.goalRef)
    } catch (e) { return this.pause(job, e) }
    try { await this.forward(job) } catch (e) { await this.pause(job, e, !job.digest) }
  }

  async forward(job) {
    const owner = this.sessions.ownership
    // 到实际换窗才读取移植开关，备单本身不冻结分工。
    job.moveChildren = !!owner && (job.transferred || this.sessions.childEnabled?.() === true)
    if (!job.moveChildren) delete job.migration
    const release = job.moveChildren && owner.begin(this.sessions.peek(job.sessionId))
    try { return await this.forwardReady(job) }
    finally { if (release) release() }
  }

  async forwardReady(job) {
    const { sessionId } = job
    const source = await this.sessions.get(sessionId)
    const sourceSeq = job.sourceSeq ?? job.turnEndSeq ?? job.goalEndSeq ?? job.completedSeq ?? source?.seq
    const live = await this.sessions.describe(source)
    if (!sameProject(job.info, live)) throw new Error('交接时源目录或工作区已变更')
    if (job.reason !== 'manual' && !await this.eligible(live.model)) throw new Error('当前模型不支持自动交接')
    const askOnly = job.extend === true && !job.file
    if (job.extend && job.file && (!job.digest || !job.folder || !Number.isFinite(job.started))) {
      throw new Error('缺少完成时的交接单校验记录，不能使用这份文件')
    }
    if (changedSinceCompletion(source, job.completedSeq)) throw new Error('原会话已有新输入，请核对进度')
    const document = askOnly ? null : await readDocument(job)
    const info = { ...job.info, sourceRoot: job.info.root, root: document?.folder ?? live.root }
    // 专用存单位置不能证明两次交接针对同一业务项目，禁止据此追删历史。
    if (document?.isolated || info.standalone || info.externalRoot) job.cleanupSkipped = true
    let sourceRevision = job.sourceRevision
    const first = document && job.retention === 'keep-previous-v1' && job.sourceSeq == null && this.sessions.revision
    if (first && !job.cleanupSkipped && this.cleanupAllowed()) {
      try { sourceRevision = await this.sessions.revision(source, sourceSeq) }
      catch { this.log('未取得旧会话日志版本，本次不允许自动删除该会话') }
    }
    if (!await this.change(job, { retryReceipt: undefined, digest: document?.hash, folder: info.root, isolated: document?.isolated ?? job.isolated, sourceSeq, sourceRevision })) return
    let verifyJobs = await this.mainJobs(job, source)
    // 只处理主会话自己的作业报告，其他会话的消息不触发补单。
    const boundary = job.turnEndSeq ?? job.goalEndSeq ?? job.completedSeq ?? sourceSeq
    const updates = lateUpdates(source, boundary)
    if (updates.report) {
      if (updates.conflict || job.extend || job.targetId || job.reviewed || !document) {
        throw new Error('原会话有新输入或报告，请先核对进度再交接')
      }
      await readDocument(job)
      const latest = await this.sessions.describe(source)
      if (!this.current(job)) return
      if (!sameProject(job.info, latest) || lateUpdates(source, boundary).conflict) throw new Error('原会话已有新输入或项目变化，请核对进度')
      const next = { ...job, id: randomUUID(), phase: 'requesting', sourceRequest: randomUUID(), reviewed: true,
        file: undefined, digest: undefined, sourceSeq: undefined, sourceRevision: undefined,
        turnEndSeq: undefined, goalEndSeq: undefined, turnId: undefined, reviewFrom: boundary }
      this.records.set(sessionId, next)
      this.arm(next)
      try {
        if (await this.change(next, {})) await this.requestDocument(next, source)
      } catch (error) { await this.pause(next, error) }
      return
    }
    if (updates.conflict && !job.extend) throw new Error('原会话已有新输入或报告，请核对进度')
    const checkSource = () => {
      verifyJobs()
      if (job.reason !== 'manual' && this.sessions.selection) {
        const route = this.sessions.selection(source).model
        if (route?.provider !== live.model?.provider || route?.model !== live.model?.model) {
          throw new Error('原会话模型已变更，请核对后重试')
        }
      }
      if (changedSinceCompletion(source, job.turnEndSeq ?? job.goalEndSeq ?? job.completedSeq)) throw new Error('原会话已有新输入或报告，请核对进度')
    }
    checkSource()
    const pause = await this.sessions.pauseGoal?.(source, job.goalRef)
    if (!this.current(job)) return
    if (first && sourceRevision && source.seq !== sourceSeq) {
      // 不按最新版本补签。只认可本次 CAS 暂停紧接在原回执后，且期间无其他活动。
      const seq = sourceSeq + 1
      let stamp
      if (pause && job.goalRef && pause.before === sourceSeq && pause.id === job.goalRef.id &&
          pause.revision === job.goalRef.revision && source.seq === seq && !job.cleanupSkipped && this.cleanupAllowed()) {
        try { stamp = await this.sessions.revision(source, seq, pause) }
        catch { this.log('未核实旧目标暂停后的日志版本，保留该会话') }
      }
      if (!await this.change(job, { sourceSeq: stamp ? seq : sourceSeq, sourceRevision: stamp })) return
    }
    // pauseGoal 可追加 goal/change，创建和最终提交必须使用暂停后的全新证明。
    verifyJobs = await this.mainJobs(job, source)
    checkSource()
    if (!job.targetId) {
      const targetId = await this.sessions.create(info, job.createRequest)
      if (!targetId || targetId === sessionId) throw new Error('新会话标识无效')
      if (!await this.change(job, { phase: 'sending', targetId })) return
    }
    const candidate = this.parentOf(sessionId)
    const predecessor = candidate && this.sameChain(candidate, job) ? candidate : null
    const number = job.targetNumber ?? (predecessor ? (predecessor.targetNumber ?? 2) + 1 : 2)
    const label = job.projectLabel ?? predecessor?.projectLabel ?? projectName(document?.text ?? '', info.root)
    info.newTitle = handoffTitle(label, number)
    if (!await this.change(job, { targetNumber: number, projectLabel: label })) return
    await this.sessions.verify(job.targetId, info)
    if (!this.current(job)) return
    // 创建与校验期间可能新有活动。先验证原证明没有失效，再重查不能仅凭本地事件核实的后台作业。
    checkSource()
    verifyJobs = await this.mainJobs(job, source)
    checkSource()
    // 已登记的单发生变化必须暂停，不能降级为无单或改为请求旧会话重写。
    if (document && (await readDocument(job)).folder !== info.root) throw new Error('交接项目目录已改变')
    const currentSource = await this.sessions.get(sessionId)
    if (!sameProject(job.info, await this.sessions.describe(currentSource))) throw new Error('发送前原项目或工作区已变更')
    if (job.extend && changedSinceCompletion(currentSource, job.completedSeq)) throw new Error('原会话已有新输入，请核对进度')
    if (!this.current(job)) return
    checkSource()
    if (job.moveChildren && !job.transferred) {
      const migration = await this.sessions.ownership.prepare(source, this.sessions.peek(job.targetId), job)
      checkSource()
      if (!await this.change(job, { migration })) return
    }
    const text = continuation(document ? job.id : undefined, job.extend, job.reason, document?.isolated) +
      (job.moveChildren ? this.sessions.ownership.notice?.(job.migration) ?? '' : '')
    const receipt = await this.sessions.prompt(job.targetId, text, 'queue', job.targetRequest, info, () => {
      checkSource()
      this.sessions.checkGoalStopped?.(source, job.goalRef)
    }, target => {
      if (job.moveChildren && !job.transferred) this.sessions.ownership.commit(source, target, job)
    })
    if (receipt?.accepted !== true) throw new Error('宿主未确认接收交接消息')
    if (!this.current(job)) return
    const parent = this.parentOf(sessionId)
    const skipped = job.cleanupSkipped || !this.cleanupAllowed()
    const previous = !skipped && parent && !parent.cleanupSkipped && !parent.cleanupKeep && !this.pendingDone.has(parent) && this.sameChain(parent, job)
      ? { sessionId: parent.sessionId, id: parent.id } : undefined
    await this.finish(job, { phase: 'done', previous,
      ...(skipped && { cleanupSkipped: true, sourceRevision: undefined }),
      ...(!previous && parent !== undefined && !skipped && { cleanupRetained: parent?.cleanupSkipped ? 'disabled' : 'unlinked' }) })
    const done = this.records.get(sessionId)
    if (done?.phase === 'done' && done.id === job.id && previous) await this.enqueueCleanup(done)
  }

  // 无前序返回 undefined，多个前序返回 null；两者都不能建立清理链。
  parentOf(id) {
    let parent
    for (const job of this.records.values()) if (job.phase === 'done' && job.targetId === id) {
      if (parent) return null
      parent = job
    }
    return parent
  }

  sameChain(old, next) {
    return !old.isolated && !next.isolated && !old.info?.externalRoot && !next.info?.externalRoot &&
      old.retention === 'keep-previous-v1' && next.retention === old.retention && old.id !== next.id &&
      old.targetId === next.sessionId && new Set([old.sessionId, next.sessionId, next.targetId]).size === 3 &&
      !!next.targetId && !!old.folder && old.folder === next.folder && old.folder === next.info?.root &&
      !!old.info?.workspaceId && old.info.workspaceId === next.info.workspaceId &&
      old.info.workspaceRoot === next.info.workspaceRoot && old.info.sessionId === old.sessionId &&
      next.info.sessionId === next.sessionId && !!old.digest && !!next.digest
  }

  linked(old, next) {
    return this.current(old) && this.current(next) && old.phase === 'done' && next.phase === 'done' &&
      !this.pendingDone.has(old) && !this.pendingDone.has(next) && !old.cleanupSkipped && !next.cleanupSkipped &&
      !old.cleanupKeep && !next.cleanupRetained &&
      next.previous?.sessionId === old.sessionId && next.previous.id === old.id && this.sameChain(old, next) &&
      this.parentOf(next.sessionId) === old
  }

  cleanupStatus() {
    if (!this.cleanupAllowed()) return { message: '自动删除旧会话已关闭，不补删关闭期间的交接。' }
    if (this.cleanupCommitting) return { message: '正在提交一笔宿主删除，请稍后再试。' }
    const reasons = new Set()
    let pending = 0
    for (const j of this.records.values()) {
      if (j.phase !== 'done') continue
      let code = j.cleanupKeep ?? j.cleanupRetained
      if (!code && j.cleanupSkipped) code = 'disabled'
      if (!code && j.previous) {
        pending++
        code = j.cleanupDeferred || (j.cleanupError ? 'busy' : undefined)
      }
      if (!code) {
        const next = this.records.get(j.targetId)
        if (next?.phase === 'done' && !next.previous && !next.cleanupSkipped && !next.cleanupRetained) code = 'unlinked'
      }
      if (code) reasons.add(retentionReasons.get(code) ?? retentionReasons.get('unverified'))
    }
    const detail = [...reasons].join('；')
    const info = pending ? `有 ${pending} 项待复核，约每分钟重检。` : ''
    return { message: info + (detail ? `${detail}。` : info ? '' : '保留当前和上一会话，仅清理已核实的同链更早会话。') }
  }

  scheduleCleanup(job, delay) {
    if (!this.cleanupAllowed() || !this.current(job) || this.pendingDone.has(job) || !job.previous ||
        job.cleanupRetained || job.cleanupSkipped || this.cleanupTimers.has(job.sessionId) || !this.sessions.retire) return
    const epoch = this.cleanupEpoch
    const timer = setTimeout(() => {
      if (this.cleanupTimers.get(job.sessionId) !== timer) return
      this.cleanupTimers.delete(job.sessionId)
      if (this.cleanupAllowed(epoch)) void this.enqueueCleanup(job)
    }, delay)
    timer.unref?.()
    this.cleanupTimers.set(job.sessionId, timer)
  }

  enqueueCleanup(job) {
    // 清理与交接发送分离：失败绝不能导致重发或另开会话。
    if (!this.cleanupAllowed() || !this.current(job) || this.pendingDone.has(job)) return this.cleanup
    const epoch = this.cleanupEpoch
    this.cleanup = this.cleanup.then(() => this.cleanupBefore(job, epoch)).catch(() => this.log('旧会话已保留，清理状态未能保存'))
    return this.cleanup
  }

  async cleanupBefore(job, epoch = this.cleanupEpoch) {
    const allowed = () => this.cleanupAllowed(epoch) && this.current(job)
    if (!this.sessions.retire || !allowed() || this.pendingDone.has(job)) return
    const chain = []
    const seen = new Set([job.targetId, job.sessionId])
    for (let next = job; next.previous;) {
      if (next.cleanupRetained === 'unlinked') return
      if (next.cleanupRetained) break
      const old = this.records.get(next.previous.sessionId)
      if (!old) {
        // 前驱已不在交接表中，不重建，不猜测替代项。
        await this.change(next, { cleanupRetained: 'absent', cleanupDeferred: undefined, cleanupError: undefined })
        break
      }
      if (seen.has(old.sessionId) || !this.linked(old, next)) {
        // 歧义或环链不再沿任一可疑边继续。
        await this.change(next, { cleanupRetained: 'unlinked', cleanupDeferred: undefined, cleanupError: undefined })
        return
      }
      seen.add(old.sessionId)
      chain.push([old, next])
      next = old
    }
    // 从最早一项开始。占用时保留证明链，稍后从同一条链重新验证。
    for (const [old, next] of chain.reverse()) {
      if (!allowed() || !this.linked(old, next)) return
      this.cleanupReasons.delete(next)
      let removed
      try {
        removed = old.sourceRevision && await this.sessions.retire(old, next, this)
      } catch {
        if (!allowed() || !this.linked(old, next)) return
        const reason = this.cleanupReasons.get(next) ?? 'busy'
        this.scheduleCleanup(job, 60000)
        if (next.cleanupDeferred !== reason) {
          this.log(retentionReasons.get(reason) ?? retentionReasons.get('busy'))
          await this.change(next, { cleanupDeferred: reason, cleanupError: undefined })
        }
        return
      }
      if (!allowed()) return
      if (removed === true) {
        await this.change(next, { previous: undefined, cleanupDeferred: undefined, cleanupError: undefined })
      } else {
        // 明确拒绝属于永久保留：保存原证明及终止原因，绝不在重启或取消置顶后追删。
        if (!this.linked(old, next)) return
        const reason = old.sourceRevision ? this.cleanupReasons.get(next) ?? 'unverified' : 'missing'
        await this.change(next, { cleanupRetained: reason, cleanupDeferred: undefined, cleanupError: undefined })
        // 下一代自身日后可能成为合法候选；保留原因也要留在源记录上。
        if (allowed() && this.current(old)) await this.change(old, { cleanupKeep: reason })
      }
      if (allowed()) {
        clearTimeout(this.cleanupTimers.get(next.sessionId))
        this.cleanupTimers.delete(next.sessionId)
      }
    }
  }

  protects(id) {
    for (const j of this.records.values()) {
      if ((j.sessionId === id || j.targetId === id) && (active.has(j.phase) || j.phase === 'paused')) return true
    }
    return false
  }

  async forget(id) {
    this.foreground.delete(id)
    clearTimeout(this.cleanupTimers.get(id))
    this.cleanupTimers.delete(id)
    clearTimeout(this.timers.get(id))
    this.timers.delete(id)
    const persistOwnership = this.sessions.ownership?.forget?.(id, this.records.get(id))
    const job = this.records.delete(id)
    if (!job && !persistOwnership && !this.monitorPrefs.has(id) && !this.monitorPending.has(id)) return
    // 宿主已确认删除。先等在途开关写入结算，再判断是否有偏好需要删除。
    const remove = this.writes.then(async () => {
      try {
        if (persistOwnership) await persistOwnership(this.unit)
        if (job) await this.unit.deleteRecord('jobs', id)
      } finally {
        if (this.monitorPrefs.has(id)) {
          await this.unit.deleteRecord('monitor', id)
          this.monitorPrefs.delete(id)
        }
      }
    })
    this.writes = remove.catch(e => this.log('删除交接状态失败', e))
    await remove
  }

  async close() {
    this.closed = true
    this.refreshCleanup()
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    for (const pending of this.settling.values()) pending.wake()
    this.settling.clear()
    await this.cleanup
    await this.writes
    await this.unit.close()
  }
}
