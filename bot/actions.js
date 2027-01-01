import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, relative, sep } from 'node:path'

// DIY 使用主会话模型目录，独立于管家聊天的模型偏好。
export async function diyModels(ctx) {
  const llm = ctx.get('llm')
  const current = ctx.get('agentDefaultModel')?.currentSelection?.()
  const groups = await Promise.allSettled(llm.listProviders().map(async ({ id: provider }) => {
    const rows = await llm.listModels(provider)
    return rows.filter(m => !m.inputModalities || m.inputModalities.includes('text')).map(m => ({
      provider, model: m.id, name: m.name || m.id, vision: m.inputModalities?.includes('image') === true,
      isDefault: current?.provider === provider && current.model === m.id,
    }))
  }))
  const models = groups.flatMap(group => group.status === 'fulfilled' ? group.value : [])
  return { models: models.sort((a, b) => Number(b.isDefault) - Number(a.isDefault)) }
}

export async function startDiy(ctx, { provider, model, currentSession }) {
  const rows = await ctx.get('llm').listModels(provider)
  if (!rows.some(m => m.id === model)) throw new Error('该模型已不在目录中，请重新选择。')
  const installed = await realpath(new URL('../', import.meta.url))
  const parent = dirname(installed), project = dirname(parent)
  const source = basename(parent) === 'dist' && basename(project) === basename(installed) ? project : installed
  const registry = ctx.workspaceRegistry, workspaces = registry.list()
  // 开发版安装链接指向项目内的 dist；优先进入包含源码的工作区。
  let workspace = workspaces.find(w => w.sessionIds.includes(currentSession)) ?? workspaces[0]
  let best = -1
  for (const w of workspaces) {
    const root = w.path ?? registry.environments?.mainDirectory(w.defaultEnvironmentId)
    if (!root || root.length <= best) continue
    const path = relative(root, source)
    if (isAbsolute(path) || path === '..' || path.startsWith('..' + sep)) continue
    workspace = w
    best = root.length
  }
  const controller = ctx.sessionController
  const { sessionId } = await controller.create(workspace ? { workspaceId: workspace.id } : { cwd: source })
  const { agent, error } = await controller.resolveAgent(sessionId)
  if (error) throw error
  const selection = { provider, model }
  if (agent.model?.select) agent.model.select(selection)
  else controller.agents.selectForNextRequest(agent, selection)
  const location = source === installed ? `插件目录：${installed}` : `源码：${source}\n桌面安装目录：${installed}`
  const text = `咱们一起定制 DSH 的老Mon插件吧。它负责会话交接、Bot 管家和子代理协作。\n${location}\n先用一句轻松的问候开场，问问我平时哪儿用着别扭，或者想添个什么新功能。`
  const result = await controller.prompt({ sessionId, mode: 'queue', requestId: randomUUID(),
    content: [{ type: 'text', text }] }, new AbortController().signal)
  if (!result?.accepted) throw new Error('新会话未接收插件简介。')
  return { sessionId }
}

// 只描述 DSH 已注册的入口。参数由当前宿主生成，调用仍经同一个 Gateway 解码和分派。
const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false })
const string = description => ({ type: 'string', description })
const sessionId = string('目标 DSH 会话 ID；省略则使用本次关联的会话。')
const endpoint = string('dsh_list 中的完整名称，例如 session/rename。')
const nativeTools = [
  { name: 'dsh_list', description: '列出当前 DSH 实际注册的所有操作，可按命名空间或英文关键词筛选。',
    parameters: object({ query: string('例如 session、workspace、commands、settings。不填返回全部名称。') }) },
  { name: 'dsh_describe', description: '查看某个 DSH 操作的用途、命名入参及流类型。调用前先查真实格式。', parameters: object({ endpoint }, ['endpoint']) },
  { name: 'dsh_call', description: '执行一个 DSH 原生操作。先根据 dsh_describe 填写命名参数。会话 ID 可以用 $session 表示关联会话。',
    parameters: object({ endpoint, args: string('参数对象编码成 JSON 字符串；无参数为 {}。不要漏掉 request 等外层字段。'),
      frames: { type: 'integer', minimum: 1, description: '流式操作取前几帧，默认一帧。' }, uplink: string('双向流的输入帧 JSON 数组。') }, ['endpoint', 'args']) },
]
const agentTool = { name: 'dsh_tool', description: '使用 DSH 会话实际装载的原生工具。先 list 查名称、describe 查参数，再 execute；按该会话当前工作目录和权限执行。',
  parameters: object({ sessionId, action: { type: 'string', enum: ['list', 'describe', 'execute'] }, name: string('工具名'), args: string('执行参数组成的 JSON 对象字符串。') }, ['action']) }
