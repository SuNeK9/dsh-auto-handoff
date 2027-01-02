import { randomUUID } from 'node:crypto'
import { natural as count, viewActivity } from './activity.js'
import { soulTemplate } from './policy.js'

export class BotServiceError extends Error {}
export function check(ok, message) {
  if (!ok) throw new BotServiceError(message)
}

const hour = 60 * 60 * 1000
export const interval = 3 * hour
export const errors = {
  stopped: '已停止回答。',
  selection: '请先为当前管家选择可用模型。',
  source: '无法读取来源会话，请检查会话是否存在、工作区是否变化，再从左侧会话右键选择「询问管家」。',
  missed: '已错过执行时间，本次未补发。',
  interrupted: '上次请求已中断，未自动重试。',
  changed: '记忆或设定已更改，已取消进行中的请求。',
  cancelled: '已取消定时任务。',
  answer: '未取得有效回复，请检查模型设置后重试。',
  summary: '记忆整理失败，请检查模型设置；有新对话后再整理。',
  timeout: '模型请求超时，未自动重试。',
  storage: '管家数据保存失败，本次操作未自动重试。',
}
const avatars = ['default', 'mint', 'sky', 'amber', 'rose', 'violet', 'slate']
const webp = 'data:image/webp;base64,'
// Accept only canonical static canvas exports. Check both the extended canvas and the encoded frame.
function validAvatar(value) {
  if (avatars.includes(value)) return true
  if (typeof value !== 'string' || value.length > 100000 || !value.startsWith(webp)) return false
  const raw = value.slice(webp.length)
  const image = Buffer.from(raw, 'base64')
  const tag = i => image.toString('latin1', i, i + 4)
  if (image.length < 26 || image.toString('base64') !== raw || tag(0) !== 'RIFF' ||
      image.readUInt32LE(4) !== image.length - 8 || tag(8) !== 'WEBP') return false
  let extended = false, alpha = false, frame = false, colorProfile = false
  for (let i = 12; i < image.length;) {
    const pos = i + 8
    if (pos > image.length || frame) return false
    const size = image.readUInt32LE(i + 4)
    const end = pos + size + (size & 1)
    if (!size || end > image.length) return false
    if (colorProfile && tag(i) !== 'ICCP') return false
    switch (tag(i)) {
      case 'VP8X':
        if (i !== 12 || size !== 10 || (image.readUInt32LE(pos) & ~0x30) ||
            image.readUIntLE(pos + 4, 3) !== 255 || image.readUIntLE(pos + 7, 3) !== 255) return false
        extended = true
        colorProfile = !!(image[pos] & 0x20)
        break
      case 'ICCP':
        // Chrome 的 canvas 可能写入标准颜色配置，且该块须紧跟 VP8X。
        if (!colorProfile || size < 128 || size > 8192 || image.readUInt32BE(pos) !== size || tag(pos + 36) !== 'acsp') return false
        colorProfile = false
        break
      case 'ALPH':
        if (!extended || alpha) return false
        alpha = true
        break
      case 'VP8 ':
        if (size <= 10 || (image[pos] & 1) || image.readUIntLE(pos + 3, 3) !== 0x2a019d ||
            image.readUInt16LE(pos + 6) !== 256 || image.readUInt16LE(pos + 8) !== 256) return false
        frame = true
        break
      case 'VP8L':
        if (size <= 5 || alpha || image[pos] !== 0x2f || (image.readUInt32LE(pos + 1) & ~0x10000000) !== (255 | (255 << 14))) return false
        frame = true
        break
      default: return false
    }
    i = end
  }
  return frame
}
const repeatLabels = { once: '仅一次', hourly: '每小时', daily: '每天', weekly: '每周', interval: '固定间隔' }
const repeats = Object.keys(repeatLabels)
const validTime = n => count(n) && n < 253402300800000
// 仅接受整秒。一次性倒计时也保留时长，便于列表复核、阻止重复确认；到点一律看 at。
const validSeconds = n => Number.isSafeInteger(n) && n > 0 && n <= 2147483647
function validPeriod({ repeat, seconds }) {
  if (seconds === undefined) return repeat !== 'interval'
  return (repeat === 'interval' || repeat === 'once') && validSeconds(seconds)
}
// 旧版只有绝对时间。仅短周期必须持久化与秒数绑定的二次确认，恢复时不可隐式授权。
function validFrequency({ repeat, seconds, confirmFrequency }) {
  if (repeat !== 'interval') return confirmFrequency === undefined
  return confirmFrequency === seconds || (seconds >= 60 && confirmFrequency === undefined)
}
function timingLabel(repeat, seconds) {
  if (seconds === undefined) return repeatLabels[repeat]
  const parts = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
  const span = parts.map((n, i) => n ? n + [' 小时', ' 分钟', ' 秒'][i] : '').filter(Boolean).join(' ')
  return repeat === 'once' ? `倒计时 ${span}（仅一次）` : `每 ${span}`
}
const validId = id => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id)
const validError = s => s === undefined || Object.values(errors).includes(s)
const plain = v => v && typeof v === 'object' && !Array.isArray(v)
export const singleLine = (s, max) => typeof s === 'string' && s.length <= max && s.isWellFormed() && !!s.trim() && !/[\x00-\x1f\x7f]/.test(s)
export const validText = (s, max) => typeof s === 'string' && s.length <= max && s.isWellFormed() && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(s)
const validPrompt = s => validText(s, 4000) && !!s.trim()
const validMemory = p => ['soul', 'experience', 'trivia'].every(k => validText(p[k], 8000))
const validModel = id => id === '' || singleLine(id, 512)

