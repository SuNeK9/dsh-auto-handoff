import { authorizedPair, checkTree, digest, id, ownerKey, project, settledAfterRestart, ticketKey, uncertain } from './evidence.js'
import { kind, request } from './notices.js'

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
export async function installChildren(ctx, { sessions, relay, config = {}, enabled = () => false }) {
  const steps = valid(config.stepLimit) ? config.stepLimit : 65
  const tokens = valid(config.tokenLimit) ? config.tokenLimit : 240000
  const runs = new Map(), claims = new Map(), ended = new Set()
  const restored = new Set(), latest = new Map()
  let closed = false, broken = false, unit, message = '子代理移植已开启。子代理自身达到交接阈值时，会收到收尾提示。'
  let writes = Promise.resolve()
  const on = () => {
    try { return !closed && enabled() === true } catch { return false }
  }
  const phase = parent => relay?.records?.get(parent.id)?.phase
  const current = run => !closed && runs.get(run.info.id) === run
  const permitted = run => current(run) && on() && !broken && !run.conflict && !run.foreign &&
    !relay?.closed && !relay?.deleting?.has(run.parent.id) && !inTransfer.has(phase(run.parent)) && authorizedPair(ctx, run)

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
    const run = { info, child, session, parent, source, steps: 0, first: session?.seq, next: session?.seq }
    if (session && source) run.key = ticketKey(source, session)
    runs.set(info.id, run)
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
      r.reason = undefined
    } else if (type === 'user/message') {
      const from = data.source
      if (from?.kind === kind && data.id === r.issued) r.accepted = true
      // 0.2 首次委派为无 rpcId 的 user，0.3/0.4 是来自直系父的 agent-message。
      if (from?.kind === 'user' && (r.info.parentSessionId != null || from.rpcId || from.principal || r.assigned)) r.foreign = true
      if (from?.kind === 'agent-message' && (from.senderSessionId !== r.parent?.id || r.issued)) r.foreign = true
      if (from?.kind === 'user' || from?.kind === 'agent-message') r.assigned = true
    } else if (type === 'turn/end') {
      r.completed = r.accepted && r.turn === data.turn && data.reason?.kind === 'completed'
      r.turn = undefined
      r.reason = undefined
    } else if (type === 'step/end' && r.turn === data.turn && ++r.steps >= steps && on()) {
      // 仅按该驻留实时 step/end 计数，不把 fork 前缀或父的统计归给子。
      r.reason ??= 'steps'
    }
  }

  function changed(s, key, value, seq) {
    if (key !== 'contextPressure' || !on()) return
    const r = runs.get(s.id)
    const n = value?.projectedTokens ?? value?.pressureTokens
    if (!r || r.session !== s || r.issued || !Number.isSafeInteger(seq) || seq < r.first ||
        seq < s.firstLiveSeq || !Number.isFinite(n) || n < tokens) return
    // 回调中不读其他投影，避免推进兄弟游标。只记录在途回合的真实压力变化。
    const event = s.eventAt(seq)
    if (event?.seq !== seq || ['turn/end', 'session/header', 'session/fork'].includes(event.type)) return
    if (r.turn != null) r.reason ??= 'context'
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
      const note = request(run)
      const row = { owner: ownerKey(run.source), cursor: run.source.seq, epoch: digest(run.info.runId), ticket: note.id, state: 'pending' }
      const saved = await bounded(record(run.key, row), payload.signal)
      if (!saved || payload.signal?.aborted || !permitted(run) || !directoryCurrent() || run.turn !== payload.turn) {
        if (!closed) void record(run.key, { ...row, state: 'skipped' })
        message = manual
        return
      }
      run.issued = note.id
      message = '已请求子代理安全收尾，等待原生结算'
      return note
    } finally { run.busy = false }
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
  }

  // 只随已有的、通过宿主准入的模型步骤加入上下文。不改变 reject，也不重启已结束的轮次。
  async function beforeStep(payload, next) {
    const decision = await next()
    if (!on() || broken || decision?.kind !== 'enter' || !Array.isArray(decision.messages) || payload.signal?.aborted) return decision
    try {
      const run = runs.get(payload.agent.id)
      if (run && run.child === payload.agent) {
        const note = await prepare(run, payload, decision)
        if (note && current(run) && on() && !payload.signal?.aborted) {
          return { ...decision, messages: [...decision.messages, note] }
        }
      }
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
  for (const [name, fn] of [['subagent/start', start], ['subagent/end', finish], ['session/event', observe]]) {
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
          if (!restored.has(key) || !settledAfterRestart(ctx, source, key, row)) { error = invalid; break }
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
