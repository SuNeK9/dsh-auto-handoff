$ErrorActionPreference = 'Stop'
$framework = Join-Path $env:windir 'Microsoft.NET\Framework64\v4.0.30319'
$output = Join-Path $PSScriptRoot 'bin\QualityIsland.exe'
New-Item -ItemType Directory -Path (Split-Path $output) -Force | Out-Null
$refs = @('System.dll', 'System.Core.dll', 'System.Net.Http.dll', 'System.Web.Extensions.dll', 'System.Xaml.dll',
    'WPF\WindowsBase.dll', 'WPF\PresentationCore.dll', 'WPF\PresentationFramework.dll')
$references = $refs | ForEach-Object { '/reference:' + (Join-Path $framework $_) }
$sources = @('Program.cs', 'Usage.cs', 'Sources.cs', 'Island.cs', 'Artwork.cs', 'Spectrum.cs', 'SettingsCard.cs', 'GlassPane.cs', 'GlassControls.cs') | ForEach-Object { Join-Path $PSScriptRoot $_ }
& "$framework\csc.exe" /nologo /target:winexe /optimize+ /codepage:65001 /platform:x64 `
    "/win32icon:$PSScriptRoot\Island.ico" "/resource:$PSScriptRoot\Brain.png,QualityIsland.Brain.png" `
    "/out:$output" @references @sources
if ($LASTEXITCODE -ne 0) { throw 'C# compilation failed.' }
foreach ($file in 'feed.mjs', 'accounts.mjs', 'accounts.example.json', 'README.md') {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $file) -Destination (Split-Path $output) -Force
}
Write-Output $output