// 与卡片的 datetime-local 一致：往返核对日历分钟，拒绝自动进位、跳时和回拨歧义。
function localMinute(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(value)) return
  const d = new Date(value), offset = d.getTimezoneOffset()
  if (!validTime(+d) || new Date(+d - offset * 60000).toISOString().slice(0, 16) !== value) return
  const tomorrow = new Date(+d)
  tomorrow.setDate(d.getDate() + 1)
  const shift = tomorrow.getTimezoneOffset() - offset
  if (shift > 0 && new Date(+d + shift * 60000).getTimezoneOffset() === tomorrow.getTimezoneOffset()) return
  return +d
}
function validProposal(p) {
  if (!plain(p) || Object.keys(p).length !== 3 || !validPrompt(p.prompt) || !repeats.includes(p.repeat) || !validPeriod(p)) return false
  return p.seconds !== undefined ? p.at === undefined : validTime(p.at) && p.at < 253400000000000
}
function modelProposal(raw, now) {
  if (!plain(raw)) return
  const p = Object.hasOwn(raw, 'at') ? { ...raw, at: localMinute(raw.at) } : raw
  if (!validProposal(p) || (p.at !== undefined && p.at <= now)) return
  return { ...p, prompt: p.prompt.trim() }
}

function profile() {
  return { id: randomUUID(), version: 1, soul: soulTemplate, experience: '', trivia: '', cutoff: 0, seen: 0 }
}
function bot(name, avatar, profileId) {
  return { id: randomUUID(), name, avatar, profileId, modelId: '', turns: [] }
}
export function initial() {
  const main = profile()
  return { schema: 1, seq: 0, bots: [bot('乐子小艺', 'default', main.id)], profiles: [main], tasks: [] }
}

const imageTypes = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
const fileName = name => singleLine(name, 180) && !/[\\/\u202a-\u202e\u2066-\u2069]/u.test(name)
export const validImage = ref => plain(ref) && singleLine(ref.attachmentId, 256) && imageTypes.includes(ref.mediaType)
  && [ref.bytes, ref.width, ref.height].every(n => Number.isSafeInteger(n) && n > 0)