async function callTool(ctx, runtime, sid, input, signal) {
  const { agent, error } = await ctx.sessionController.resolveAgent(sid)
  if (error) throw error
  if (!agent) throw new Error('无法载入目标会话。')
  signal.throwIfAborted()
  const legacy = typeof runtime.schemas === 'function'
  const tools = legacy ? runtime.schemas(agent) : runtime.getAll(agent)
  if (input.action === 'list') return tools.map(t => t.name)
  const tool = tools.find(t => t.name === input.name)
  if (!tool) throw new Error('此会话未提供该工具，请查询 dsh_tool list。')
  const { name, description, parameters } = tool
  if (input.action === 'describe') return { name, description, parameters }
  if (input.action !== 'execute') throw new Error('未知工具操作。')
  const callId = randomUUID(), args = decode(input.args ?? {}, sid)
  const result = legacy ? await runtime.execute({ callId, name, arguments: args, agent, signal })
    : (await runtime.execute({ agent, signal, calls: [{ id: callId, type: 'tool-call', name, arguments: JSON.stringify(args) }] })).results[0].result
  if (result.isError) throw new Error(result.content?.find(c => c.type === 'text')?.text || result.error?.message || '执行失败')
  return result.value
}
const handoffTool = { name: 'dsh_handoff', description: '实际操作老Mon会话交接。manual 代办手动交接：暂停时沿用原票，缺回执会请原模型补发单行回执；retry 只重试现有交接，缺回执时只检查最新回复是否仅含一行回执；status 查状态，continue 继续已完成任务，cancel 停止本次，setAuto 切换当前模式下本会话的自动交接或自动续接。',
  parameters: object({ sessionId, action: { type: 'string', enum: ['manual', 'retry', 'status', 'continue', 'cancel', 'setAuto'] }, enabled: { type: 'boolean' } }, ['action']) }
const settingsTool = { name: 'mon_settings', description: '查询老Mon模块设置。修改时传 patch，值可为开关、提示词，或正整数步数合格线（minimumSteps）、用户轮数至少（minimumTurns）、步数交接线（handoffStepLimit）与上下文触发交接线（tokenLimit）。自动续接的步数与上下文则分别用 automation.stepLimit 和 automation.tokenLimit。禁止压缩用 nativeCompactionBlocked（默认 true），关闭后按独立正整数 nativeCompactionThreshold 判断，沿用设置面板保存流程。',
  parameters: object({ patch: string('要更新的字段组成的 JSON 对象字符串。不填只查询。') }) }
