// 完整版与独立版使用各自的正式 Release。设置保存在 DSH 的 KV 中，不随发行文件替换。
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateRaw } from 'node:zlib'
import { promisify } from 'node:util'
const inflate = promisify(inflateRaw)

const repository = 'SuNeK9/pirten-dsh-auto-handoff'
const channels = new Map([['@local/dsh-auto-handoff', 'v'], ['@local/dsh-auto-resume', 'resume-v']])
const versionPattern = /^\d+\.\d+\.\d+$/
const meta = dir => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
const digest = data => createHash('sha256').update(data).digest('hex')
const invalid = () => { throw new Error('更新包与正式发行信息不符') }

function newer(a, b) {
  const left = a.split('.').map(Number), right = b.split('.').map(Number)
  return (left[0] - right[0] || left[1] - right[1] || left[2] - right[2]) > 0
}

export function selectRelease(releases, name) {
  const prefix = channels.get(name)
  if (!prefix || !Array.isArray(releases)) invalid()
  let best
  for (const item of releases) {
    if (item.draft || item.prerelease || !item.tag_name?.startsWith(prefix)) continue
    const version = item.tag_name.slice(prefix.length)
    if (!versionPattern.test(version) || (best && !newer(version, best.version))) continue
    const filename = `${name.slice(7)}-${version}.zip`
    const asset = item.assets?.find(a => a.name === filename && a.state === 'uploaded')
    if (asset) best = { version, asset, url: `https://github.com/${repository}/releases/download/${item.tag_name}/${filename}` }
  }
  if (!best) throw new Error('暂未找到对应版本的正式安装包')
  return best
}

// 发布脚本用 .NET ZipArchive 生成单根目录、普通文件、Store/Deflate 的非 ZIP64 包。
// 从中央目录定位每个条目；只在核对过根目录和发行清单后写出文件，不运行外部解压程序。
async function unpack(zip, name, version) {
  const end = zip.length - 22, prefix = name.slice(7) + '/', files = new Map()
  if (end < 0 || zip.readUInt32LE(end) !== 0x06054b50) invalid()
  const count = zip.readUInt16LE(end + 10), start = zip.readUInt32LE(end + 16)
  let p = start
  for (let i = 0; i < count; i++) {
    if (p + 46 > end || zip.readUInt32LE(p) !== 0x02014b50) invalid()
    const method = zip.readUInt16LE(p + 10), size = zip.readUInt32LE(p + 20), length = zip.readUInt32LE(p + 24)
    const n = zip.readUInt16LE(p + 28), path = zip.toString('utf8', p + 46, p + 46 + n)
    const offset = zip.readUInt32LE(p + 42)
    if (!path.startsWith(prefix) || zip.readUInt32LE(offset) !== 0x04034b50) invalid()
    const key = path.slice(prefix.length)
    if (!/^(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)+$/.test(key) || files.has(key)) invalid()
    const data = offset + 30 + zip.readUInt16LE(offset + 26) + zip.readUInt16LE(offset + 28)
    if (data + size > start || ![0, 8].includes(method)) invalid()
    const raw = zip.subarray(data, data + size)
    const body = method === 8 ? await inflate(raw, { maxOutputLength: length || 1 }) : raw
    if (body.length !== length) invalid()
    files.set(key, body)
    p += 46 + n + zip.readUInt16LE(p + 30) + zip.readUInt16LE(p + 32)
  }
  if (p !== end || !files.has('package.json') || !files.has('index.js') || !files.has('client.js')) invalid()
  const info = JSON.parse(files.get('package.json').toString('utf8'))
  if (info.name !== name || info.version !== version || !Array.isArray(info.files) ||
      new Set(info.files.map(k => k.toLowerCase())).size !== files.size || !info.files.every(k => files.has(k))) invalid()
  return files
}