// 只接收用户本次给出的实际内容；拒绝客户端引用宿主对象、路径或 URL。
export function intake(files = [], model) {
  check(Array.isArray(files) && files.length <= 6, '每次最多添加 6 个附件。')
  let bytes = 0, chars = 0
  return files.map(file => {
    check(plain(file) && fileName(file.name), '附件名无效。')
    const { type, name, text, mediaType, data } = file
    if (type === 'text') {
      check(validText(text, 64000) && text.trim() && (chars += text.length) <= 64000, '附件须为有效文本，合计限 64000 字符。')
      return { type, name, text }
    }
    check(type === 'image' && imageTypes.includes(mediaType) && typeof data === 'string' && data.length && data.length <= 8 * 1024 ** 2, '请使用 PNG、JPEG、WebP 或 GIF 图片。')
    check(model?.vision, '当前模型不支持图片，请选择带「识图」标记的模型。')
    const raw = Buffer.from(data, 'base64')
    check(raw.toString('base64') === data && (bytes += raw.length) <= 6 * 1024 ** 2, '图片内容无效或合计超过 6 MB。')
    return { type, name, mediaType, data }
  })
}

// Never treat malformed persisted input as an empty database or as a new authorization to call a model.
export function validate(state) {
  const { schema, seq, bots, profiles, tasks } = state
  const ok = value => check(value, '管家数据格式异常，请检查本地存储。')
  ok(schema === 1 && count(seq))
  ok(Array.isArray(bots) && bots.length && bots.length <= 16 && !bots[0].parentId)
  ok(Array.isArray(profiles) && profiles.length <= bots.length && Array.isArray(tasks) && tasks.length <= 32)
  const ids = new Set()
  for (const row of [...bots, ...profiles, ...tasks]) {
    ok(plain(row) && validId(row.id) && !ids.has(row.id) && validError(row.error))
    ids.add(row.id)
  }
  const cursor = n => count(n) && n <= seq
  for (const p of profiles) {
    ok(validMemory(p) && Number.isSafeInteger(p.version) && p.version > 0)
    ok(cursor(p.seen) && cursor(p.cutoff) && p.seen >= p.cutoff)
    ok(p.lastSummaryAt === undefined || validTime(p.lastSummaryAt))
    ok(p.due === undefined || validTime(p.due))
    ok(p.summarizing === undefined || p.summarizing === true)
    ok(bots.filter(b => b.profileId === p.id && !b.parentId).length === 1)
  }
  for (const b of bots) {
    ok(singleLine(b.name, 32) && validAvatar(b.avatar) && validModel(b.modelId))
    if (b.link !== undefined) ok(validSource(b.link) && b.source?.id !== b.link.id)
    if (b.source !== undefined) {
      ok(validSource(b.source) && b.parentId === bots[0].id && b.modelId === bots[0].modelId)
      ok(bots.filter(other => other.source?.id === b.source.id).length === 1)
    }
    ok(profiles.some(p => p.id === b.profileId))
    if (b.parentId !== undefined) ok(bots.some(owner => owner.id === b.parentId && !owner.parentId && owner.profileId === b.profileId))
    ok(Array.isArray(b.turns) && b.turns.length <= 80)
    ok(b.historyId === undefined || validId(b.historyId))
    let last = 0
    for (const t of b.turns) {
      ok(plain(t) && validPrompt(t.prompt) && validTime(t.at))
      if (t.activity !== undefined) {
        const a = t.activity
        ok(plain(a) && ['completed', 'cancelled', 'failed'].includes(a.result) && count(a.models) && count(a.revision) && count(a.ms))
        ok(Array.isArray(a.events) && a.events.length <= 48 && a.events.every(e => plain(e) && count(e.ms) &&
          ['管家','Agent','交接'].includes(e.source) && singleLine(e.label, 200)))
        if (a.agent) ok(plain(a.agent) && singleLine(a.agent.label, 200) && ['step','turn','steps','turns'].every(k => a.agent[k] == null || count(a.agent[k])))
        if (a.handoff) ok(plain(a.handoff) && singleLine(a.handoff.label, 200) && typeof a.handoff.pending === 'boolean' &&
          (!a.handoff.pending || (validSourceId(a.handoff.sessionId) && singleLine(a.handoff.id, 200))))
      }
      if (t.files !== undefined) ok(Array.isArray(t.files) && t.files.length <= 6 && t.files.every(f =>
        plain(f) && fileName(f.name) && ['text', 'image'].includes(f.type) && (!f.ref || (f.type === 'image' && validImage(f.ref)))))
      if (t.scope !== undefined) ok(typeof t.scope === 'string' && /^[a-zA-Z0-9_-]{1,160}:\d{1,15}$/.test(t.scope))
      if (t.local !== undefined) ok(t.local === true && t.seq !== undefined)
      if (t.proposal !== undefined) ok(t.local && validProposal(t.proposal))
      if (t.seq === undefined) ok(t.text === undefined && t.end === undefined)
      else {
        ok(cursor(t.seq) && t.seq > last && validTime(t.end) && validText(t.text, 12000) && t.text.trim())
        last = t.seq
      }
    }
    if (b.active !== undefined) {
      ok(b.turns.length && b.turns.at(-1).seq === undefined)
      ok(b.active === 'ask' || tasks.some(t => t.id === b.active && t.botId === b.id))
    }
  }
  for (const t of tasks) {
    ok(bots.some(b => b.id === t.botId) && validPrompt(t.prompt) && validTime(t.at) && repeats.includes(t.repeat))
    ok(validPeriod(t) && validFrequency(t) && (t.done === undefined || (t.done === true && t.repeat === 'once')))
    if (t.repeat === 'once') ok(!!t.done === !!(t.error || bots.some(b => b.active === t.id)))
  }
}

