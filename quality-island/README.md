# 质量灵动岛 · Windows x64

1. 安装 Ego Browser，确保能运行 `ego-browser`，并在 Ego 中登录自己的质量页。
2. 解压下载包，双击 `QualityIsland.exe`。首次启动填入质量页网址，并发接口可留空。地址保存在本机；退出后按住 Shift 再启动即可修改。
3. 鼠标移到屏幕顶部展开，单击固定，固定后按住 Alt 操作。右键可调整大小、颜色、透明度、刷新间隔或退出。

质量页需通过 GET 请求返回含 `summary` 的 JSON（`passed`、`judged`、`pass_rate_pct` 等）；选填的并发接口返回 `{"totalBusy": 2}`。收起时暂停刷新。

从源码构建：在此目录用 PowerShell 运行 `.\build.ps1`，生成的程序和 `feed.mjs` 在 `bin` 目录，请放在一起使用。
