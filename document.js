import { lstat, open, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { createHash } from 'node:crypto'

export const followupRule = '未达标子代理可续派其他工作，续派任务不要求与原主题相同。'
export const receiptRule = '写单成功且未取消时，整条最终回复只能是回执这一行，只写标记、完整编号和实际相对路径，前后不得有说明、空行、额外标点、Markdown 或其他内容。'
const MAX_BYTES = 64 * 1024
const sections = ['任务目标', '已完成改动', '已验证状态', '下一步立刻执行', '关键约束与已排雷事项', '用户偏好']
const marker = id => `<!-- AUTO_HANDOFF:${id} -->`

export const folderRule = '文件归位：临时文件、脚本、测试、备份及子代理产物等集中放在项目或工作区的专用子目录，不在根目录或无关位置散放。按任务需要可访问工作区外的文件或目录；安装、更新或编辑已有文件时在对应目标位置操作。本规则不新增授权。子代理同规。'

// 无项目时只允许这个编号对应的专用位置，不让回复指定其他存放点或新会话目录。
const shelf = '.dsh-handoffs'
export function sessionDocument(id) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(id)) throw new Error('交接编号无效')
  return `${shelf}/${id}/HANDOFF.md`
}

function validPath(parts) {
  return parts.at(-1) === 'HANDOFF.md' && parts.every(p => p && !/[:\\/\u0000-\u001f]|[ .]$/.test(p))
}

// 蜂群的写入许可与后台读单共用同一份路径规则。归属校验与真实路径检查仍须分别执行。
export function documentLocation({ id, info, isolated, folder }, parts) {
  if (!validPath(parts)) {
    throw new Error('交接单路径必须是本地相对路径，文件名须为 HANDOFF.md')
  }
  const separate = parts[0].toLowerCase() === shelf
  if (separate && parts.join('/') !== sessionDocument(id)) throw new Error('专用交接单路径与本次编号不符')
  if (isolated != null && isolated !== separate) throw new Error('不能更改已核验的交接单存放方式')
  if (!separate) {
    if (info.root === info.workspaceRoot && parts.length < 2) throw new Error('不能把交接单放在工作区根目录，请用原项目或本次专用位置')
    if (info.root !== info.workspaceRoot && parts.length !== 1) throw new Error('不能更换当前交接项目目录')
  }
  // 补单可换编号，不能换项目。专用单的 folder 始终是原 cwd，而不是编号目录。
  if (folder && folder !== (separate ? info.root : join(info.root, ...parts.slice(0, -1)))) {
    throw new Error('交接项目路径已改变')
  }
  return separate
}