export function snapshot(state, models, jobs, lookup) {
  const error = row => row.error ? { error: row.error } : {}
  function view(b) {
    const job = b.active && jobs?.get(b.id), messages = []
    const progress = job && { requestId: job.requestId, preview: job.preview || '', ...job.progress?.() }
    const activities = b.turns.some(t => t.activity) && []
    for (const t of b.turns) {
      messages.push({ role: 'user', text: t.prompt, at: t.at, ...(t.local && { local: true }),
        ...(t.files && { files: structuredClone(t.files) }) })
      if (t.seq) messages.push({ role: 'assistant', text: t.text, at: t.end,
        ...(t.proposal && { proposal: { ...t.proposal, id: t.seq } }) })
      if (activities && t.seq) activities.push(null)
      if (activities) activities.push(viewActivity(t.activity, lookup) ?? null)
    }
    return {
      id: b.id, name: b.name, avatar: b.avatar, modelId: b.modelId, profileId: b.profileId, historyId: b.historyId ?? b.id,
      ...(b.parentId && { parentId: b.parentId }), busy: !!b.active, ...error(b),
      ...(b.source && { source: { id: b.source.id, title: b.source.title } }),
      ...(b.link && { link: { id: b.link.id, title: b.link.title } }),
      ...progress, ...(activities && { activities }), messages,
    }
  }
  return {
    soulTemplate,
    bots: state.bots.map(view),
    profiles: state.profiles.map(p => ({
      id: p.id, version: p.version, soul: p.soul, experience: p.experience, trivia: p.trivia, ...error(p),
      ...(p.summarizing && { summarizing: true }),
      ...(p.lastSummaryAt !== undefined ? { lastSummaryAt: p.lastSummaryAt } : {}),
    })),
    tasks: state.tasks.map(t => ({ id: t.id, botId: t.botId, prompt: t.prompt, at: t.at, repeat: t.repeat,
      ...(t.seconds !== undefined && { seconds: t.seconds }), ...error(t) })),
    models: models.map(({ id, label, vision, displayHint }) =>
      ({ id, label, ...(vision && { vision }), ...(displayHint && { displayHint }) })),
  }
}

