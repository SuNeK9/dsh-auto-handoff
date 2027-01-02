// 纯自动续接逻辑。只消费事件流和模型目录接口，不依赖 Cordis 或其他插件模块。
export const automationDefaults = Object.freeze({ tokenLimit: 230000, stepLimit: 95 })
export const initialAutomation = Object.freeze({ mode: 'resume', provider: 'm', model: 'group/free', ...automationDefaults })
export const isAstra = name => typeof name === 'string' && /(?:^|\D)6\.3(?!\d)/.test(name) && /astra/i.test(name)
// 续接资格只看 6.3 Astra；下列限制只用于自动续接的摘要路由。
// 先匹配原词保留任意大小写，再拆驼峰；不把 neonatal、neonova 等普通型号当作 Neon。
const neonWord = /(?:^|[^a-z])neon(?:high|medium|mid|low)?(?![a-z])/i
export function isNeon(name) {
  if (typeof name !== 'string') return false
  const text = name.normalize('NFKC')
  return /neon/i.test(text) && (neonWord.test(text) || neonWord.test(text.replace(/[a-z](?=[A-Z])|[A-Z](?=[A-Z][a-z])/g, '$& ')))
}
export const isResumeModelBlocked = name => isAstra(name) || isNeon(name)

export async function resumeModels(llm) {
  if (!llm?.listProviders) return []
  const lists = await Promise.allSettled(llm.listProviders().map(async ({ id: provider }) => {
    const models = []
    for (const { provider: owner, id, name, inputModalities } of await llm.listModels(provider)) {
      if (owner !== provider || !id || inputModalities && !inputModalities.includes('text') ||
          isResumeModelBlocked(id) || name !== id && isResumeModelBlocked(name)) continue
      models.push({ provider, model: id, name: name || id })
    }
    return models
  }))
  return lists.flatMap(row => row.status === 'fulfilled' ? row.value : [])
}

// 当前段只以成功落地的自动续接替换为界，和续接基准、分界线共用同一判定。
export const marker = '【自动续接 · 工作摘要】\n'
export function checkpointId(e) {
  if (e.type !== 'user/message' || e.surfaceOp?.op !== 'replace') return
  const { source, content } = e.data
  if (source?.kind === 'compact-checkpoint' && source.sourceCommandId === undefined &&
      typeof source.compactionId === 'string' && source.compactionId &&
      content?.some(block => block.type === 'text' && block.text === marker)) return source.compactionId
}

// 只追加本分支的累计统计。续接只移动基准，不改会话轮次、步数或历史。
// 重启时从同一份事件流恢复基准和段键，失败、取消及仅生成摘要都不移动基准。
export function createProgress() {
  const progress = new WeakMap()
  return session => {
    let state = progress.get(session)
    const floor = session.inheritedEventCount ?? 0, end = session.seq
    if (!state || state.floor !== floor || state.next > end) {
      state = { floor, next: floor, totalSteps: 0, turns: 0, baseSteps: 0, segment: null, boundaries: [],
        get steps() { return this.totalSteps - this.baseSteps } }
      progress.set(session, state)
    }
    while (state.next < end) {
      const e = session.eventAt(state.next++)
      if (e.type === 'step/end') {
        state.totalSteps++
        if (state.lastTurn !== e.data.turn) state.turns++
        state.lastTurn = e.data.turn
      }
      if (e.type !== 'user/message') continue
      const id = checkpointId(e)
      if (id) {
        state.boundaries.push(id)
        state.baseSteps = state.totalSteps
        state.segment = `session-${id}`
      }
    }
    return state
  }
}

// 同一显示面只追加时，复用已读前缀的计数。三代宿主在任意区间被替换时都会
// 推进 replaceGeneration；位置和长度不变的单条替换也要重数。仅存数字，不保留消息。
const visiblePrefixes = new WeakMap()
export function shouldResume(session, { tokens, steps }, { tokenLimit, stepLimit }) {
  const surface = session.surface, { nodes } = surface
  // 步数或上下文已达线时只需确认有可压缩记录，不必统计整段。
  if (tokens >= tokenLimit || steps >= stepLimit) {
    for (let i = 0; i < nodes.length; i++) {
      const event = session.eventAt(nodes[i])
      if (event.type !== 'system/message' && event.data.source?.kind !== 'compact-checkpoint') return true
    }
    return false
  }
  if (nodes.length < stepLimit) return false
  // 继承消息也占待发送上限，与实际完成步数分别判断。设置变化可直接复用前缀。
  const generation = surface.replaceGeneration
  let prefix = visiblePrefixes.get(surface)
  if (!prefix || prefix.generation !== generation || prefix.next > nodes.length) {
    prefix = { generation, next: 0, replies: 0 }
    if (Number.isSafeInteger(generation)) visiblePrefixes.set(surface, prefix)
  }
  while (prefix.replies < stepLimit && prefix.replies + nodes.length - prefix.next >= stepLimit) {
    const event = session.eventAt(nodes[prefix.next])
    if (event.type === 'assistant/message') prefix.replies++
    prefix.next++
  }
  return prefix.replies >= stepLimit
}
