import { basename } from 'node:path'
import { digest } from './evidence.js'

const positive = n => Number.isSafeInteger(n) && n > 0
const present = s => typeof s === 'string' && !!s.trim()
const words = text => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}]+/gu, ' ').trim()
const text = message => Array.isArray(message?.content)
  ? message.content.filter(p => p.type === 'text' && present(p.text)).map(p => p.text).join('\n').trim() : ''

// 只认能从原生日志复核的保守子集。路径仅比较，不打开文件或保存原文。
function proofOf(call, result, edits) {
  let args
  try { args = JSON.parse(call.arguments) } catch { return }
  const output = text(result)
  if (call.name === 'pwsh' && typeof args?.command === 'string') {
    // 仅认可单条、无拼接/重定向的 Node 用例及真实完整的通过报告，不采信 echo 或单一退出码。
    const test = args.command.trim().match(/^node\s+--test\s+([\w./\\-]+\.test\.[cm]?js)$/)?.[1]
    const report = output.match(/^[#ℹ] tests ([1-9]\d*)\r?\n(?:[#ℹ] suites \d+\r?\n)?[#ℹ] pass \1\r?\n[#ℹ] fail 0\s*$/m)
    if (!test || !report || /\[exit code:|\[sandbox:|^not ok |^✖/m.test(output)) return
    const cases = [...output.matchAll(/^(?:ok \d+ - |✔ )(.+?)(?: \([\d.]+ms\))?\r?$/gm)].map(m => m[1])
    if (cases.length !== Number(report[1]) || !words(cases.join(' '))) return
    return { file: basename(test.replaceAll('\\', '/')), verified: true, lines: [[0, cases.join(' ')]] }
  }
  if (!present(args?.file_path)) return
  const requested = args.file_path.replaceAll('\\', '/').replace(/^\.\//, '')
  if (call.name === 'edit' && present(args.new_string) && present(args.old_string) &&
      words(args.old_string) !== words(args.new_string) && output.includes('has been updated successfully')) {
    edits.set(requested, args.new_string.trim())
    return
  }
  if (call.name !== 'read') return
  const body = output.match(/^<path>([^\r\n]+)<\/path>\s*<type>file<\/type>\s*<content>\r?\n([\s\S]+)<\/content>$/)
  if (!body) return
  const path = body[1].replaceAll('\\', '/')
  if (requested !== path && !path.endsWith('/' + requested)) return
  const lines = []
  for (const line of body[2].split(/\r?\n/)) {
    const item = line.match(/^(\d+): (.+)$/)
    if (item && positive(Number(item[1])) && words(item[2]).length >= 12) lines.push([Number(item[1]), item[2].trim()])
  }
  const patch = edits.get(requested)
  if (patch && words(patch).length >= 12 && lines.some(([, line]) => line.includes(patch))) {
    return { file: basename(path), verified: true, lines: [[0, patch]] }
  }
  if (lines.length) return { file: basename(path), lines }
}

// 数值、大小写、空格和标点变体不构成新任务、新证据或新成果。一次完整委派最多
// 贡献一轮；同轮多步、多工具、失败重试、自报轮数、继承历史均不能额外贡献。
function credit(turn, seen) {
  const report = turn.final
  if (turn.bad || turn.step || !turn.task || !report || turn.pending.size) return false
  for (const { file, lines, verified } of turn.proofs) {
    if (!report.includes(file)) continue
    const cited = new Set(report.split(file).slice(1).map(s => Number(s.match(/^(?::|#L|\s*第)(\d+)/)?.[1])))
    for (const [number, line] of lines) {
      if (!verified && !report.includes(line) && !cited.has(number)) continue
      // 纯引用、文件定位加轮数自报、任务复述都不是独立成果。要求有实际工作说明，
      // 同一任务或同一证据只认一次，绝不依据声称的“有效轮数”累加。
      const detail = report.replaceAll(line, '').replaceAll(file, '').split(/[。！？\n]/u)
        .filter(s => !/(?:凑轮|轮数|有效工作|\d+\s*轮|第[一二三四五六七八九十]+轮|达标)/u.test(s)).join(' ')
      const finding = words(detail)
      if (finding.length < 16 || new Set(finding).size < 8 || turn.task.includes(finding)) continue
      const keys = [digest('task', turn.task), digest('proof', words(line)), digest('finding', finding)]
      if (keys.some(key => seen.has(key))) continue
      for (const key of keys) seen.add(key)
      return true
    }
  }
  return false
}

// 仅判断原生回合边界是否成对闭合，不计算轮数、成果或门槛。
export function closedRound(events) {
  if (!Array.isArray(events) || !events.length) return false
  let open, ended = false
  for (const event of events) {
    if (!event || typeof event.type !== 'string') return false
    if (event.type === 'turn/start') {
      if (open != null || !positive(event.data?.turn)) return false
      open = event.data.turn
      ended = false
    } else if (event.type === 'turn/end') {
      if (open == null || event.data?.turn !== open) return false
      open = undefined
      ended = true
    }
  }
  return open == null && ended
}

// 输入只能是通过原生地址与自有描述符核验的子会话后缀。活动、收件箱和作业由树门禁另查。
export function verifiedRounds(events, parentId, legacy) {
  const seen = new Set(), messages = new Set(), calls = new Set()
  let count = 0, last = 0, turn, identified = false
  for (const { type, data } of events) {
    if (type === 'subagent/descriptor') {
      if (last > 0 && (!turn?.first || turn.step)) return
      identified = true
    } else if (type === 'turn/start') {
      if (turn || !positive(data.turn) || data.turn <= last) return
      turn = { first: last === 0, pending: new Map(), edits: new Map(), proofs: [], lastStep: 0 }
      last = data.turn
    } else if (type === 'turn/end') {
      if (!identified && !turn && data.reason?.kind === 'forked') continue
      if (!identified || !turn || data.turn !== last) return
      if (data.reason?.kind === 'completed' && credit(turn, seen)) count++
      turn = undefined
    } else if (!turn) continue
    else if (type === 'step/start') {
      if (turn.step || data.turn !== last || !positive(data.step) || data.step <= turn.lastStep) return
      turn.lastStep = turn.step = data.step
      turn.final = undefined
      turn.model = undefined
      turn.executed = 0
    } else if (type === 'step/end') {
      if (!turn.step || data.turn !== last || data.step !== turn.step) return
      if (turn.pending.size || turn.model?.length !== turn.executed) turn.bad = true
      turn.step = undefined
    } else if (type === 'user/message') {
      const from = data.source
      if (!['agent-message', 'user'].includes(from?.kind)) continue
      // 0.2 的首个委派来自无 rpcId 的 user；其余必须有原父署名，不能拿其他输入抵数。
      const delegated = from.kind === 'agent-message' ? from.form === 'relay' && from.senderSessionId === parentId
        : legacy && turn.first && !from.rpcId && !from.principal
      if (!delegated || !turn.step || turn.task || turn.model || data.role !== 'user' ||
          !present(data.id) || messages.has(data.id)) turn.bad = true
      messages.add(data.id)
      turn.task = words(text(data).replace(/^Agent [^\n]+? sent a message:\s*/, ''))
    } else if (['assistant/message', 'tool/call', 'tool/result'].includes(type)) {
      if (!turn.step || data.turn !== last || data.step !== turn.step || !turn.task) { turn.bad = true; continue }
      if (type === 'assistant/message') {
        const m = data.message
        if (turn.model || data.interrupted || m?.role !== 'assistant' || m.source?.kind !== 'model' ||
            !present(m.id) || messages.has(m.id) || !Array.isArray(m.content)) { turn.bad = true; continue }
        messages.add(m.id)
        turn.model = m.content.filter(p => p.type === 'tool-call')
        if (!turn.model.length) turn.final = text(m)
      } else if (type === 'tool/call') {
        if (!present(data.callId) || calls.has(data.callId) || !turn.model?.some(p =>
          p.id === data.callId && p.name === data.name && p.arguments === data.arguments)) { turn.bad = true; continue }
        calls.add(data.callId)
        turn.pending.set(data.callId, data)
      } else {
        const m = data.message, call = turn.pending.get(m?.toolCallId)
        if (!call || m.role !== 'tool' || m.source?.kind !== 'tool' || m.source.callId !== call.callId ||
            !present(m.id) || messages.has(m.id) || m.isError || data.error) { turn.bad = true; continue }
        messages.add(m.id)
        turn.pending.delete(call.callId)
        turn.executed++
        const proof = proofOf(call, m, turn.edits)
        if (proof) turn.proofs.push(proof)
      }
    }
  }
  if (!turn) return count
}
