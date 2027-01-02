# Codex 自动续接 1.0.0 · Windows x64

只设置 Codex 原生的自动压缩阈值。**桌面版和 CLI 使用同一份用户配置，各会话独立计数。** 正在执行的任务达到阈值时，由 Codex 生成检查点，再带着摘要在原线程继续。可以同时跑多个窗口或终端，不需要常驻程序，也不需要 DSH。

## 桌面设置

1. 解压，打开 `CodexResume.exe`。可点 64,000、128,000、230,000，也可输入其他正整数。请根据所用模型的上下文窗口预留足够余量。
2. 点「保存阈值」。完全退出并重新打开 Codex 桌面版，CLI 启动新进程即可。以后正常使用 Codex。
3. 点「恢复 Codex 默认值」可移除自定义阈值。Codex 仍可按自己的默认策略压缩。

## 终端设置

在解压目录中用 PowerShell 执行：

```powershell
.\codex-resume.exe status
.\codex-resume.exe set 230000
.\codex-resume.exe reset
```

上面依次是**查看、设置、恢复默认**，按需执行其中一条。命令行设置器可单独复制。查看的是用户阈值；设置后照常运行 `codex` 或 `codex exec`，不需要通过设置器转发请求。

## 作用范围

- 在 Windows 默认的 `%USERPROFILE%\.codex\config.toml` 设置顶层 `model_auto_compact_token_limit`。如果设置了 `CODEX_HOME`，使用它指向的目录。桌面版和终端使用不同目录（如 WSL、远程开发机）时，各自配置。
- 启动参数和生效的项目设置可覆盖用户值。这个数是当前上下文的 token 阈值，不是累积消费，也不是工作步数。压缩时机及可用窗口由 Codex 和模型决定。
- 续接针对仍在进行的任务，不会向已完成的会话追加“继续”。摘要由 Codex 及其当前服务处理，沿用已有模型与提示词。Windows 设置器只读写这个阈值，不收集聊天内容，不需要额外账号。

## 构建与验证

在源码目录执行 `pwsh -File .\build.ps1`，使用 Windows 自带 .NET Framework 4.x 编译器生成两个可独立使用的程序。程序使用同一个 `ResumeConfig.cs`，不依赖 npm 或 Python。

已在 Windows Codex 桌面版 26.1013.4894.0 的内置后端及 Codex CLI 0.180.0 上离线联调。两个后端分别并发两条任务，使用本机模拟 Responses 服务上报 32,000 输入 tokens：设置 24,000 时，四条任务均在同一轮内自动压缩并各自携带摘要继续；设为 64,000 时未触发。测试使用隔离配置及模拟数据。