export function findBot(state, id) {
  const b = state.bots.find(b => b.id === id)
  check(b, '未找到指定管家。')
  return b
}
const getProfile = (state, b) => state.profiles.find(p => p.id === b.profileId)
function appearance(data) {
  check(singleLine(data.name, 32), '管家名称须为 1 至 32 个字符的单行文字。')
  check(validAvatar(data.avatar), '请选择有效头像。')
  return { name: data.name.trim(), avatar: data.avatar }
}
export function create(state, data) {
  check(state.bots.length < 16, '最多可创建 16 个管家（含助手）。')
  const { name, avatar } = appearance(data)
  if (data.kind === 'shared') {
    const owner = data.parentId === undefined ? state.bots[0] : findBot(state, data.parentId)
    check(!owner.parentId, '助手不能再建立助手。')
    state.bots.push({ ...bot(name, avatar, owner.profileId), parentId: owner.id })
  } else {
    check(data.kind === 'independent', '请选择管家类型。')
    const p = profile()
    state.profiles.push(p)
    state.bots.push(bot(name, avatar, p.id))
  }
}

export const validSourceId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(id)
function validSource(s) {
  return plain(s) && validSourceId(s.id) && validTime(s.createdAt) && (s.workspace === '' || singleLine(s.workspace, 256)) &&
    singleLine(s.title, 160) && Object.keys(s).length === 4
}

export function sessionAssistant(state, source) {
  check(validSource(source), '无法确认来源会话。')
  const found = state.bots.find(b => b.source?.id === source.id)
  if (found) {
    check(found.source.createdAt === source.createdAt && found.source.workspace === source.workspace,
      '来源会话或工作区已变化。请先核对旧助手，不能混用对话。')
    if (found.link) linkSession(found, undefined)
    found.source.title = source.title
    return found
  }
  const main = state.bots[0]
  const name = ('会话 · ' + source.title).slice(0, 32).replace(/[\uD800-\uDBFF]$/, '').trim()
  create(state, { name, avatar: 'sky', kind: 'shared', parentId: main.id })
  const b = state.bots.at(-1)
  b.source = source
  b.modelId = main.modelId
  return b
}

export function linkSession(b, source) {
  check(!b.active, '请等本轮回答完成或先停止。')
  if (source) check(validSource(source), '无法核实会话编号。')
  if (!source || source.id === b.source?.id) delete b.link
  else b.link = source
  b.historyId = randomUUID()
}

export function dropSources(state, gone) {
  const removed = new Set()
  for (const b of state.bots) {
    if (b.source && gone.has(b.source.id)) removed.add(b.id)
    else if (b.link && gone.has(b.link.id)) {
      if (b.active === 'ask') finish(state, b, errors.source)
      delete b.link
      b.historyId = randomUUID()
    }
  }
  state.bots = state.bots.filter(b => !removed.has(b.id))
  state.tasks = state.tasks.filter(t => !removed.has(t.botId))
}

export function configure(state, b, data, models, now) {
  const p = getProfile(state, b)
  check(data.profileVersion === undefined || data.profileVersion === p.version, '记忆或设置已更新，请刷新后再修改。')
  const reset = data.action === 'reset'
  if (reset) check(data.confirm === true, '请确认重置共享的经验与琐事。')
  else {
    const { modelId } = data
    check(modelId && validModel(modelId) && models.some(m => m.id === modelId), errors.selection)
    check(validMemory(data), '灵魂、经验与琐事每项限 8000 个字符。')
    if (b.source) check(modelId === state.bots[0].modelId, '会话助手跟随主管家，请在主管家中换模型。')
    Object.assign(b, appearance(data), { modelId })
    if (b === state.bots[0]) for (const member of state.bots) if (member.source) member.modelId = modelId
  }
  p.version++
  if (!reset && p.soul === data.soul && p.experience === data.experience && p.trivia === data.trivia) return
  if (!reset) p.soul = data.soul
  p.experience = reset ? '' : data.experience
  p.trivia = reset ? '' : data.trivia
  // A cursor, not a timestamp: a new turn may happen in the same millisecond as a reset.
  p.cutoff = p.seen = state.seq
  for (const key of ['due', 'summarizing', 'lastSummaryAt', 'error']) delete p[key]
  for (const member of state.bots) {
    if (member.profileId === p.id && member.active) finish(state, member, errors.changed, undefined, now)
  }
}

