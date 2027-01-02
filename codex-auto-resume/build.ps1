# Windows 自带 .NET Framework 编译器，无 NuGet 依赖。
$ErrorActionPreference='Stop'
$fw=Join-Path $env:windir 'Microsoft.NET\Framework64\v4.0.30319'
$out=Join-Path $PSScriptRoot 'bin'
[void](New-Item -ItemType Directory -Force -Path $out)
$common=@('/nologo','/optimize+','/codepage:65001','/utf8output','/platform:x64')
& "$fw\csc.exe" @common /target:exe "/out:$out\codex-resume.exe" "$PSScriptRoot\ResumeConfig.cs" "$PSScriptRoot\Command.cs"
if($LASTEXITCODE){ throw '命令行编译失败' }
$refs=@('System.Xaml.dll','WPF\WindowsBase.dll','WPF\PresentationCore.dll','WPF\PresentationFramework.dll') | ForEach-Object { "/r:$fw\$_" }
& "$fw\csc.exe" @common @refs /target:winexe "/resource:$PSScriptRoot\Window.xaml,Window.xaml" "/out:$out\CodexResume.exe" "$PSScriptRoot\ResumeConfig.cs" "$PSScriptRoot\Desktop.cs"
if($LASTEXITCODE){ throw '图形界面编译失败' }
"已构建：$out"
