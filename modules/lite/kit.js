import { statSync } from 'node:fs'
import { basename, dirname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'

// 内置包与 Scoop current 共用同一组程序名；不执行 shims、不猜版本、不遍历程序、不联网。
const files = Object.entries({
  FD: 'fd/current/fd.exe', FZF: 'fzf/current/fzf.exe', RG: 'ripgrep/current/rg.exe',
  JQ: 'jq/current/jq.exe', BAT: 'bat/current/bat.exe', ZIP: '7zip/current/7z.exe',
  GH: 'gh/current/bin/gh.exe', QEMU: 'qemu/current/qemu-system-x86_64.exe'
})
const runner = fileURLToPath(new URL('./kit.ps1', import.meta.url))
const localPath = p => typeof p === 'string' && /^[a-z]:[\\/]/i.test(p) && !/[\r\n\0]/.test(p)
function file(p) {
  try { return statSync(p, {throwIfNoEntry:false})?.isFile() === true } catch { return false }
}
export function discover(root = '', env = process.env) {
  return external(root, env, files)
}
function external(root, env, entries) {
  if (!entries.length || typeof root !== 'string' || (root && !localPath(root))) return {}
  const roots = root ? [root] : [env.SCOOP, env.SCOOP_GLOBAL]
  if (!root) {
    for (const item of (env.PATH ?? env.Path ?? '').split(';')) {
      const path = item.trim().replace(/^"|"$/g, '')
      if (localPath(path) && basename(path).toLowerCase() === 'shims') roots.push(dirname(path))
    }
    if (localPath(env.USERPROFILE)) roots.push(join(env.USERPROFILE, 'scoop'))
  }
  const bins = {}
  let missing = entries.length
  for (const dir of new Set(roots.filter(localPath).map(normalize))) {
    for (const [name, relative] of entries) {
      if (bins[name]) continue
      const path = join(dir, 'apps', relative)
      if (!file(path)) continue
      bins[name] = path
      if (--missing === 0) return bins
    }
  }
  return bins
}
export function resolveTools(root = '', env = process.env) {
  const dir = join(dirname(runner), 'bin')
  const bins = {}
  for (const [name, relative] of files) {
    const path = join(dir, basename(relative))
    if (file(path)) bins[name] = path
  }
  // 默认只为包内缺项查找外部程序；显式配置的根则按项覆盖，不混入其它根。
  const wanted = files.filter(([name]) => root || !bins[name])
  Object.assign(bins, external(root, env, wanted))
  const catalog = join(dir, 'machines.txt')
  if (!bins.QEMU && file(catalog)) bins.MACHINES = catalog
  return bins
}
export function actions(b) {
  return [b.FD && 'dirs', b.FD && b.FZF && 'fuzzy', b.RG && 'count', b.JQ && 'json',
    b.BAT && 'number', b.ZIP && 'list/test', b.GH && 'repo', (b.QEMU || b.MACHINES) && 'machines'].filter(Boolean)
}
// 仅在已注入的 shellEnv 作用域内注册。旧调用即使保留 resolve，关闭后也拿不到变量。
export async function connectKit(scope, active, root) {
  if (process.platform !== 'win32' || !file(runner)) return
  const bins = resolveTools(root)
  const features = actions(bins)
  if (!features.length) return
  const values = { DSH_LITE: runner }
  for (const [key, exe] of Object.entries(bins)) values['DSH_LITE_' + key] = exe
  const variables = Object.fromEntries(Object.keys(values).map(key => [key, { description: `本机工具：${key.slice(9) || 'PowerShell 入口'}` }]))
  const registration = scope.shellEnv.register({
    name: 'local-agent-lite', variables,
    resolve(exec) {
      try {
        if (!active() || exec?.host || (exec?.name && exec.name !== 'pwsh')) return {}
        return { ...values }
      } catch { return {} }
    },
  })
  // Cordis 的同步 disposer 也带 then，不能将其当成普通的异步注册结果。
  const dispose = typeof registration === 'function' ? registration : await registration
  const hint = `本机 pwsh 专项：& $env:DSH_LITE help（${features.join(' ')}）；常规文件读写和搜索仍用原工具。`
  return { hint, dispose: typeof dispose === 'function' ? dispose : undefined }
}
