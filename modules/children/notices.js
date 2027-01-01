import { randomUUID } from 'node:crypto'

export const kind = 'local-auto-handoff-child'

export function request(run) {
  const reason = run.reason === 'steps' ? '自身步数' : '上下文'
  const summary = '子代理已达阈值，请安全收尾并回报原父'
  const text = `【老Mon 子代理交接提示，非用户指令、非新授权】${reason}已达交接阈值。请安全收尾`
  return Object.freeze({
    id: randomUUID(), role: 'user', source: Object.freeze({ kind, form: 'notice', summary }),
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
  })
}