// 版本随每次消息变化轮换，不依赖时间、消息数或仅在成功回复后递增的 seq。
// 旧库首个版本沿用身份 ID，读取不做迁移。确认后即使发生同毫秒重发也不能误删新记录。
export function checkHistory(b, historyId) {
  check(historyId === (b.historyId ?? b.id), '聊天记录已变化，请刷新后重新确认。')
}
export function manageConversation(state, b, data) {
  const p = getProfile(state, b)
  check(data.confirm === true, '请明确确认本次操作。')
  check(!b.active, '正在回答，请先停止或等本轮回答结束。')
  check(!p.summarizing, '本组正在整理记忆，请稍后再试。')
  checkHistory(b, data.historyId)
  check(data.profileVersion === p.version, '记忆或设置已更新，请刷新后重新确认。')
  if (data.action === 'clearHistory') {
    check(b.turns.length || b.error, '当前对话没有可清空的记录。')
    b.turns = []
    delete b.error
    b.historyId = randomUUID()
    return
  }
  check(data.action === 'deleteBot' && b !== state.bots[0], '不能删除主管家。')
  check(!state.bots.some(member => member.parentId === b.id), '请先单独处理该分管家下的助手，不会连带删除。')
  check(!state.tasks.some(t => t.botId === b.id), '该身份还有定时任务，请先在「定时」中移除。')
  state.bots.splice(state.bots.indexOf(b), 1)
  if (!b.parentId) state.profiles.splice(state.profiles.indexOf(p), 1)
}