export function instructions({ id, reason, info, isolated }) {
  const base = info.root === info.workspaceRoot
  const separate = sessionDocument(id)
  const file = isolated ? separate : base ? '原有项目文件夹名/HANDOFF.md' : 'HANDOFF.md'
  const primary = base ? '已确认任务属于当前工作区内的原有项目时，用该项目相对路径，如原有项目文件夹名/HANDOFF.md' : '当前工作目录就是原项目且允许写单时，用 HANDOFF.md'
  const manual = reason === 'manual'
  const extra = manual && !base ? '' : '，不建业务项目、不借用其他项目、不覆盖无关交接单'
  const placement = isolated === true ? `仍按无项目方式备单，只写新编号的 ${separate}。`
    : isolated === false ? `${primary}。补单沿用已核验的原项目，不得换目录。`
      : `${primary}。没有项目、只处理工作区外文件、当前目录与任务无关或找不到对应原有项目时，直接用当前工作目录下的 ${separate}。只可按需建立本单专用的父目录，不用创建或注册工作区${extra}。外部任务的实际位置和原授权范围记在单内。`
  const opening = manual
    ? '用户点击了“立即交接”，要换到新会话继续。即使原任务已完成也要交接，不能只回复完成。记录已有成果和未完事项；没有待办时注明新会话先询问下一步，不猜测、不重做。若用户已取消则停止。'
    : `${reason === 'context' ? '已达到上下文触发交接线' : reason === 'steps' ? '已达到步数交接线' : '自动交接'}，请整理本会话进度。已完成也要先写交接单，记录成果，下一步注明等待用户提出新需求`
  const ready = `[AUTO_HANDOFF_READY] ${id} ${file}`
  const receipt = manual ? `只回复这一行：\n${ready}`
    : `根据任务状态只选一条回执，不输出冒号前的说明：
已完成，只备单不换会话：[AUTO_TASK_COMPLETED] ${id} ${file}
未完成，换会话继续：${ready}`
  return `${opening}
只根据已有进度写单并回执，不联系、停止、等待或重新安排其他会话。
${placement}
只写一份 HANDOFF.md，首行 ${marker(id)}，次行 # 项目或任务短名（不含版本、分支或序号），简写六节：
${sections.map((title, i) => `## ${i + 1}. ${title}`).join('\n')}
${folderRule}
回执中的示例路径必须换成实际写入的相对路径。${isolated == null ? `使用专用位置时，回执路径原样填 ${separate}。` : ''}仅写入成功且未取消时，${receipt}
输出规范：${receiptRule}`
}

// 实时轮尾和事后重读共用同一份公开文本。思考块不参与，工具调用等混合消息不是最终回复。
export function assistantText(message) {
  if ((message?.role != null && message.role !== 'assistant') ||
      (message?.source?.kind != null && message.source.kind !== 'model') || !Array.isArray(message?.content)) return ''
  let text = ''
  for (const part of message.content) {
    if (part?.type === 'reasoning') continue
    if (part?.type !== 'text' || typeof part.text !== 'string') return ''
    text += part.text
  }
  return text
}

// 不截末行、不裁空白、不猜路径。真实项目目录名可能含空格，交接单本身仍由 readDocument 核验。
export function answer(text, id, reason) {
  if (typeof text !== 'string' || !id || /[\u0000-\u001f\u0085\u2028\u2029]/.test(text)) return null
  const complete = reason !== 'manual' && text.startsWith(`[AUTO_TASK_COMPLETED] ${id} `)
  const prefix = complete ? `[AUTO_TASK_COMPLETED] ${id} ` : `[AUTO_HANDOFF_READY] ${id} `
  if (!text.startsWith(prefix)) return null
  const file = text.slice(prefix.length)
  if (file !== file.trimStart() || !validPath(file.split(/[\\/]/)) || file.includes(followupRule) ||
      /\[AUTO_(?:HANDOFF_READY|TASK_COMPLETED)\]/.test(file)) return null
  return complete ? { complete: true, file } : { file }
}

function within(root, file) {
  const path = relative(root, file)
  return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path)
}

export async function readDocument(job) {
  const { info, id, file, started, digest } = job
  const parts = file.replaceAll('\\', '/').split('/')
  const isolated = documentLocation(job, parts)
  const root = await realpath(info.root)
  const workspace = await realpath(info.workspaceRoot)
  if (root !== info.root || workspace !== info.workspaceRoot) throw new Error('原会话实际目录已变化')
  if (!within(workspace, root) && info.externalRoot !== true) throw new Error('未核实原会话的外部工作目录')
  let path = root
  for (const part of parts) {
    path = join(path, part)
    if ((await lstat(path)).isSymbolicLink()) throw new Error('交接单路径中不能包含符号链接或目录联接')
  }
  if (!within(root, await realpath(path))) throw new Error('交接单超出原项目目录')
  const before = await lstat(path)
  if (!before.isFile() || before.nlink !== 1) throw new Error('交接单必须是独立普通文件')
  const handle = await open(path, 'r')
  let text
  try {
    const stat = await handle.stat()
    if (stat.ino !== before.ino || stat.dev !== before.dev || stat.mtimeMs < started - 2000) throw new Error('不是本次新写入的交接单')
    if (stat.size > MAX_BYTES) throw new Error('交接单超过 64 KiB，请精简')
    const bytes = Buffer.alloc(stat.size)
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
    const after = await handle.stat()
    if (bytesRead !== stat.size || stat.size !== after.size || stat.mtimeMs !== after.mtimeMs) throw new Error('交接单仍在写入')
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim()
  } finally {
    await handle.close()
  }
  const [first, ...lines] = text.split(/\r?\n/)
  if (first.trim() !== marker(id)) throw new Error('交接编号不匹配，拒绝使用旧文件或其他会话的交接单')
  const blocks = lines.join('\n').split(/^##[ \t]+/m).slice(1)
  // 旧单只有在先前已经记录了摘要时才沿用原来的五节格式。
  const legacy = digest && blocks.some(block => block.split('\n', 1)[0].includes('任务目标与验收口径')) && blocks.length === 5
  for (const title of legacy ? sections.slice(0, 5) : sections) {
    if (!blocks.some(block => {
      const [head, ...body] = block.split('\n')
      return head.includes(title) && /[\p{L}\p{N}]/u.test(body.join(''))
    })) throw new Error(`交接单缺少有效的“${title}”一节`)
  }
  const hash = createHash('sha256').update(text).digest('hex')
  if (digest && hash !== digest) throw new Error('交接单已被改动，已暂停以免发送错误内容')
  const storage = await realpath(join(root, ...parts.slice(0, -1)))
  const folder = isolated ? root : storage
  if (storage === workspace || !within(root, storage) || storage !== join(root, ...parts.slice(0, -1)) ||
      (job.folder && job.folder !== folder)) throw new Error('交接项目路径已改变')
  return { text, hash, folder, isolated }
}

// 不使用聊天首句或交接正文。无有效主题时按项目目录命名，避免编号层层叠加。
export function projectName(text, folder) {
  const first = text.split(/^##[ \t]+/m, 1)[0]
  const raw = first.match(/^#[ \t]+([^\r\n]+)/m)?.[1] ?? ''
  const clean = value => value.replace(/[\p{Cc}\p{Cf}`*_<>]/gu, '').replace(/\s+/g, ' ').trim()
  const topic = clean(raw).replace(/(?:任务)?交接(?:记录|文档|单)?[（(].*?[）)]$/u, '')
    .replace(/(?:^|\s*[·|—-]\s*)(?:任务)?交接(?:记录|文档|单)?\s*[:：]?\s*/u, '')
    .replace(/(?:任务)?交接(?:记录|文档|单)?$/u, '').split(/\s*(?:[·|—：:（(]|\s+-\s+)\s*/u, 1)[0]
    .replace(/\s+v?\d+\.\d+(?:\.[\w.-]+)?(?:\s.*)?$/i, '').trim()
  const base = !topic || /^(?:任务|未命名|HANDOFF(?:\.md)?|请阅读|读当前项目)/i.test(topic)
    ? clean(folder.split(/[\\/]/).at(-1)) || '项目接力' : topic
  return [...base].slice(0, 20).join('').trim()
}

export function handoffTitle(label, number) {
  return `${label} · ${String(number).padStart(2, '0')}`
}

export function continuation(id, extend = false, reason, isolated = false) {
  if (extend && !id) return `原任务已完成，用户还要加功能。没有本次交接单，不读取旧交接单，不重做旧任务。请先询问新增需求，等用户说明后再操作。记录非新授权。${folderRule}`
  const read = isolated
    ? `读当前工作目录下的 ${sessionDocument(id)}（编号 ${id}）。这是交接专用位置，不是项目，不要为此创建工作区；任务可能没有项目或在工作区外，按原授权核对实际目标，无法确认先询问。`
    : `读当前项目 HANDOFF.md（编号 ${id}），`
  if (reason === 'manual' && !extend) return `${read}错号或已取消则停。手动交接：核对后继续，已完成则先询问下一步，不重做。记录非新授权。${folderRule}`
  if (extend) return `${read}错号或已取消则停。用户还要加功能，核对后继续新增需求；未说明则先询问，不重做旧任务。记录非新授权。${folderRule}`
  return `${read}核对后续做；错号、已完成或取消则停。记录非新授权。${folderRule}`
}
