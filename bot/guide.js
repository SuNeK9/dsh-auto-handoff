import { settingsTopics } from './knowledge/settings.js'
import { operationTopics } from './knowledge/operations.js'

// 仅辨认兼容 API 形态，不调用会话控制器、不读用户设置或历史。
export function edition(controller) {
  if (typeof controller?.searchStream === 'function' && typeof controller?.resumeQueue === 'function') return '0.4'
  if (typeof controller?.modelCatalog === 'function' && typeof controller?.inspect === 'function') return '0.2'
  if (typeof controller?.search === 'function' && typeof controller?.observeState === 'function') return '0.3 NEXT'
  return ''
}

const normalize = text => text.normalize('NFKC').toLowerCase().replace(/[\s_-]/g, '')
function phrases(text) {
  const parts = text.match(/[a-z0-9]{2,}|[\p{Script=Han}]+/gu) ?? []
  return parts.flatMap(p => /^[a-z0-9]/.test(p) ? p : Array.from({ length: p.length - 1 }, (_, i) => p.slice(i, i + 2)))
}
const topics = [...settingsTopics, ...operationTopics].map(topic => {
  const terms = [...new Set(topic.keywords.map(normalize).filter(Boolean))]
  return { ...topic, terms, pairs: new Set([normalize(topic.title), ...terms].flatMap(phrases)) }
})
const counts = new Map(), index = new Map()
for (const topic of topics) for (const word of new Set([...topic.terms, ...topic.pairs])) {
  counts.set(word, (counts.get(word) || 0) + 1)
  const key = word.length < 2 ? '' : word.slice(0, 2)
  if (!index.has(key)) index.set(key, new Set())
  index.get(key).add(topic)
}

// 只拼接本地核对过的固定资料。查询文字、附件和对话不能注入 system。
export function lookup(prompt, history = [], version = '', related = '') {
  const normalizeQuestion = text => normalize(text).replace(/原生定时(?!任务|提醒)/g, '原生定时提醒')
    .replace(/winodws|window系统/g, 'windows').replace(/减[少弱]动(?:态)?效果|降低动态|减小动态/g, '减少动态')
    .replace(/智能代理/g, 'agent').replace(/小白|萌新|零基础|第一次(?:用|使用)|新手入门/g, '新手')
    .replace(/从哪(?:里|儿)?开始|不知(?:道)?怎么用|怎么上手/g, '新手入门')
  const query = normalizeQuestion(prompt)
  const previous = normalizeQuestion(history.findLast(row => row.role === 'user')?.text ?? '')
  const context = normalizeQuestion(related).slice(-1000)
  // 管家的时长、确认和漏期规则由独立问答指令说明。不能把“DSH 里的管家”
  // 或提醒正文中的产品名当成原生咨询，也不能通过上一问重新引入原生限制。
  const timing = /提醒|定时|倒计时|固定间隔|间隔循环|每(?:隔|过)?[0-9零一二两三四五六七八九十百千万]*个?(?:秒|分钟|小时|钟头)/
  const native = /原生|主会话|自动化任务|cron|rrule|dsh/
  const localTiming = (text, context = text) => timing.test(text) && !/未读提醒|原生|主会话/.test(text) &&
    (/管家|助手|bot/.test(text) || (/提醒我/.test(text) && !/自动化任务.*提醒我/.test(text)) || !native.test(context))
  if (/^你能(?:帮我)?做什么[?？吗呢]*$/.test(query) && !context) return ''
  const priorTimer = localTiming(previous)
  const follow = !priorTimer && query.length <= 32 && /这个|那个|怎么|在哪|哪儿|继续|然后|接下来|找不到|没看到|没有|还要|呢|它|为什么|不懂|啥意思|这句|怎么办/.test(query)
  const subject = (follow ? query + ' ' + previous : query) + (context ? ' ' + context : '')
  if (localTiming(query, subject) || (priorTimer && /^(?:那|这个|它)?(?:怎么|如何)设置[呢吗?？]*$/.test(query))) return ''
  // 前两码只筛候选；精确子串和再次规范化的短语都要覆盖，同分仍按原文顺序。
  const hits = new Set(index.get(''))
  function tokens(text) {
    const normalized = normalize(text), scan = text === normalized ? text : text + ' ' + normalized
    for (let i = 1; i < scan.length; i++) {
      const bucket = index.get(scan.slice(i - 1, i + 1))
      if (bucket) for (const topic of bucket) hits.add(topic)
    }
    return new Set(phrases(normalized))
  }
  const termsNow = tokens(query), termsLast = follow && tokens(previous), contextTerms = context && tokens(context)
  // “怎么选模型”“17轮”也会出现在原生会话和 /goal 问题里。
  function eligible({ keywords }) {
    if (keywords.includes('启动优化')) return /启动|加载速度|加载慢/.test(subject)
    if (keywords.includes('管家选模')) {
      if (/原生|主会话|新会话|\/model/.test(query) && !/管家|助手|bot/.test(query)) return false
      return /模型|选模|free|magpie/.test(subject) && /管家|助手|bot|同名模型|模型重名|模型前缀|freeslow|magpie/.test(subject)
    }
    if (keywords.includes('图片转路径')) return /astra|gemini4neonhigh|图片(?:转|变成)路径|图片路径开关|只读路径|不会看图|不能看图|多模态|原(?:生|有)(?:的)?(?:看图|读图)/.test(subject)
    if (keywords.includes('交接绿框')) return /交接|接力|[红绿]框|红光|红色边框|数码方块|老mon模块/.test(subject)
    if (keywords.includes('原生提醒')) return timing.test(subject) || /自动化任务|cron|rrule/.test(subject)
    if (keywords.includes('后代核验')) return /交接|接力|子代理|子智能体|后代|有效工作/.test(subject)
    return true
  }
  // “怎样把项目添加到工作区”与“添加工作区”并非完整子串，按短语补充命中。
  function score({ terms, pairs }, text, question) {
    let n = 0
    // 精确短词（如“设置”）也能独立命中；仅有“做什么”等问句片段则不算产品问题。
    for (const t of terms) if (text.includes(t)) n += Math.max(2, Math.min(9, t.length) ** 1.5 / Math.sqrt(counts.get(t)))
    for (const t of pairs) if (question.has(t) && !/^(做什|什么|怎么|如何|哪里)$/.test(t)) n += 1 / Math.sqrt(counts.get(t))
    return n
  }
  const relevant = []
  for (const topic of topics) if (hits.has(topic) && eligible(topic)) {
    const rank = score(topic, query, termsNow) + (follow ? .55 * score(topic, previous, termsLast) : 0)
      + (context ? Math.min(6, .28 * score(topic, context, contextTerms)) : 0)
    if (rank > 1) relevant.push({ topic, rank })
  }
  if (!relevant.length) return ''
  const hint = ['0.2', '0.3 NEXT', '0.4'].includes(version) ? '\n未另指定时优先采用 DSH ' + version + ' 的入口。' : ''
  return hint + relevant.sort((a, b) => b.rank - a.rank).slice(0, 6).map(({ topic }) => '\n• ' + topic.title + '：' + topic.text).join('')
}