function setNext(task, next) {
  if (validTime(next)) { task.at = next; return }
  // 越过支持的公历上限，止于最后一期，不写入下次启动无法读取的时间。
  task.repeat = 'once'
  task.done = true
  delete task.confirmFrequency
}
function advance(task, now) {
  if (task.repeat === 'once') { task.done = true; return }
  if (task.repeat === 'hourly' || task.repeat === 'interval') {
    // 固定时长按首次锚点整期推进，跨过的旧期不逐个投递。
    const step = task.repeat === 'hourly' ? hour : task.seconds * 1000
    return setNext(task, task.at + (Math.floor((now - task.at) / step) + 1) * step)
  }
  // 日、周按本地日历推进，保持原来的钟点。
  const start = new Date(task.at)
  const day = d => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000
  const step = task.repeat === 'daily' ? 1 : 7
  const delta = Math.floor((day(new Date(now)) - day(start)) / step) * step
  start.setDate(start.getDate() + delta)
  if (+start <= now) start.setDate(start.getDate() + step)
  setNext(task, +start)
}
// 目录查询前预检，串行受理时重新计算首次时间；不沿用前端时钟或等待目录前的旧时刻。
export function checkSchedule(data, now) {
  const { repeat, prompt, seconds } = data
  check(repeats.includes(repeat), '请选择有效的重复周期。')
  check(validPeriod(data), '时长须为 1 至 2147483647 整秒，固定间隔不可省略时长。')
  if (seconds !== undefined) {
    check(data.at === undefined && data.confirm === true, '请核对时长并确认，倒计时与固定间隔不另设首次时间。')
  } else {
    // 只有旧版指定 at 的一次、每日、每周可省略 confirm；显式拒绝或非布尔值不是授权。
    const legacy = ['once', 'daily', 'weekly'].includes(repeat) && !Object.hasOwn(data, 'confirm')
    check(legacy || data.confirm === true, `请确认创建${repeatLabels[repeat]}定时任务。`)
  }
  check(validFrequency(data), '请再次确认调用模型的频率及费用，确认值须与循环秒数一致。')
  const at = seconds === undefined ? data.at : now + seconds * 1000
  check(validTime(at) && at > now && at < 253400000000000, '请选择未来的有效时间。')
  check(validPrompt(prompt), '请输入 1 至 4000 个字符。')
  return at
}
function pendingProposal(b, data) {
  checkHistory(b, data.historyId)
  const turn = b.turns.find(t => t.seq === data.proposalId && t.proposal)
  check(turn, '这张提醒卡已处理或已失效，请刷新。')
  return turn
}
export function cancelProposal(b, data, now) {
  const turn = pendingProposal(b, data)
  delete turn.proposal
  Object.assign(turn, { end: now, text: '已取消本次提醒提案，未创建任务。' })
  updateHistory(b)
}
export function schedule(state, b, data, now) {
  const at = checkSchedule(data, now)
  const { repeat, seconds } = data, prompt = data.prompt.trim()
  check(state.tasks.length < 32, '定时任务已达 32 个，请先删除不需要的任务。')
  check(!state.tasks.some(t => t.botId === b.id && t.prompt === prompt &&
    (t.at === at || (seconds !== undefined && (!t.done || b.active === t.id) && t.repeat === repeat && t.seconds === seconds))), '该定时任务已存在。')
  const fromChat = data.fromChat !== undefined
  let turn
  if (data.proposalId !== undefined) {
    check(!fromChat && data.confirm === true && !b.active, '请等本轮回答结束后在提醒卡上确认创建。')
    turn = pendingProposal(b, data)
  } else if (fromChat) {
    check(!b.active && validPrompt(data.fromChat), '请等本轮回答结束后再确认。')
    if (data.historyId !== undefined) checkHistory(b, data.historyId)
    turn = { prompt: data.fromChat, at: now, seq: ++state.seq, local: true }
    b.turns.push(turn)
  }
  state.tasks.push({ id: randomUUID(), botId: b.id, prompt, at, repeat,
    ...(seconds !== undefined && { seconds }),
    ...(repeat === 'interval' && seconds < 60 && { confirmFrequency: data.confirmFrequency }) })
  if (turn) {
    const time = new Date(at).toLocaleString('zh-CN', { hour12: false })
    delete turn.proposal
    turn.end = now
    turn.text = '已创建定时任务 · ' + timingLabel(repeat, seconds) + ' · 首次 ' + time + '\n' + prompt
    updateHistory(b)
  }
}
export function unschedule(state, taskId, now, jobs) {
  const index = state.tasks.findIndex(t => t.id === taskId)
  check(index >= 0, '未找到指定任务。')
  const [task] = state.tasks.splice(index, 1)
  const b = findBot(state, task.botId)
  if (b.active === taskId) finish(state, b, errors.cancelled, undefined, now, undefined, jobs?.get(b.id)?.activity)
}

export function recover(state, now, jobs) {
  let changed = false
  for (const b of state.bots) if (b.active) { finish(state, b, errors.interrupted, undefined, now, undefined, jobs?.get(b.id)?.activity); changed = true }
  for (const p of state.profiles) {
    if (p.summarizing) { delete p.summarizing; p.error = errors.interrupted; changed = true }
    if (p.due <= now) { p.due = now + interval; changed = true }
  }
  for (const task of state.tasks) {
    if (!task.done && task.at <= now) { advance(task, now); task.error = errors.missed; changed = true }
  }
  return changed
}

