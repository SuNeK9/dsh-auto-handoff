# 质量灵动岛 · Windows x64

[下载独立运行包](<../downloads/质量灵动岛.zip?raw=true>) · 解压整个 `QualityIsland` 目录后双击 `QualityIsland.exe`，不用安装插件。升级时退出旧版，再把新包解压到原目录。

<p align="center"><img src="https://raw.githubusercontent.com/SuNeK9/pirten-dsh-auto-handoff/232e1b1e1ba560eda1e2b82688299cb77621a6bd/assets/quality-island.png" width="932" alt="质量灵动岛固定展开：双号合计与五栏数据"></p>

## 开始使用

1. 首次启动填**完整的质量 API 地址**，不是展示统计的网页。单号直接填本机授权 JSON 路径，公开接口可留空；双号先按下方说明配置 `accounts.json`。质量、模型状态、消费、并发都由程序直接查询，无需浏览器、Node.js 或 Python。
2. 并发接口选填，留空时对应数据为 `—`。退出后按住 **Shift** 重新启动可修改来源。界面偏好保存在 `%LOCALAPPDATA%\QualityIsland`。从旧版单号网页模式升级时，请将原网页地址改为返回 JSON 的接口地址。
3. 鼠标移到屏幕顶部展开，单击固定。固定后按住 **Alt** 再单击收起，按住 **Alt** 右键打开设置；未固定时直接右键。

## 滚轮设置

只有下面四项使用数值滚轮。滚动鼠标滚轮微调，也可以点击相邻值，或左右拖动后松手，让选中的数值吸附到中间。

| 设置 | 滚动一格 | 点击或拖动一格 | 范围 |
| --- | --- | --- | --- |
| 未固定大小 | 1% | 5% | 50%–150% |
| 固定大小 | 1% | 5% | 50%–150% |
| 移出后收起 | 0.5 秒 | 0.5 秒 | 设为 0 即立即收起 |
| 质量刷新 | 1 秒 | 1 秒 | 每个账号 1–60 秒，默认 5 秒 |

收起时暂停查询。**固定展开**用点击开关切换，**玻璃色调**用色盘或预设色块选择，**透明度**拖动滑杆调整。

<p align="center"><img src="https://raw.githubusercontent.com/SuNeK9/pirten-dsh-auto-handoff/232e1b1e1ba560eda1e2b82688299cb77621a6bd/assets/quality-island-settings.png" width="326" alt="右键设置：四个数值滚轮、预设色块和透明度滑杆"></p>

## 数据来源

外部质量、模型状态和消费请求复用 HTTP 连接，优先读取 `HTTPS_PROXY`，其次读取 `HTTP_PROXY`（HTTP 代理地址），未设置时沿用 Windows 系统代理。本机并发查询不走代理。

**质量接口 401** 表示服务端没有接受本次请求，不一定是授权过期。双号按配置顺序显示「账号 1」「账号 2」或「两个账号」，另一个账号的网络故障不会覆盖该提示。请先确认服务方支持独立客户端查询，以及填写的地址和授权是否适用于这一接口。更新授权文件后下一轮自动重读；授权恢复但另一账号仍离线时，底栏显示正在重试，收齐数据后再更新合计。

**质量通过率**：质量 API 通过 GET 返回 JSON，`summary` 包含 `passed`、`judged`、`failed`、`in_progress`、`pass_rate_pct` 和可选的 `quality_tier`。授权文件使用 `ls.auth_token` 字段，程序在下一轮读取文件变动。接口需要允许该账号以 Bearer 方式直接查询，网页登录状态不会自动带入。

- 单号优先显示 `summary.pass_rate_pct`。启用按金额统计后，每号取近 7 天内最近 $500 窗口，使用服务端已经划分好的有效贡献金额和已评估金额。
- 双号将 `dollar_v1.window_nano.G` 和 `D` 分别加总，显示 **有效贡献总金额 ÷ 已评估总金额**，与官网一样截到一位小数。例如两号分别贡献 $493 和 $490，各已评估 $500，合计显示 **98.3%**。窗口未就绪、合计分母为零或两号口径不一致时显示 `—`。
- 「合格 / 已判会话」保留会话数，不是金额通过率的分子和分母。旧接口仅有会话统计时，仍支持按会话数合计。同步时间与刷新提示在进度条上方居中显示。

**实时 / 最高 / 上限**：并发接口可选，展开时每秒请求一次。例如返回 `{"totalBusy":6,"totalSessions":12,"windowSec":180}`，质量接口给出的上限是 64，就显示 `6 / 12 / 64`。

- **实时**：当前运行的请求数 `totalBusy`。指定了提供方且接口返回 `providers` 时，按所选提供方的 `busy` 合计。
- **最高**：直接显示接口的 `totalSessions`，即近 3 分钟在线会话数，随接口数值增减，不是本机计算的并发峰值。只返回 `totalBusy` 的旧接口仍可用，中间显示 `—`。
- **上限**：来自质量数据的 `concurrency_max` 或档位的 `concurrency`，双号相加。

**双号和可选数据源**：把程序旁的 `accounts.example.json` 复制为 `accounts.json`，按自己的服务填写后重启。相对文件路径以程序目录为准，也可填绝对路径。只保留一个账号条目就是单号。既有双号配置仍可用。

| 字段 | 填写内容 |
| --- | --- |
| `qualityPath` | 留空时直接使用启动时填的质量 API 地址。若设置站点相对路径，则按首次配置的站点根地址解析。 |
| `accounts` | 按展示顺序填两个条目。`name` 对应用量提供方的键名，`authFile` 指向本机授权 JSON，其中 `ls.auth_token` 为该账号的访问令牌。 |
| `statusPath`、`model` | 可选。模型状态接口路径和模型名，从 `models[].tiers[档位].degraded_1h` 读取近一小时降智率。 |
| `usageUrl` | 可选。填完整的累计用量接口地址。查询已内置，沿用系统代理并复用 HTTP 连接，无需安装 Python。留空时不查询消费。 |
| `providersFile`、`providerIds` | 本机提供方配置文件及需要统计的 ID 数组。按 `providers[].id` 选取，再按 `keyName` 或 `keys[].name` 匹配账号；重复的同一密钥只计一次。若并发接口返回 `providers[]`，按同一组 ID 汇总 `busy`。 |

- **错峰刷新**：例如设为 5 秒，账号一在第 0、5、10 秒轮询，账号二在第 2.5、7.5、12.5 秒轮询。质量和消费一起错开，先收齐两个账号再显示合计。
- **会话与额度**：合格、已判、未通过、判定中及并发上限分别相加。额度条使用两号的 `spent_in_window` 合计除以 `step_usd` 合计。
- **档位与降智率**：如 `A+S`，顺序不变，特效和脑图上的数字均按 S 档。降智率换算为百分数后取整，个位补零，缺失时显示 `—`。
- **总消费**：累计的是各模型 `model_stats[].actual_cost`（没有实际费用时取 `cost`），不是今日消费或额度条金额。两号先加总，再四舍五入为整美元，例如 `3707$`。仅显示正整数；缺少数据或取整后不大于 0 时显示 `—`。

## 从源码构建

在此目录用 PowerShell 运行 `./build.ps1`。`bin` 中的 `QualityIsland.exe`、`accounts.example.json` 与 `README.md` 构成独立包。个人配置保留在本机，升级时可继续使用。

脑图标素材：[brain.png](https://github.com/coolioman13/pvz-godot-port/blob/HEAD/images/brain.png)。
