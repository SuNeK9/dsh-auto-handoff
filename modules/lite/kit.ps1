# Called by the normal pwsh tool. Never start an extra shell or change execution policy.
param([string]$Action = 'help', [string]$First = '', [string]$Second = '')
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
if ($args.Count) { throw '参数过多，请先用 help 查看格式。' }
function Required($exe) {
  if (!$exe -or !(Test-Path -LiteralPath $exe -PathType Leaf)) { throw '未找到所需工具文件，请检查插件文件或自定义工具路径。' }
}
function Target([string]$name, [string]$kind) {
  if (!$name) { throw '请指定目标文件或目录。' }
  $entry = Get-Item -LiteralPath $name -Force
  if ($entry.PSProvider.Name -ne 'FileSystem' -or ($kind -eq 'file' -and $entry.PSIsContainer) -or ($kind -eq 'dir' -and !$entry.PSIsContainer)) { throw '目标路径类型不正确。' }
  return $entry.FullName
}
function Check([int]$code, [int]$empty = -1) {
  if ($code -eq $empty) { '无匹配'; return }
  if ($code -ne 0) { throw "$Action 执行失败，退出码 $code" }
}
switch ($Action) {
  'help' {
    '用法：& $env:DSH_LITE 操作 [参数]，仅列出挂载时可用的功能：'
    if ($env:DSH_LITE_FD) { 'dirs [目录]                 fd 列出直接子目录（含隐藏，不跟随链接）' }
    if ($env:DSH_LITE_FD -and $env:DSH_LITE_FZF) { 'fuzzy 筛选词 [目录]          fd + fzf 对文件名模糊排序，按默认忽略规则筛选' }
    if ($env:DSH_LITE_RG) { 'count 正则 [文件或目录]      rg 逐文件统计命中次数，不展开整段内容' }
    if ($env:DSH_LITE_JQ) { 'json 文件 [jq表达式]         jq 结构化提取，默认显示根节点类型' }
    if ($env:DSH_LITE_BAT) { '命令 | & $env:DSH_LITE number  bat 给管道文本加行号' }
    if ($env:DSH_LITE_ZIP) { 'list 压缩包 / test 压缩包     7z 列出内容 / 检查完整性，不解包' }
    if ($env:DSH_LITE_GH) { 'repo 所有者/仓库             gh 联网查询仓库摘要，仅在得到授权时使用' }
    if ($env:DSH_LITE_QEMU) { 'machines                    QEMU 列出机型，不启动虚拟机' }
    elseif ($env:DSH_LITE_MACHINES) { 'machines                    查阅随插件提供的 QEMU 离线机型目录' }
  }
  'dirs' {
    Required $env:DSH_LITE_FD
    $path = Target ($First ? $First : '.') dir
    & $env:DSH_LITE_FD --color never --type directory --hidden --no-ignore --max-depth 1 --show-errors -- . $path
    Check $LASTEXITCODE
  }
  'fuzzy' {
    Required $env:DSH_LITE_FD; Required $env:DSH_LITE_FZF
    if (!$First) { throw '需要模糊筛选词。' }
    $path = Target ($Second ? $Second : '.') dir
    $prevOpts, $prevFile = $env:FZF_DEFAULT_OPTS, $env:FZF_DEFAULT_OPTS_FILE
    try {
      $env:FZF_DEFAULT_OPTS = $null; $env:FZF_DEFAULT_OPTS_FILE = $null
      # Keep a separate exit code for fd; do not mask a failed traversal as an empty match.
      $candidates = @(& $env:DSH_LITE_FD --color never --type file --show-errors --max-results 20000 -- . $path)
      Check $LASTEXITCODE
      if ($candidates.Count -ge 20000) { '注意：已到 20000 个候选上限，请缩小目录以获得完整搜索。' }
      if (!$candidates.Count) { '无匹配'; break }
      $candidates | & $env:DSH_LITE_FZF --no-color "--filter=$First"
      Check $LASTEXITCODE 1
    } finally { $env:FZF_DEFAULT_OPTS = $prevOpts; $env:FZF_DEFAULT_OPTS_FILE = $prevFile }
  }
  'count' {
    Required $env:DSH_LITE_RG
    if (!$First) { throw '需要正则表达式。' }
    $path = Target ($Second ? $Second : '.') any
    & $env:DSH_LITE_RG --no-config --color never --count-matches --with-filename "--regexp=$First" -- $path
    Check $LASTEXITCODE 1
  }
  'json' {
    Required $env:DSH_LITE_JQ
    $path = Target $First file
    $filter = $Second ? "($Second)" : 'type'
    & $env:DSH_LITE_JQ -cM $filter $path
    Check $LASTEXITCODE
  }
  'number' {
    Required $env:DSH_LITE_BAT
    if (!$MyInvocation.ExpectingInput) { throw '请从管道传入文本。' }
    $input | & $env:DSH_LITE_BAT --no-config --color=never --paging=never --style=numbers --decorations=always -
    Check $LASTEXITCODE
  }
  { $_ -in 'list','test' } {
    Required $env:DSH_LITE_ZIP
    $path = Target $First file
    $op = $Action -eq 'list' ? 'l' : 't'
    $null | & $env:DSH_LITE_ZIP $op -bsp0 -sccUTF-8 -- $path
    Check $LASTEXITCODE
  }
  'repo' {
    Required $env:DSH_LITE_GH
    if ($First -cnotmatch '^[a-zA-Z0-9][a-zA-Z0-9-]*/[a-zA-Z0-9_.-]+$') { throw '请使用 owner/repo 格式。' }
    $prevPrompt, $prevNotifier = $env:GH_PROMPT_DISABLED, $env:GH_NO_UPDATE_NOTIFIER
    try {
      $env:GH_PROMPT_DISABLED = '1'; $env:GH_NO_UPDATE_NOTIFIER = '1'
      & $env:DSH_LITE_GH repo view $First --json nameWithOwner,description,url,defaultBranchRef,updatedAt
      Check $LASTEXITCODE
    } finally { $env:GH_PROMPT_DISABLED = $prevPrompt; $env:GH_NO_UPDATE_NOTIFIER = $prevNotifier }
  }
  'machines' {
    if ($env:DSH_LITE_QEMU) {
      Required $env:DSH_LITE_QEMU
      & $env:DSH_LITE_QEMU -machine help
      Check $LASTEXITCODE
    } else {
      Required $env:DSH_LITE_MACHINES
      Get-Content -LiteralPath $env:DSH_LITE_MACHINES -Encoding utf8
    }
  }
  default { throw '未知操作，请使用 help。' }
}
exit 0