const deleteTool = { name: 'mon_delete_session', description: '按主人的明确要求，使用老Mon的删除会话功能永久删除该会话及其所属子代理和多级后代历史，0.4 还包括关联侧聊。', parameters: object({ sessionId }) }
const nameOf = d => `${d.namespace}/${d.method}`
function describe(d) {
  let input = d.input?.({ strict: true })?.jsonSchema ?? d.input?.()?.jsonSchema
  if (!input) {
    const fields = d.parameters.map(p => [p.wire, p.codec?.jsonSchema ?? { description: p.description }])
    const required = d.parameters.filter(p => !p.acceptsUndefined).map(p => p.wire)
    if (d.invocation?.kind === 'context') {
      fields.push([d.invocation.wire, { type: 'string' }]); required.push(d.invocation.wire)
    }
    input = object(Object.fromEntries(fields), required)
  }
  return { endpoint: nameOf(d), description: d.description, input, mode: d.mode ?? 'unary', uplink: d.uplink?.codec?.jsonSchema }
}
function decode(value, id) {
  const json = typeof value === 'string' ? value : JSON.stringify(value)
  return JSON.parse(json, (key, item) => item === '$session' ? target(id) : item)
}
function target(id) {
  if (typeof id !== 'string' || !id) throw new Error('请指定要操作的 DSH 会话，或用“询问管家”关联它。')
  return id
}
async function nativeCall(gateway, peer, d, input, id, signal) {
  const args = decode(input.args ?? {}, id)
  const request = { namespace: d.namespace, method: d.method, args, peer, signal }
  if (d.mode !== 'stream') {
    const value = await gateway.invoke(request)
    if (nameOf(d) === 'commands/execute') {
      if (value == null) throw new Error('当前会话未识别这条斜杠命令，请先查 commands/list。')
      if (value.result?.kind === 'error') throw new Error(value.result.text || '斜杠命令执行失败。')
    }
    return value
  }
  const frames = []
  if (input.uplink != null) {
    const data = decode(input.uplink, id)
    if (!Array.isArray(data)) throw new Error('uplink 需要 JSON 数组。')
    request.uplink = (async function* () { yield* data })()
  }
  for await (const frame of await gateway.stream(request)) {
    frames.push(frame)
    if (frames.length >= (input.frames ?? 1)) break
  }
  return { frames }
}

async function post(handler, path, body, signal) {
  // 调用插件本地注册的同一个处理函数，不走网络。
  const response = await handler(new Request('http://localhost/api/' + path, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal }))
  const result = await response.json()
  if (!response.ok) throw new Error(result.error || `操作失败（${response.status}）`)
  return result
}

const labels = { idle: '尚未发起', requesting: '正在请求交接', waiting: '已向原会话发送请求，等待模型回复',
  creating: '正在核验并创建新会话', sending: '正在向新会话投递', done: '交接成功，新会话已接收接力消息', paused: '已暂停', cancelled: '已停止', completed: '原任务已完成，未切换会话' }
function receipt(s) {
  const status = s.correcting && s.phase === 'waiting' ? '已请原模型补正单行回执，等待回复' : labels[s.phase]
  return { sessionId: s.sessionId, phase: s.phase, status, id: s.id, targetId: s.targetId, waitingFor: s.waitingFor,
    retryReceipt: s.retryReceipt, error: s.error, autoEnabled: s.autoEnabled, automationMode: s.automationMode, resumeEnabled: s.resumeEnabled }
}
async function handoff({ relay, sessions, control }, sid, action, enabled, signal) {
  const state = () => relay.state(sid)
  if (relay.closed) throw new Error('交接服务已关闭。')
  const initial = state()
  if (action === 'status') return receipt(initial)
  if (relay.deleting?.has(sid)) throw new Error('此会话正在删除，无法交接。')
  if (['manual', 'retry', 'continue'].includes(action) && ['requesting', 'waiting', 'creating', 'sending', 'done'].includes(initial.phase)) return receipt(initial)
  if (action === 'cancel') {
    await relay.cancel(sid)
    return receipt(state())
  }
  const previous = relay.records.get(sid)
  const session = await sessions.get(sid) ?? await sessions.activate(sid)
  signal.throwIfAborted()
  if (!session || session.id !== sid || ['subagent', 'side'].includes(session.header.origin)) throw new Error('仅支持主会话交接。')
  if (relay.records.get(sid) !== previous) return receipt(state())
  if (action === 'setAuto') {
    if (control) return receipt(await post(control, 'auto-handoff', { action, sessionId: sid, owner: randomUUID(), enabled,
      automationMode: initial.automationMode, autoRevision: initial.autoRevision }, signal))
    if (!await relay.eligible(sessions.selection(session).model)) throw new Error('当前模型不支持自动交接。')
    signal.throwIfAborted()
    await relay.setAuto(sid, enabled, initial.autoRevision)
  } else {
    if (!['manual', 'continue', 'retry'].includes(action)) throw new Error('未知交接操作。')
    const retry = initial.phase === 'paused', extend = initial.phase === 'completed'
    if (action === 'retry' && !retry || action === 'continue' && !extend) return receipt(initial)
    if (action === 'manual' && retry && initial.retryReceipt) await relay.assistReceipt(session, randomUUID())
    else await relay.start(session, 'manual', randomUUID(), retry, extend)
  }
  return receipt(state())
}