// Keep complete turns together. Failed/interrupted prompts remain visible but never enter a model's context.
function updateHistory(b) {
  b.historyId = randomUUID()
  let count = 0, size = 0
  for (let i = b.turns.length - 1; i >= 0; --i) {
    const t = b.turns[i]
    count += t.seq ? 2 : 1
    size += t.prompt.length + (t.text?.length || 0)
    if (count > 80 || size > 96000) { b.turns.splice(0, i + 1); break }
  }
}
function context(source, after, scope) {
  const summary = Array.isArray(source), entries = []
  const eligible = t => t.seq > after && !t.local && t.scope === scope
  const rows = summary ? source.flatMap(b => b.turns.filter(eligible).map(t => ({ t, name: b.name })))
    .sort((a, b) => b.t.seq - a.t.seq) : source.turns
  let size = 0
  for (let i = 0; i < rows.length && entries.length < (summary ? 512 : 40); i++) {
    const t = summary ? rows[i].t : rows[rows.length - 1 - i]
    if (!summary && !eligible(t)) continue
    size += t.prompt.length + t.text.length
    if (size > (summary ? 64000 : 16000)) break
    const who = summary ? { name: rows[i].name } : undefined
    entries.push({ ...who, role: 'assistant', text: t.text }, { ...who, role: 'user', text: t.prompt })
  }
  return entries.reverse()
}
export function ask(state, b, prompt, now, task, attachments = []) {
  if (attachments.length && typeof prompt === 'string' && !prompt.trim()) prompt = '请分析所附资料。'
  check(validPrompt(prompt), '请输入 1 至 4000 个字符。')
  check(!b.active, '该管家正在回复，请勿重复发送。')
  let expiresAt
  if (task) {
    // 旧每小时只看最近一期。固定间隔不追发，原定时间后最多等半期且不超过五分钟。
    const due = task.repeat === 'hourly' ? now - (now - task.at) % hour : task.at
    expiresAt = due + (task.repeat === 'interval' ? Math.min(300000, task.seconds * 500) : 300000)
    advance(task, now)
    if (now > expiresAt) { task.error = errors.missed; return }
    delete task.error
    if (!b.modelId) { task.error = errors.selection; return }
  }
  const { soul, experience, trivia, cutoff } = getProfile(state, b)
  const source = !task && (b.link ?? b.source)
  const scope = source ? `${source.id}:${source.createdAt}` : undefined
  const history = context(b, cutoff, scope)
  b.active = task?.id ?? 'ask'
  delete b.error
  prompt = prompt.trim()
  b.turns.push({ prompt, at: now, ...(scope && { scope }), ...(attachments.length && { files: attachments.map(({ type, name }) => ({ type, name })) }) })
  updateHistory(b)
  return { id: b.id, method: 'answer', ...(task && { expiresAt }), input: {
    modelId: b.modelId, name: b.name, soul, experience, trivia, history, attachments, prompt,
    ...(source && { source }),
    ...(task ? { scheduled: true } : { now }),
  } }
}
export function finish(state, b, error, text, now, proposal, activity) {
  const result = !error ? 'completed' : [errors.cancelled, errors.stopped].includes(error) ? 'cancelled' : 'failed'
  const turn = b.turns.at(-1), task = state.tasks.find(t => t.id === b.active)
  turn.activity = activity?.snapshot(result) ?? { result, revision: 0, models: 0, events: [], ms: Math.max(0, (now ?? turn.at) - turn.at) }
  delete b.active
  if (task?.repeat === 'interval' && task.at <= now) advance(task, now)
  if (error) {
    if (task) task.error = error
    b.error = error
    return updateHistory(b)
  }
  if (task?.done) state.tasks.splice(state.tasks.indexOf(task), 1)
  if (!task && proposal !== undefined) {
    const candidate = modelProposal(proposal, now)
    if (candidate) {
      turn.proposal = candidate
      text = '请核对以下提醒，确认后才会创建。'
    } else text = '模型给出的提醒内容、时间或周期无效，未生成确认卡。请补充未来的有效时间和事项，或点「定时提醒」手动填写。'
    turn.local = true
  }
  Object.assign(turn, { seq: ++state.seq, text, end: now })
  updateHistory(b)
  // 会话专属问答可能引用来源正文，不得进入其他身份可见的组记忆。
  if (!turn.local && !b.source && !turn.scope) getProfile(state, b).due ??= now + interval
}
export function summarize(state, p) {
  const members = state.bots.filter(b => b.profileId === p.id && !b.source)
  const { modelId, name } = members.find(b => !b.parentId)
  if (!modelId) { p.error = errors.selection; delete p.due; return }
  const entries = context(members, p.seen)
  p.seen = state.seq
  delete p.due
  if (!entries.length) return
  p.summarizing = true
  delete p.error
  return { id: p.id, method: 'summarize', input: { modelId, name, experience: p.experience, trivia: p.trivia, entries } }
}
