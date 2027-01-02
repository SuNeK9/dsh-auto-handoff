# 质量灵动岛 · Windows x64

[下载独立运行包](<../downloads/质量灵动岛.zip?raw=true>) · 解压整个 `QualityIsland` 目录后双击 `QualityIsland.exe`，不用安装插件。升级时退出旧版，再把新包解压到原目录。

<p align="center"><img src="https://raw.githubusercontent.com/SuNeK9/pirten-dsh-auto-handoff/60a8bac5e98d46875373c3d96f283ae41d375c3a/assets/quality-island.png" width="932" alt="质量灵动岛固定展开：双号合计与五栏数据"></p>

## 开始使用

1. 安装 Ego Browser，确认终端能运行 `ego-browser`。只需要单号质量时，在 Ego 中登录自己的质量页即可。
2. 首次启动填入质量页网址。并发接口选填，留空时显示 `—`。退出后按住 **Shift** 重新启动可修改网址。界面偏好保存在 `%LOCALAPPDATA%\QualityIsland`。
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

<p align="center"><img src="https://raw.githubusercontent.com/SuNeK9/pirten-dsh-auto-handoff/60a8bac5e98d46875373c3d96f283ae41d375c3a/assets/quality-island-settings.png" width="326" alt="右键设置：四个数值滚轮、预设色块和透明度滑杆"></p>

## 数据来源

**单号网页模式**：填写登录后能查看质量统计的网页地址。该网页需要通过 `fetch` 发起 GET 请求，取得包含 `summary` 的 JSON，其中有 `passed`、`judged`、`failed`、`in_progress`、`pass_rate_pct` 和可选的 `quality_tier`。未配置用量时总消费显示 `—`。

**实时 / 最高 / 上限**：并发接口可选，展开时每秒请求一次。例如返回 `{"totalBusy":6,"totalSessions":12,"windowSec":180}`，质量接口给出的上限是 64，就显示 `6 / 12 / 64`。

- **实时**：当前运行的请求数 `totalBusy`。指定了提供方且接口返回 `providers` 时，按所选提供方的 `busy` 合计。
- **最高**：直接显示接口的 `totalSessions`，即近 3 分钟在线会话数，随接口数值增减，不是本机计算的并发峰值。只返回 `totalBusy` 的旧接口仍可用，中间显示 `—`。
- **上限**：来自质量数据的 `concurrency_max` 或档位的 `concurrency`，双号相加。

**双号模式**：把程序旁的 `accounts.example.json` 复制为 `accounts.json`，根据自己的服务填写以下字段并重启。相对路径以程序目录为准，也可以填写绝对路径。首次启动时仍需填写质量页网址。只保留一个账号条目时也可用接口模式查询单号。

| 字段 | 填写内容 |
| --- | --- |
| `qualityPath` | 质量页同一站点的质量接口路径，返回上面的 `summary`。程序通过浏览器首页按指定账号发起 GET。 |
| `accounts` | 按展示顺序填两个条目。`name` 对应用量提供方的键名，`authFile` 指向本机授权 JSON，其中 `ls.auth_token` 为该账号的访问令牌。 |
| `statusPath`、`model` | 可选。模型状态接口路径和模型名，从 `models[].tiers[档位].degraded_1h` 读取近一小时降智率。 |
| `usageUrl` | 可选。填完整的累计用量接口地址。查询已内置，沿用系统代理并复用 HTTP 连接，无需安装 Python。留空时不查询消费。 |
| `providersFile`、`providerIds` | 本机提供方配置文件及需要统计的 ID 数组。按 `providers[].id` 选取，再按 `keyName` 或 `keys[].name` 匹配账号；重复的同一密钥只计一次。若并发接口返回 `providers[]`，按同一组 ID 汇总 `busy`。 |

- **错峰刷新**：例如设为 5 秒，账号一在第 0、5、10 秒轮询，账号二在第 2.5、7.5、12.5 秒轮询。质量和消费一起错开，先收齐两个账号再显示合计。
- **合格率与额度**：先加合格数、已判数，再相除；未通过、判定中和并发上限分别相加。额度条使用两号的 `spent_in_window` 合计除以 `step_usd` 合计。
- **档位与降智率**：如 `A+S`，顺序不变，特效和脑图上的数字均按 S 档。降智率换算为百分数后取整，个位补零，缺失时显示 `—`。
- **总消费**：累计的是各模型 `model_stats[].actual_cost`（没有实际费用时取 `cost`），不是今日消费或额度条金额。两号先加总，再四舍五入为整美元，例如 `3707$`。仅显示正整数；缺少数据或取整后不大于 0 时显示 `—`。

## 从源码构建

在此目录用 PowerShell 运行 `.\build.ps1`。将 `bin` 下的可执行文件、两个 `.mjs` 文件和示例配置放在一起使用。个人配置只放在本机，更新下载包时无需重新填写。

脑图标素材：[brain.png](https://github.com/coolioman13/pvz-godot-port/blob/HEAD/images/brain.png)。