async function install(root, name, version, files) {
  const folder = await mkdtemp(join(root, '.mon-update-'))
  const changes = [], applied = []
  let clean = true
  try {
    // 各版本保留本机其他文件。临时文件和目标在同一卷，逐文件原子替换，版本号最后提交。
    for (const key of [...files.keys()].sort((a,b) => Number(a === 'package.json') - Number(b === 'package.json'))) {
      const target = join(root, key), data = files.get(key)
      let dir = root
      for (const part of key.split('/').slice(0, -1)) {
        dir = join(dir, part)
        await mkdir(dir).catch(e => { if (e.code !== 'EEXIST') throw e })
        if (!(await lstat(dir)).isDirectory()) invalid()
      }
      const old = await readFile(target).catch(e => { if (e.code !== 'ENOENT') throw e })
      if (old?.equals(data)) continue
      const temp = join(folder, `${changes.length}.new`), backup = join(folder, `${changes.length}.old`)
      await writeFile(temp, data)
      if (old) await writeFile(backup, old)
      changes.push({ target, temp, backup: old && backup })
    }
    const current = meta(root)
    if (current.name !== name) invalid()
    if (!newer(version, current.version)) return current.version
    for (const change of changes) {
      await rename(change.temp, change.target)
      applied.push(change)
    }
    return version
  } catch (error) {
    for (const { backup, target } of applied.reverse()) {
      try { if (backup) await rename(backup, target); else await rm(target, { force: true }) }
      catch { clean = false }
    }
    throw error
  } finally {
    if (clean) await rm(folder, { recursive: true, force: true }).catch(() => {})
  }
}

export async function updateOnce(root, signal, report, get = globalThis.fetch) {
  const { name, version } = meta(root)
  if (!channels.has(name) || !versionPattern.test(version)) invalid()
  const headers = { 'User-Agent': `${name.slice(7)}/${version}` }
  report('checking')
  const list = await get(`https://api.github.com/repos/${repository}/releases?per_page=100`, {
    headers: { ...headers, Accept: 'application/vnd.github+json' }, signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
  })
  if (!list.ok) throw new Error(`GitHub HTTP ${list.status}`)
  const latest = selectRelease(await list.json(), name)
  if (!newer(latest.version, version)) return version
  report('downloading', latest.version)
  const result = await get(latest.url, { headers, signal: AbortSignal.any([signal, AbortSignal.timeout(180000)]) })
  if (!result.ok) throw new Error(`下载 HTTP ${result.status}`)
  const zip = Buffer.from(await result.arrayBuffer())
  if (zip.length !== latest.asset.size || `sha256:${digest(zip)}` !== latest.asset.digest?.toLowerCase()) invalid()
  const files = await unpack(zip, name, latest.version)
  signal.throwIfAborted()
  return install(root, name, latest.version, files)
}

export function installUpdater(ctx, entry) {
  const root = dirname(fileURLToPath(entry)), current = meta(root).version
  let state = { current, phase: 'pending' }, timer, running
  const status = () => state
  // 本地开发源码和隔离测试不当成安装目标。
  if (process.env.MON_AUTO_UPDATE === '0' || process.env.NODE_TEST_CONTEXT || existsSync(join(root, 'standalone/build.mjs'))) return () => undefined
  const lifetime = new AbortController()
  const report = (phase, latest, error) => { state = { current, phase, latest, error } }
  async function check() {
    try {
      const installed = await updateOnce(root, lifetime.signal, report)
      report(newer(installed, current) ? 'installed' : 'latest', installed)
    } catch (e) {
      if (!lifetime.signal.aborted) report('error', undefined, e.code || (e.name === 'TimeoutError' ? '连接超时' : e.message === 'fetch failed' ? '无法连接 GitHub' : e.message))
    } finally {
      if (!lifetime.signal.aborted && state.phase !== 'installed') schedule(6 * 60 * 60 * 1000)
    }
  }
  function schedule(delay) {
    timer = setTimeout(() => { running = check() }, delay)
    timer.unref?.()
  }
  ctx.effect(() => {
    schedule(2000)
    return () => { clearTimeout(timer); lifetime.abort(); return running }
  })
  return status
}
