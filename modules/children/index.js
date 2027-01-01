import { authorizedPair, parentLive, checkTree, digest, id, ownerKey, project, settledAfterRestart, ticketKey, uncertain } from './evidence.js'
import { alertParent, hasSummary, kind, request, review, trackWork } from './notices.js'

const valid = n => Number.isSafeInteger(n) && n > 0
const hex = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s)
const inTransfer = new Set(['requesting', 'waiting', 'creating', 'sending', 'paused', 'done'])
const missing = '子代理去重记录不可用，已停发提示，请原父人工核实'
const manual = '子代理收尾证据不足，请原父人工核实，暂勿重派'
const invalid = '有子代理收尾尚未核实，请回原父检查运行、报告、排队任务和后代，勿重派'

// pre-step 在模型的关键路径上。到时放弃本次提示，不延误正常执行或留下迟发的消息。
async function bounded(task, signal) {
  let timer, stop
  try {
    const cancel = new Promise(resolve => {
      stop = () => resolve(undefined)
      timer = setTimeout(stop, 1500)
      signal?.addEventListener('abort', stop, { once: true })
      if (signal?.aborted) stop()
    })
    return await Promise.race([task, cancel])
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', stop)
  }
}

/** 独立开关；不调用主交接的 create、prompt、goal 和清理能力。 */
export async function installChildren(ctx, { sessions, relay, resuming, config = {}, enabled = () => false }) {
  // 子模块独立计量，不跟随主会话的自动交接线。
  const tokenLimit = () => valid(config.tokenLimit) ? config.tokenLimit : 240000
  const runs = new Map(), claims = new Map(), ended = new Set(), receipts = new WeakMap()
  const restored = new Set(), latest = new Map()
  let closed = false, broken = false, unit, message = '子代理移植已开启。子代理接近自身上下文限额时，立即通知直接父并请求收尾。'
  let writes = Promise.resolve()
  const on = () => {
    try { return !closed && enabled() === true } catch { return false }
  }
  const phase = parent => relay?.records?.get(parent.id)?.phase
  const current = run => !closed && runs.get(run.info.id) === run
  const allowed = run => on() && !broken && !run.conflict && !run.foreign &&
    !relay?.closed && !relay?.deleting?.has(run.parent.id) && !inTransfer.has(phase(run.parent))
  const permitted = run => current(run) && allowed(run) && authorizedPair(ctx, run)

  try {
    unit = await ctx.storage.backend.get('json').kv.open({
      name: 'local_auto_handoff_children', version: 1, tables: ['claims'], hasGlobal: false,
    })
    const { tables } = await unit.loadAll()
    if (!tables.claims || typeof tables.claims !== 'object' || Array.isArray(tables.claims)) throw new Error()
    for (const [key, row] of Object.entries(tables.claims)) {
      if (!hex(key) || !hex(row?.owner) || !hex(row?.epoch) || !id(row.ticket) ||
          !['pending', 'released', 'skipped'].includes(row.state)) throw new Error()
      claims.set(key, row)
      if (row.state === 'pending') restored.add(key)
    }
  } catch { broken = true }

  // 每个子会话最多一次；重启后不续发，避免冷恢复/回执丢失制造第二份委派。
  function record(key, row) {
    claims.set(key, row)
    writes = writes.then(async () => {
      if (broken) return false
      try { await unit.putRecord('claims', key, row); return true }
      catch { broken = true; return false }
    })
    return writes
  }

  function start(info) {
    if (closed || !id(info?.id) || !id(info.runId)) return
    const old = runs.get(info.id)
    latest.set(info.id, info.runId)
    if (old) {
      if (old.info.runId === info.runId) return
      // 新 runId 是新的原生驻留代次；旧结束通知迟到时不能再删除新代次。
      // 旧 claim 仍由 guard 复核，不能因替换 runs 而放宽在途收尾保护。
      old.conflict = true
      runs.delete(info.id)
    }
    const child = info.local === true ? ctx.agents.get(info.id) : undefined
    const session = child?.session
    const parentId = info.parentSessionId ?? session?.header.parentSession
    const parent = id(parentId) ? ctx.agents.get(parentId) : undefined
    const source = parent?.session
    const run = { info, child, session, parent, source, steps: 0, alerts: new Set(), pending: new Map(), calls: new Map(), files: [], first: session?.seq, next: session?.seq }
    if (session && source) run.key = ticketKey(source, session)
    runs.set(info.id, run)
  }

  // 预警与硬限分级去重。父报告不依赖子代理还能否获准下一模型步。
  function detect(r, reason, value, limit, seq) {
    if (!on() || r.turn == null || !r.assigned || !r.key || r.foreign || value < Math.max(1, Math.floor(limit * 0.9))) return
    const hard = value >= limit, key = reason + (hard ? ':limit' : ':warn')
    const turn = r.turn, risk = { reason, value, limit, hard, seq, turn }
    if (hard) r.reason = risk
    if (r.alerts.has(key) || r.pending.has(key) || (!hard && r.alerts.has(reason + ':limit'))) return
    r.pending.set(key, risk)
    // 子收尾需运行中且没有外部输入。父侧报告不插入子会话，不能被子 inbox 或同拍 turn/end 吞掉。
    const valid = () => allowed(r) && latest.get(r.info.id) === r.info.runId &&
      (risk.terminal ? parentLive(ctx, r) : current(r) && r.turn === turn && authorizedPair(ctx, r, true))
    queueMicrotask(async () => {
      try {
        if (!valid()) return
        const directoryCurrent = await (risk.directory ??= bounded(project(ctx, sessions, r)))
        if (!directoryCurrent?.(!!risk.terminal) || !valid()) return
        if (!hard && (r.alerts.has(reason + ':limit') || r.pending.has(reason + ':limit'))) return
        r.parent.steer(risk.terminal ?? alertParent(ctx, r, risk))
        r.alerts.add(key)
        message = '已向直接父投递子代理限额报告'
        if (!risk.terminal && !hard && !r.reason && !r.warned && !r.issued && permitted(r)) {
          r.child.steer(request(ctx, r, risk))
          r.warned = true
        }
      } catch { message = manual }
      finally { r.pending.delete(key) }
    })
  }
  sessions.childClosing = agent => {
    const run = runs.get(agent.id)
    return on() && run?.child === agent && (run.alerts.size > 0 || run.pending.size > 0)
  }

  function observe(s, event) {
    if (closed) return
    const { type, data, seq } = event
    if (type === 'subagent/catalog' && data.mode === 'external') {
      const r = runs.get(data.childId)
      if (r && r.info.local === false) {
        r.catalogParent = s.id
        r.catalogKey = digest(ownerKey(s), data.childId, data.childCreatedAt)
      }
    }
    const r = runs.get(s.id)
    if (!r || r.session !== s || !Number.isSafeInteger(seq) || seq < r.next || seq < s.firstLiveSeq) return
    r.next = seq + 1
    if (type === 'turn/start') {
      if (r.issued) r.foreign = true
      r.turn = data.turn
      r.calls.clear()
      r.reason = undefined
    } else if (type === 'user/message') {
      const from = data.source
      if (from?.kind === kind && data.id === r.issued) r.accepted = true
      // 0.2 首次委派为无 rpcId 的 user，0.3/0.4 是来自直系父的 agent-message。
      if (from?.kind === 'user' && (r.info.parentSessionId != null || from.rpcId || from.principal || r.assigned)) r.foreign = true
      if (from?.kind === 'agent-message' && (from.senderSessionId !== r.parent?.id || r.issued)) r.foreign = true
      if (from?.kind === 'user' || from?.kind === 'agent-message') r.assigned = true
    } else if (type === 'turn/end') {
      if (r.turn !== data.turn) return
      r.completed = r.accepted && data.reason?.kind === 'completed'
      // 下一拍宿主可能已释放子会话；在仍能核验身份、目录和累计值时固化终态证据。
      try {
        for (const risk of r.pending.values()) {
          if (risk.turn !== data.turn || !allowed(r) || !authorizedPair(ctx, r, true)) continue
          risk.end = data.reason?.kind ?? 'unknown'
          risk.terminal = alertParent(ctx, r, risk)
          risk.directory ??= bounded(project(ctx, sessions, r)).catch(() => undefined)
        }
      } finally { r.turn = undefined }
      r.reason = undefined
    } else if (r.turn != null && data.turn === r.turn) {
      if (type === 'step/end') r.steps++
      else if (type === 'compaction/start' || type === 'compaction/summary') {
        // 自动续接借用原生压缩事务，不能把换段本身当成子代理耗尽上下文。
        if (!resuming?.has(r.child)) detect(r, 'compact', 1, 1, seq)
      } else if (on()) trackWork(r, type, data)
    }
  }

  function changed(s, key, value, seq) {
    if (key !== 'contextPressure' || !on()) return
    const r = runs.get(s.id)
    const n = value?.projectedTokens ?? value?.pressureTokens
    if (!r || r.session !== s || !Number.isSafeInteger(seq) || seq < r.first || seq < (s.inheritedEventCount ?? 0) || seq < (r.pressureSeq ?? 0) ||
        seq < s.firstLiveSeq || !Number.isFinite(n) || n < 0) return
    // 回调中不读其他投影，避免推进兄弟游标。只记录在途回合的真实压力变化。
    const event = s.eventAt(seq)
    if (event?.seq !== seq || ['turn/end', 'session/header', 'session/fork'].includes(event.type)) return
    if (event.data?.turn != null && event.data.turn !== r.turn) return
    r.pressureSeq = seq
    detect(r, 'context', n, tokenLimit(), seq)
  }

  async function prepare(run, payload, decision) {
    if (!run.key || !run.reason || !run.assigned || run.turn == null || run.turn !== payload.turn ||
        run.issued || run.busy || claims.has(run.key) || payload.signal?.aborted ||
        decision.messages.some(m => ['user', 'agent-message'].includes(m.source?.kind))) return
    if (!permitted(run)) { message = manual; return }
    run.busy = true
    try {
      const directoryCurrent = await bounded(project(ctx, sessions, run), payload.signal)
      if (!directoryCurrent?.() || payload.signal?.aborted || !permitted(run) || claims.has(run.key)) {
        message = manual
        return
      }
      const note = request(ctx, run, run.reason)
      const row = { owner: ownerKey(run.source), cursor: run.source.seq, epoch: digest(run.info.runId), ticket: note.id, state: 'pending' }
      const saved = await bounded(record(run.key, row), payload.signal)
      if (!saved || payload.signal?.aborted || !permitted(run) || !directoryCurrent() || run.turn !== payload.turn) {
        if (!closed) void record(run.key, { ...row, state: 'skipped' })
        message = manual
        return
      }
      run.directoryCurrent = directoryCurrent
      run.ticket = note.id
      run.issued = note.id
      message = '已请求子代理安全收尾，等待原生结算'
      return note
    } finally { run.busy = false }
  }

  // 只关联原生收件箱，不转发子正文、捏造发送者或唤醒另一会话。
  function inserted({ agent, message: item }) {
    const from = item?.source
    if (closed || !['agent-message', 'subagent-settled'].includes(from?.kind)) return
    const r = runs.get(from.senderSessionId)
    if (!r?.issued || agent !== r.parent || !r.accepted || !id(item.id)) return
    if (from.kind === 'agent-message') {
      if (hasSummary(item.content, r.ticket)) r.report = true
    } else {
      r.receipt = item.id
      r.hasReport = hasSummary(item.content, r.ticket) || r.report === true
    }
  }

  function finish(info) {
    const r = runs.get(info?.id)
    if (!r || !current(r) || r.conflict || r.info.runId !== info.runId || r.info.provider !== info.provider ||
        r.info.local !== info.local || r.info.parentSessionId !== info.parentSessionId) return
    runs.delete(info.id)
    if (r.catalogKey) ended.add(r.catalogKey)
    if (!r.key) return
    const row = claims.get(r.key)
    if (row?.state !== 'pending' || row.epoch !== digest(info.runId)) return
    // 三版 end 都在清退且尝试向父投递后发布，不等于投递成功、更不代表后台作业已停。
    void record(r.key, { ...row, state: 'released' })
    message = r.completed && info.stopReason === 'completed' ? '子代理已完成本次收尾' : manual
    if (!r.issued || !r.receipt || !parentLive(ctx, r)) return
    const confirmed = !r.foreign && r.completed && info.stopReason === 'completed' && r.hasReport &&
      hasSummary(info.lastAssistantMessage, row.ticket)
    let inbox = receipts.get(r.parent)
    if (!inbox) receipts.set(r.parent, inbox = new Map())
    inbox.set(r.receipt, { info: r.info, parent: r.parent, source: r.source, ticket: row.ticket,
      directoryCurrent: r.directoryCurrent, confirmed })
    if (confirmed) message = '已匹配子代理结算和原父收件，等待原父复核'
  }

  function reviews(agent, messages) {
    const inbox = receipts.get(agent)
    if (!inbox?.size) return []
    const notes = []
    for (const item of messages) {
      const r = inbox.get(item.id)
      if (!r || item.source?.kind !== 'subagent-settled' || item.source.senderSessionId !== r.info.id) continue
      inbox.delete(item.id)
      if (!on() || broken || !parentLive(ctx, r) || !r.directoryCurrent?.(true) || relay?.closed ||
          relay?.deleting?.has(agent.id) || inTransfer.has(phase(agent))) continue
      const ok = r.confirmed && latest.get(r.info.id) === r.info.runId && !runs.has(r.info.id) &&
        !ctx.agents.get(r.info.id) && !ctx.sessions.get(r.info.id)
      notes.push(review(r, ok))
      message = ok ? '已交原父复核，是否重派由原父按授权决定' : manual
    }
    return notes
  }

  // 只随已有的、通过宿主准入的模型步骤加入上下文。不改变 reject，也不重启已结束的轮次。
  async function beforeStep(payload, next) {
    const decision = await next()
    if (!on() || broken || decision?.kind !== 'enter' || !Array.isArray(decision.messages) || payload.signal?.aborted) return decision
    try {
      const { agent } = payload
      const run = runs.get(agent.id)
      const notes = reviews(agent, decision.messages)
      if (run && run.child === agent) {
        const note = await prepare(run, payload, decision)
        if (note && current(run) && on() && !payload.signal?.aborted) notes.push(note)
      }
      if (notes.length) return { ...decision, messages: [...decision.messages, ...notes] }
    } catch { message = manual }
    return decision
  }

  const subscriptions = []
  ctx.effect(() => () => {
    closed = true
    for (const off of subscriptions) if (typeof off === 'function') off()
    runs.clear()
    return writes.then(() => unit?.close())
  })
  const observeSafely = fn => (...args) => {
    try { fn(...args) } catch { message = manual }
  }
  for (const [name, fn] of [['subagent/start', start], ['subagent/end', finish], ['session/event', observe], ['agent/inbox/inserted', inserted]]) {
    subscriptions.push(ctx.on(name, observeSafely(fn)))
  }
  subscriptions.push(ctx.on('agent/pre-step', beforeStep), ctx.sessionProjections.onChanged(observeSafely(changed)))

  // 冷子在异步核验期间复活又释放，最终目录仍可能显示 inactive。即使关掉子提示也
  // 必须复核版本，以及在名单写入前先出现的 start（尤其是无 capacityOf 的 0.2）。
  sessions.observeMembership = (source, members, residents) => {
    const epochs = new Map(members.map(childId => [childId, latest.get(childId)]))
    return () => {
      if (closed) return uncertain
      const problem = checkTree(ctx, source, runs, ended, members, residents)
      if (problem) return problem
      for (const [childId, previous] of epochs) {
        if (latest.get(childId) !== previous) return '核验期间旧子代理的驻留已变化，已暂停交接'
      }
    }
  }

  function guard(source, residents) {
    if (!on() && ![...claims.values()].some(row => row.state === 'pending' && (!source?.header || row.owner === ownerKey(source)))) return
    let error
    try {
      error = checkTree(ctx, source, runs, ended, [], residents)
      if (!error) {
        const owner = ownerKey(source)
        for (const [key, row] of claims) {
          if (row.owner !== owner || row.state !== 'pending') continue
          if (!restored.has(key) || !settledAfterRestart(ctx, source, key, row, hasSummary)) { error = invalid; break }
          void record(key, { ...row, state: 'released' })
        }
      }
    } catch { error = uncertain }
    if (error) throw new Error(error)
  }

  function status() {
    const pending = [...claims.values()].some(row => row.state === 'pending')
    if (!on()) return { message: pending ? '子代理移植已关闭，仍有在途收尾待核实' : '子代理移植已关闭' }
    if (broken) return { message: missing }
    if (pending && !runs.size) return { message: invalid }
    return { message }
  }
  function move(parent, next, ids) {
    for (const childId of ids) {
      const r = runs.get(childId)
      if (!r || r.parent !== parent) continue
      r.parent = next
      r.source = next.session
      if (r.info.parentSessionId != null) r.info = { ...r.info, parentSessionId: next.id }
      if (!r.session) continue
      const old = r.key, row = claims.get(old)
      r.key = ticketKey(next.session, r.session)
      if (row) {
        void record(r.key, { ...row, owner: ownerKey(next.session), cursor: next.session.seq })
        if (row.state === 'pending') void record(old, { ...row, state: 'released' })
      }
    }
  }
  return { guard, status, move }
}