// 调用结果只是资料，不把宿主的隐藏推理、凭据或大型二进制块写进模型对话。
export function resultText(value) {
  const json = JSON.stringify(value ?? null, (key, v) => {
    if (/^(?:authorization|cookie|api[-_]?key|password|secret|(?:access|refresh)?token|replayState|reasoning|stream|base64)$/i.test(key)) return undefined
    if (v?.type === 'reasoning' || v?.role === 'system' || v?.role === 'developer') return undefined
    if (typeof v === 'bigint') return String(v)
    return v
  }) ?? 'null'
  return json.length > 30000 ? JSON.stringify({ truncated: true, preview: json.slice(0, 30000).toWellFormed() }) : json
}

export function createBotActions(ctx, controls) {
  actions.handoffState = id => controls.relay.state(id)
  return actions
  function actions(id, signal, ui) {
    const registry = ctx.get('typert')?.local, gateway = ctx.get('typertGateway'), peer = ctx.connection?.browserPeer
    const runtime = ctx.get('tools')
    const tools = [handoffTool]
    if (registry && gateway && peer) tools.push(...nativeTools)
    if (runtime?.execute && (runtime.schemas || runtime.getAll) && ctx.sessionController?.resolveAgent) tools.push(agentTool)
    if (controls.settings) tools.push(settingsTool)
    if (controls.remove) tools.push(deleteTool)
    if (ui) tools.push(ui.schema)
    return { tools, async run(name, input) {
      signal.throwIfAborted()
      if (input.sessionId === '$session') input = { ...input, sessionId: target(id) }
      switch (name) {
        case 'dsh_tool': return callTool(ctx, runtime, target(input.sessionId ?? id), input, signal)
        case 'dsh_handoff': return handoff(controls, target(input.sessionId ?? id), input.action, input.enabled, signal)
        case 'mon_settings': {
          const info = await post(controls.settings, 'mon-modules', { action: 'status' }, signal)
          if (input.patch == null) return info
          signal.throwIfAborted()
          return post(controls.settings, 'mon-modules', { action: 'update', revision: info.revision, patch: decode(input.patch, id) }, signal)
        }
        case 'mon_delete_session': return post(controls.remove, 'auto-handoff-delete', { sessionId: target(input.sessionId ?? id), confirm: true }, signal)
        case 'dsh_list': {
          const query = String(input.query ?? '').toLowerCase()
          return registry.list().filter(d => !query || `${nameOf(d)} ${d.description}`.toLowerCase().includes(query)).map(nameOf).sort()
        }
        case 'dsh_describe': case 'dsh_call': {
          const d = registry.get(input.endpoint)
          if (!d) throw new Error('该操作未在当前 DSH 注册，请用 dsh_list 查询。')
          if (name === 'dsh_describe') return describe(d)
          return nativeCall(gateway, peer, d, input, id, signal)
        }
        case 'dsh_ui': return ui.run(input, id)
        default: throw new Error('未知的管家操作。')
      }
    } }
  }
}
