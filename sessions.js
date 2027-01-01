import { createHash } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, sep } from 'node:path'
import { answer, assistantText } from './document.js'
import { checkDescendants, checkMainJobs } from './modules/children/gate.js'

function requireText(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name}不能为空`)
  return value
}

function localPath(path) {
  return typeof path === 'string' && isAbsolute(path) && (sep !== '\\' || /^[a-z]:[\\/]/i.test(path))
}

async function directory(path) {
  if (!localPath(path)) throw new Error('无法确定本地项目绝对路径')
  const actual = await realpath(path)
  if (!localPath(actual) || !(await stat(actual)).isDirectory()) throw new Error('项目路径不是本地目录')
  return actual
}

function within(base, path) {
  const rel = relative(base, path)
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

// 只有宿主明确报告初次挂接失败的那一个实时 Session 可以补挂；历史 ID 不是证据。
const failedAttachments = new WeakMap()

// create 没有原生 requestId。固定候选 ID，避免重启后对非空会话再次 create（会另建 ID）。
function targetIdFor(info, requestId) {
  const key = JSON.stringify([info.sessionId, info.workspaceId, requireText(requestId, '创建请求 ID')])
  return `session-auto-${createHash('sha256').update(key).digest('hex').slice(0, 32)}`
}

function rpcId(message) {
  return message?.source?.kind === 'user' ? message.source.rpcId : undefined
}

function ownEvents(session) {
  const from = session.inheritedEventCount ?? 0
  return session.readEvents ? session.readEvents(from) : session.snapshotEvents(from)
}

function hasInput(events) {
  return events.some(({ type, data }) => type === 'turn/start' ||
    (type === 'user/message' && data.source?.kind === 'user') ||
    (type === 'agent/inbox/spliced' && data.inserted.some(m => m.source?.kind === 'user')))
}

// 只有当前备单 RPC 的最终文本需要缓发。工具步骤一旦可辨就直通，避免缓冲写单工具的参数和结果。
async function* receiptStream(stream, job) {
  const pending = [], blocks = new Map()
  let tools = false, finish = 'stop'
  for await (const chunk of stream) {
    const type = chunk.blockType ?? chunk.block?.type
    if (!tools && (type === 'tool-call' || chunk.type === 'tool-call-delta')) {
      tools = true
      yield* pending
      pending.length = 0
    }
    if (tools || (!pending.length && type !== 'text' && chunk.type !== 'text-delta')) {
      yield chunk
      continue
    }
    pending.push(chunk)
    if (chunk.type === 'finish') finish = chunk.reason.kind
    if (type !== 'text' && chunk.type !== 'text-delta') continue
    const block = blocks.get(chunk.index) ?? {}
    if (chunk.type === 'text-delta') block.delta = (block.delta ?? '') + chunk.text
    if (chunk.type === 'block-end') block.text = chunk.block.text
    blocks.set(chunk.index, block)
  }
  if (pending.length && finish === 'stop') {
    const parts = [...blocks.values()]
    const text = parts.map(b => b.text ?? b.delta).join('')
    // 增量和最终块都能显示给用户；不能只核验其中一个，更不能截取末行冒充成功。
    if (!answer(text, job.id, job.reason) || parts.some(b => b.delta != null && b.text != null && b.delta !== b.text)) {
      // 不造新回执，也不触发模型重试。保留推理和用量，轮尾按未收到回执处理。
      for (const chunk of pending) {
        if (chunk.type === 'finish') {
          const { replayState, ...end } = chunk
          yield end
        } else if (!blocks.has(chunk.index)) yield chunk
      }
      return
    }
  }
  yield* pending
}

export function installReceiptStream(ctx, relay) {
  ctx.on('llm/stream', (options, next) => {
    const job = relay.records.get(options.sessionId)
    if (!job || relay.closed || job.retryReceipt || !['requesting', 'waiting'].includes(job.phase) ||
        !job.sourceRequest || rpcId(options.messages?.findLast(m => m.source?.kind === 'user')) !== job.sourceRequest) return next()
    return receiptStream(next(), job)
  })
}

function observeEnds(ctx, fn, enabled) {
  // 只消费订阅后的实时追加；用 Session 对象隔开同一 ID 的不同生命周期。
  const next = new WeakMap(ctx.sessions.list().map(session => [session, session.seq]))
  const turns = new WeakMap()
  return ctx.on('session/event', (session, event) => {
    if (enabled?.() === false) {
      turns.delete(session)
      return
    }
    if (['subagent', 'side'].includes(session.header.origin) || ctx.sessions.get(session.id) !== session) return
    if (event.seq < Math.max(next.get(session) ?? 0, session.firstLiveSeq ?? 0)) return
    next.set(session, event.seq + 1)
    const { type, data } = event
    if (type === 'turn/start') {
      turns.set(session, { turn: data.turn, started: true, text: '', requests: new Set() })
      return
    }
    const state = turns.get(session)
    if (type === 'user/message') {
      const id = rpcId(data)
      if (!id) return
      const current = state ?? { requests: new Set(), text: '' }
      current.requests.add(id)
      turns.set(session, current)
    } else if (type === 'assistant/message') {
      // 轮中挂载时不知道较早的请求。如果一个回执也没观察到，交由调用方核验交接编号。
      const current = state ?? { requests: new Set() }
      if (current.turn != null && current.turn !== data.turn) return
      current.turn = data.turn
      current.text = assistantText(data.message)
      current.interrupted = data.interrupted === true
      turns.set(session, current)
    } else if (type === 'turn/end') {
      const { kind, reason } = data.reason ?? {}
      if (state?.turn != null && state.turn !== data.turn) return
      turns.delete(session)
      if (kind === 'forked' || (!state && kind !== 'aborted')) return
      const aborted = kind !== 'completed' || state?.interrupted === true
      const cancelled = kind === 'aborted' && reason?.kind === 'user'
      const error = aborted && !cancelled ? `会话本轮未正常结束（${state?.interrupted ? '输出中断' : kind ?? '未知原因'}）` : undefined
      return fn({
        sessionId: session.id, turnId: data.turn, endSeq: event.seq + 1, text: state?.text ?? '', aborted,
        ...(error && { error }),
        ...((state?.started || state?.requests.size) && { requestIds: [...state.requests] }),
      })
    }
  })
}

/** 原生 Host 适配器；调用控制器实例方法，保留 Cordis 服务的 this 和调用上下文。 */
export function createSessions(ctx) {
  const registry = ctx.workspaceRegistry
  const controller = ctx.sessionController
  const pending = new Map()

  function once(key, run) {
    if (pending.has(key)) return pending.get(key)
    const task = Promise.resolve().then(run).finally(() => pending.delete(key))
    pending.set(key, task)
    return task
  }

  function check(session) {
    if (!session || ctx.sessions.get(session.id) !== session) throw new Error('会话已不在线')
    if (session.header.origin === 'subagent') throw new Error('不允许对子代理会话交接')
    if (session.header.origin != null && !['rewind', 'user'].includes(session.header.origin)) throw new Error('仅允许对主会话交接')
    if (registry.archivedSessionIds.includes(session.id)) throw new Error('会话已归档')
    if (ctx.workingDirectory.host?.(session)) throw new Error('暂不支持远程执行主机上的项目')
    return session
  }

  // 只用原会话的原生 Goal 服务。目标正文既不入交接 KV，也不进提示或错误信息。
  function goalState(session, ref) {
    check(session)
    const agent = ctx.agents.get(session.id)
    let goals, goal
    try {
      goals = ctx.get ? ctx.get('goals') : ctx.goals
      if (!goals) {
        // 未提供目标插件的宿主仍可普通交接；不能将服务消失或活动投影视为“无目标”。
        const p = ctx.sessionProjections
        const snap = (p.getProjections ?? p.snapshot).call(p, session, ['goal'])
        if (ref || snap.error || snap.meta?.goal?.error || snap.values.goal?.goal?.phase === 'active') throw new Error()
        return {}
      }
      if (!agent || agent.session !== session) throw new Error()
      goal = goals.get(agent)
      if (goal == null) return {}
      if (goal.phase !== 'active') {
        if (!['paused', 'blocked', 'complete'].includes(goal.phase) || goal.activation === 'armed') throw new Error()
      } else if (!goal.id || !Number.isSafeInteger(goal.revision) || goal.revision < 1 ||
          !['armed', 'disarmed'].includes(goal.activation)) throw new Error()
    } catch { throw new Error('无法核实旧会话的 /goal，请先检查并暂停目标再重试') }
    return { goals, agent, goal }
  }

  function goalRef(session) {
    const { goal } = goalState(session)
    return goal?.phase === 'active' ? { id: goal.id, revision: goal.revision } : null
  }

  function matchGoal(goal, ref) {
    if (goal.id !== ref?.id || goal.revision !== ref.revision) {
      throw new Error('旧会话的 /goal 已修改或恢复，未操作新版本，请先核对并暂停目标')
    }
  }

  // turn/end 仍在同步发布事件：不能在这里追加 goal/change，且宿主进入 idle 就能排下一轮。
  function disarmGoal(id, ref) {
    const session = ctx.sessions.get(id)
    const { agent, goals, goal } = goalState(session, ref)
    if (goal?.phase !== 'active') return
    matchGoal(goal, ref)
    if (goal.activation === 'armed') {
      try { goals.disarm(agent) }
      catch { throw new Error('未能停止旧会话的目标续跑，请先执行 /goal pause') }
      const after = goalState(session, ref).goal
      if (after?.activation !== 'disarmed') throw new Error('旧会话的 /goal 仍可能续跑，已暂停交接')
      matchGoal(after, ref)
    }
  }

  function checkGoalStopped(session, ref) {
    const { goal } = goalState(session, ref)
    if (goal?.phase === 'active') throw new Error('旧会话的 /goal 仍活动或已恢复，已暂停交接')
  }

  // 交接单核验后才做持久暂停。运行中的主会话收到外部 pause 会被宿主中止，不能误伤新一轮。
  async function pauseGoal(session, ref) {
    const { agent, goals, goal } = goalState(session, ref)
    let pause
    if (goal?.phase === 'active') {
      matchGoal(goal, ref)
      if (agent.status !== 'idle') throw new Error('旧会话还在运行，请核对 /goal 和当前任务后重试')
      const before = session.seq
      try { goals.pause(agent, ref) }
      catch { throw new Error('暂停旧会话的 /goal 失败，请核对目标后重试') }
      const paused = goalState(session, ref).goal
      if (paused?.phase !== 'paused' || paused.activation !== 'disarmed' ||
          paused.id !== ref.id || paused.revision !== ref.revision + 1) {
        throw new Error('未确认旧会话的 /goal 已暂停，已停止交接')
      }
      pause = { before, id: ref.id, revision: ref.revision }
    }
    if (ref) {
      try { await ctx.sessions.flush(session) }
      catch { throw new Error('旧会话的 /goal 状态未能保存，请核对后重试') }
      checkGoalStopped(session, ref)
      if (pause && session.seq === pause.before + 1) return pause
    }
  }

  // 客户端也用它查询状态；绝不能为状态轮询恢复冷会话。
  function peek(id) {
    return ctx.sessions.get(requireText(id, '会话 ID'))
  }

  async function get(id) {
    return peek(id)
  }

  async function activate(id) {
    if (registry.archivedSessionIds.includes(id)) throw new Error('会话已归档')
    let session = await get(id)
    if (!session) {
      const result = await controller.resolveAgent(id)
      if (result.error) throw result.error
      session = result.agent?.session
    }
    if (session?.id !== id) throw new Error('未取得指定会话')
    return check(session)
  }

  function owner(id) {
    const matches = registry.list().filter(w => w.sessionIds.includes(id))
    if (matches.length > 1) throw new Error('会话归属多个工作区，无法安全交接')
    return matches[0]
  }

  function selection(session) {
    const projections = ctx.sessionProjections
    const keys = ['agentPreset', 'modelSelection']
    const snapshot = projections.getProjections ? projections.getProjections(session, keys) : projections.snapshot(session, keys)
    if (snapshot.error) throw snapshot.error
    const { agentPreset = session.header.agentPreset, modelSelection } = snapshot.values
    const current = ctx.agents.get(session.id)?.model?.current?.() ?? modelSelection?.next ?? modelSelection?.lastUsed ?? ctx.get?.('agentDefaultModel')?.currentSelection?.()
    const model = current && { provider: current.provider, model: current.model,
      ...(current.reasoningEffort !== undefined && { reasoningEffort: current.reasoningEffort }) }
    return { ...(agentPreset && { agentPreset }), ...(model && { model }) }
  }

  // 部分路由把可读名称与内部 ID 分开。整批缓存本机目录，绝不向模型发送内容。
  const catalogs = new Map()
  async function matchesDisplayName(route, matches) {
    if (!route?.provider || !route.model) return false
    const llm = ctx.get?.('llm')
    if (typeof llm?.listModels !== 'function') return false
    const provider = route.provider
    let hit = catalogs.get(provider)
    if (!hit || hit.until < Date.now()) {
      let timer
      const promise = Promise.race([
        Promise.resolve().then(() => llm.listModels(provider)),
        new Promise(resolve => { timer = setTimeout(() => resolve([]), 1800) }),
      ]).then(rows => new Map(rows.filter(r => r.provider === provider).map(r => [r.id, r.name])))
        .catch(() => new Map()).finally(() => clearTimeout(timer))
      hit = { until: Date.now() + 60000, promise }
      catalogs.set(provider, hit)
    }
    return matches((await hit.promise).get(route.model))
  }

  function mainDirectory(workspace) {
    return workspace.path ?? registry.environments.mainDirectory(workspace.defaultEnvironmentId)
  }

  // 归属看注册表与初始目录，当前目录只看宿主；detach 不会在会话日志留下证明。
  async function inspect(session, repair) {
    const sessionId = check(session).id
    const bound = owner(sessionId)
    const workspace = bound ?? repair
    if (!workspace) throw new Error('会话未绑定工作区或归属无法核实，不能安全交接')
    const workspaceId = requireText(workspace.id, '工作区 ID')
    const main = mainDirectory(workspace)
    const initial = session.header.cwd
    const cwd = ctx.workingDirectory.get(session)
    const agent = ctx.agents.get(sessionId)
    // 每次跨过异步窗口，在实际修改或投递前再次核实同一实例与归属。
    function current(expected = bound) {
      check(session)
      if (session.id !== sessionId || session.header.id !== sessionId || agent?.session !== session ||
          agent.id !== sessionId || ctx.agents.get(sessionId) !== agent) {
        throw new Error('会话或 Agent 身份已改变')
      }
      if (registry.get(workspaceId) !== workspace || owner(sessionId) !== expected || mainDirectory(workspace) !== main ||
          session.header.cwd !== initial || ctx.workingDirectory.get(session) !== cwd) {
        throw new Error('会话工作区绑定未生效或项目路径已改变')
      }
    }
    current()
    const [workspaceRoot, root, original] = await Promise.all([directory(main), directory(cwd), directory(initial)])
    current()
    if (original !== workspaceRoot) throw new Error('会话初始路径不匹配，不在会话所属工作区根目录')
    const external = !within(workspaceRoot, root)
    // 宿主记录规范绝对路径。不把后来改指外部的目录联接当作一次宿主切换。
    const legacyLocal = typeof session.snapshotEvents === 'function' && !session.readEvents && !ctx.sessionProjections.getProjections
    if (external && (cwd !== root || (typeof ctx.workingDirectory.host !== 'function' && !legacyLocal))) {
      throw new Error('无法核实工作区外的本地项目目录')
    }
    const info = { sessionId, workspaceId, workspaceRoot, root, ...(external && { externalRoot: true }), ...selection(session) }
    return { session, agent, workspace, bound, info, current }
  }

  async function describe(session) {
    return (await inspect(session)).info
  }

  async function sourceWorkspace(info) {
    const source = await inspect(peek(info.sessionId))
    const now = source.info
    if (now.workspaceId !== info.workspaceId || now.workspaceRoot !== info.workspaceRoot ||
        now.root !== (info.sourceRoot ?? info.root) || now.externalRoot !== info.externalRoot) {
      throw new Error('原会话工作区或项目路径已改变')
    }
    // 只有从工作区根发起的旧式项目单可下钻到区内真实子目录；外部项目必须原址接续。
    if (info.root !== now.root && (now.root !== now.workspaceRoot || !localPath(info.root) ||
        !within(now.workspaceRoot, info.root) || await directory(info.root) !== info.root)) {
      throw new Error('目标会话项目路径与原会话不匹配')
    }
    if (info.agentPreset && now.agentPreset !== info.agentPreset) throw new Error('原会话 Agent 预设已改变')
    source.current()
    return source
  }

  async function create(info, requestId) {
    const sessionId = targetIdFor(info, requestId)
    return once(sessionId, async () => {
      const source = await sourceWorkspace(info)
      if (owner(sessionId) || ctx.sessions.get(sessionId)) return sessionId
      // 上一次可能创建成功；仅明确“不存在”才重建，旧 ID 本身不授权重新挂接。
      const found = await controller.resolveAgent(sessionId)
      if (found.agent?.session?.id === sessionId) return sessionId
      if (found.error?.code !== 'session/not-found') throw found.error ?? new Error('无法核实目标会话是否存在')
      source.current()
      let id
      try {
        const result = await controller.create({ sessionId, workspaceId: info.workspaceId,
          ...(info.agentPreset && { agentPreset: info.agentPreset }) })
        id = result.sessionId
      } catch (error) {
        if (error.code !== 'session/workspace-attach-failed' || !error.details?.sessionId ||
            error.details.workspaceId !== info.workspaceId) throw error
        // 先把已存在的 ID 交给状态机落盘；宿主重启后凭据失效，不凭记录补挂。
        id = error.details.sessionId
        const target = ctx.sessions.get(id)
        if (id === sessionId && target && !owner(id)) failedAttachments.set(target, source.workspace)
      }
      if (id === info.sessionId) throw new Error('目标不能是原会话')
      return requireText(id, '目标会话 ID')
    })
  }

  function checkTarget(session, info) {
    if (session.id === info.sessionId) throw new Error('目标不能是原会话')
    if (session.inheritedEventCount > 0 || session.header.isSeeded) throw new Error('目标不能是分支会话')
    if (info.agentPreset && selection(session).agentPreset !== info.agentPreset) throw new Error('目标 Agent 预设不匹配')
  }

  async function verify(targetId, info) {
    if (targetId === info.sessionId) throw new Error('目标不能是原会话')
    const source = await sourceWorkspace(info)
    const { workspace } = source
    const bound = owner(targetId)
    if (bound && bound !== workspace) throw new Error('目标已绑定其他工作区')
    const session = await activate(targetId)
    checkTarget(session, info)
    const repair = !bound && failedAttachments.get(session) === workspace
    const target = await inspect(session, repair ? workspace : undefined)
    const { agent, info: { root: cwd } } = target
    if (target.workspace !== workspace || (cwd !== info.root && cwd !== info.workspaceRoot)) {
      throw new Error('目标会话项目路径不匹配')
    }
    const seq = session.seq
    const blank = agent.status === 'idle' && !hasInput(await ownEvents(session)) && agent.status === 'idle' && session.seq === seq
    if (!blank && (!target.bound || cwd !== info.root)) throw new Error('不能修改非空目标会话的工作区或路径')
    source.current()
    target.current()
    checkTarget(session, info)
    if (!target.bound) {
      if (!repair || cwd !== info.workspaceRoot || !failedAttachments.delete(session)) throw new Error('目标会话未绑定工作区')
      await workspace.attachSession(targetId)
    } else failedAttachments.delete(session)
    if (cwd !== info.root && await directory(info.root) !== info.root) throw new Error('目标项目真实路径已改变')
    source.current()
    target.current(workspace)
    if (cwd !== info.root) {
      if (agent.status !== 'idle' || session.seq !== seq) throw new Error('目标会话已有其他输入')
      checkTarget(session, info)
      await ctx.workingDirectory.set(agent, info.root)
    }
    const restored = await inspect(session)
    const actual = restored.info
    function current() {
      source.current()
      restored.current()
      checkTarget(session, info)
    }
    current()
    if (restored.agent !== agent || restored.workspace !== workspace || actual.workspaceRoot !== info.workspaceRoot ||
        actual.root !== info.root || actual.externalRoot !== info.externalRoot || actual.workspaceId !== info.workspaceId) {
      throw new Error('目标工作区或项目路径恢复失败')
    }
    const model = info.model
    if (blank && model && (actual.model?.provider !== model.provider || actual.model?.model !== model.model ||
        actual.model?.reasoningEffort !== model.reasoningEffort)) {
      const before = session.seq
      if (hasInput(await ownEvents(session)) || agent.status !== 'idle' || session.seq !== before) throw new Error('目标会话已有其他输入')
      current()
      // 公共 selectModel 还会改写全局默认值。这里只使用会话本地选择能力。
      if (agent.model?.select) agent.model.select(model)
      else if (controller.agents?.selectForNextRequest) controller.agents.selectForNextRequest(agent, model)
      else throw new Error('当前宿主不支持仅为目标会话恢复模型')
    }
    if (blank && info.newTitle && typeof controller.rename === 'function') {
      const before = session.seq
      const events = await ownEvents(session)
      current()
      if (agent.status === 'idle' && session.seq === before && !hasInput(events) && !events.some(e => e.type === 'session/title')) {
        try { await controller.rename({ sessionId: targetId, title: info.newTitle }) }
        catch { console.warn('[老Mon] 宿主未接受会话标题，保留原生标题并继续交接。') }
      }
    }
    await ctx.sessions.flush(session)
  }

  async function prompt(sessionId, text, mode, requestId, info, beforeSend, accepted) {
    requireText(text, '交接消息')
    requireText(requestId, '消息请求 ID')
    if (mode !== 'steer' && mode !== 'queue') throw new Error('未知的消息投递模式')
    return once(JSON.stringify([sessionId, requestId]), async () => {
      const session = info ? check(peek(sessionId)) : await activate(sessionId)
      // 旧版只检查当前收件箱和 user/message；补上已被领取或取消的首次接收记录。
      const seq = session.seq
      const events = await ownEvents(session)
      if (info) {
        const source = await sourceWorkspace(info)
        if (mode === 'queue') {
          const target = await inspect(session)
          checkTarget(session, info)
          if (target.workspace !== source.workspace || target.info.workspaceRoot !== info.workspaceRoot ||
              target.info.root !== info.root || target.info.externalRoot !== info.externalRoot) {
            throw new Error('发送前会话工作区或项目路径已改变')
          }
          target.current()
        } else if (session !== source.session) throw new Error('备单会话身份已改变')
        source.current()
      }
      check(session)
      const received = events.some(({ type, data }) => (type === 'user/message' && rpcId(data) === requestId) ||
        (type === 'agent/inbox/spliced' && data.inserted.some(m => rpcId(m) === requestId)))
      let result = { accepted: true }
      if (!received) {
        if (mode === 'queue' && (hasInput(events) || seq !== session.seq || ctx.agents.get(sessionId)?.status !== 'idle')) {
          throw new Error('目标会话已有其他输入或活动，拒绝继续投递')
        }
        beforeSend?.()
        result = await controller.prompt({ sessionId, mode, requestId, content: [{ type: 'text', text }] }, new AbortController().signal)
        if (result?.accepted !== true) throw new Error('宿主未确认接收交接消息')
      }
      accepted?.(session)
      await ctx.sessions.flush(session)
      return result
    })
  }

  const api = { get, peek, activate, describe, selection, matchesDisplayName, resetModelNames: () => catalogs.clear(), prompt, create, verify,
    goalRef, disarmGoal, pauseGoal, checkGoalStopped, onEnd: (fn, enabled) => observeEnds(ctx, fn, enabled),
    async checkMainJobs(source, stillCurrent) {
      return checkMainJobs(ctx, check(source), stillCurrent)
    },
    async checkDescendants(source, stillCurrent) {
      return checkDescendants(ctx, check(source), stillCurrent, api.observeMembership)
    },
  }
  return api
}
