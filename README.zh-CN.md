# Codex 运行监控

[English](README.md) · **简体中文**

[![已发布版本](https://img.shields.io/github/v/release/ClencyX/codex-runtime-monitor?label=Release&color=007ec6)](https://github.com/ClencyX/codex-runtime-monitor/releases/latest) [![许可证：MIT](https://img.shields.io/badge/License-MIT-007ec6)](LICENSE) ![平台：Windows](https://img.shields.io/badge/Platform-Windows-007ec6) ![npm 依赖：零](https://img.shields.io/badge/npm_dependencies-zero-brightgreen)

[下载正式版](https://github.com/ClencyX/codex-runtime-monitor/releases/latest) · [使用说明](使用说明.md) · [更新记录](CHANGELOG.md) · [反馈问题](https://github.com/ClencyX/codex-runtime-monitor/issues)

**Codex 还在执行命令、等子任务返回，还是正在重试连接？** 在编辑器旁打开一个本地窗口，就能看到本轮已用时间、最后一次活动，以及每个工具和子智能体的调用与返回记录。

监控直接读取本机 Codex 日志，独立于任务运行。无需 API Key，不调用模型，也不用让智能体定时汇报。你可以同时查看账户剩余额度，或按会话核对每轮的 Token 和周额度消耗。

[![运行中的 Codex 任务，显示当前会话、模型、本轮用时、距最近活动和首次回复等待](docs/images/dashboard-zh.png)](docs/images/overview-zh.png)

[查看完整窗口长图](docs/images/overview-zh.png) · [查看英文深色界面](docs/images/overview-en.png) · [了解周耗统计](#weekly-usage)

*本文对应源码 v0.1.16。截图与动图由真实界面和合成数据生成，图中已开启可选的会话用量查询。顶部 Release 徽章显示 GitHub 最新正式版。*

## 快速开始

准备好 **Windows、Windows PowerShell 和 [Node.js 24.x](https://nodejs.org/en/download)**。Codex 客户端需要在本机写入可读的会话日志。已在 Windows 上搭配 PyCharm 验证，其他客户端的可见信息取决于日志格式。

1. 从[发布页](https://github.com/ClencyX/codex-runtime-monitor/releases/latest)下载 **Source code (zip)** 并完整解压。无需安装 npm 依赖或构建。
2. 双击 **`启动监控.cmd`**。程序优先使用 Edge 独立窗口。如果窗口没有出现，在浏览器打开 <http://127.0.0.1:47831/>。
3. 开始一轮 Codex 任务。监控默认跟随最新的主会话。展开会话列表，正在运行的会话排在前面并显示青色圆点，左侧勾选表示当前查看的会话。手动切换会关闭自动跟随。

要停止监控，请点击窗口底部「退出监控」，或双击 `停止监控.cmd`。退出监控不会结束 Codex 任务。

**升级前请先退出旧版监控。** 只关窗口会让旧服务继续运行，新版启动时可能仍会连接到旧服务。退出后，将新版压缩包解压到新目录，再双击其中的 `启动监控.cmd`。

<details>
<summary>从源码启动、指定数据目录或更换端口</summary>

```powershell
git clone https://github.com/ClencyX/codex-runtime-monitor.git
cd codex-runtime-monitor
node --version
node --disable-warning=ExperimentalWarning server.mjs --open
```

默认数据目录为 `%USERPROFILE%\.codex`。如果设置了 `CODEX_HOME`，监控会优先使用它。也可在 PowerShell 中单独指定监控读取的目录和端口。

```powershell
$env:CODEX_MONITOR_HOME = 'D:\path\to\your\.codex'
node --disable-warning=ExperimentalWarning server.mjs --port 47832 --open
```

`CODEX_MONITOR_HOME` 优先级最高。自定义端口请用对应窗口的「退出监控」停止服务，停止脚本只针对默认端口。

</details>

## 从主任务追到子智能体

「最近活动」把一轮任务里的文件操作、命令和工具调用按时间排在一起。调用开始时实时计时，收到结果后在原行显示最终耗时。新一轮自动展开，旧轮次折叠后仍可回看。

![一组调用从运行中变为已返回，耗时保留在原行](docs/images/activity-zh.gif)

展开 `spawn_agent` 可查看子任务使用的模型、执行的操作和完成时间。主会话会单独记录收到子智能体消息和最终回复的时刻。比如图中主任务使用 GPT‑6.3 Astra，子任务使用 GPT‑6.2 Sol。

[![主会话中的子任务派发、模型、工具调用和最终回复](docs/images/activity-zh.png)](docs/images/activity-zh.png)

要单独查看子任务，在顶部勾选「显示子任务会话」。它和「显示内部审查会话」各自保存。在列表中隐藏子任务后，主会话仍保留可关联的活动和用量。日志中有结构化计划时，还可以从「任务步骤」查看已完成和待执行的步骤。

<a id="weekly-usage"></a>

## 这轮任务用了多少额度？

「账户额度记录」显示剩余周额度、恢复倒计时和更新时间。账户提供 5 小时额度时也会显示。勾选「显示 Token」可查看输入、输出和缓存 Token。缓存输入已经包含在输入总数中。

[![每轮额度记录，显示预估周耗、实际周耗、合计与 Token 数据](docs/images/quota-expanded-zh.png)](docs/images/quota-expanded-zh.png)

| 你想知道什么 | 看哪一列 | 怎样理解 |
| --- | --- | --- |
| 这一轮运行时，整个账户用了多少？ | 周额度消耗 | 取本轮起止时的账户读数差，可能包含其他会话、ChatGPT 和其他设备的用量。`0%` 表示未观察到百分点变化。 |
| 几个任务共用一次额度下降，各占多少？ | 预估周耗≈ | 按同期各轮的加权 Token 分摊，`*` 标记预估值。只有用量都来自本机 Codex 时才有参考意义。 |
| 官方已经给这个会话记了多少？ | 实际周耗 | 从同一会话的官方累计读数计算。能确定单轮时显示单轮，多轮共享读数时显示合计。带「推算」的结果可能随补录调整。 |

**比较时看同一组轮次。** 图中 11:20 和 11:50 两轮预估合计 `*0.88%`，正向推算合计 `0.85%`。两项合计会跟随这一组停在表头下方。表头的 5/5 和 4/5 分别表示两列在本地保留的 5 轮中覆盖了多少轮，合计范围可以不同。

同组实际周耗明显低于已结算的预估合计时，表格会显示橙色的**「等待延迟入账」**。如果截至官方统计时间的实际与预估合计接近，后续分组的实际周耗又高于预估，提示可能改为**「可能存在跨组补录」**。预估误差也可能造成这种现象。两种提示都不改变合计。

### 启用官方会话查询（可选）

点击右上角 **⚙ 设置 → 数据采集 → 官方会话用量查询**，核对查询范围后选择「启用查询」。首次使用默认关闭。需要本机已通过 ChatGPT 登录的 Codex 和可读的会话数据库。

- 监控向 OpenAI 查询所选主会话及近 8 天活跃的本机主会话。请求正文只包含主会话 ID、创建时间和已知子会话 ID。
- 账户额度、会话用量和网络流量可以分别开关，修改立即生效，重启后保留。关闭账户查询后仍可查询会话累计，缺少套餐或周额度周期时暂停新增结算。
- 服务运行时约每 5 分钟查询一次，官方批次可能更新得更慢。刷新失败时，已核对的缓存仍可查看。停止服务后不再采集新读数。
- 「官方窗口」是监控对照本地记录的时间范围。对于部分累计，监控暂从「统计截至」往前退 45 分钟，再回看 7 天。入账延迟、补录和窗口移动都可能改变分组。将鼠标移到面板右下角的问号上可查看计算说明，或阅读[计算示例](CHANGELOG.md)。
- 「跨周期合计推算」显示跨越额度重置的多轮合计。这笔用量计入会话合计，不计入本周新增。
- 「静置推算」能确定单轮用量时直接显示数值。只能确定整组合计时，连续的轮次共用一个合计，跨页滚动时仍可查看。若轮次分散，可在表格上方查看合计。「实际周耗」表头计入覆盖的轮数，整组金额只加一次。新读数与推算矛盾时撤下推算，正式结算后由确认金额替代。

[![设置中的数据采集、额度记录备份、界面与提醒选项](docs/images/settings-zh.png)](docs/images/settings-zh.png)

[![折叠后显示本轮、上一轮预估周耗和剩余周额度](docs/images/quota-collapsed-zh.png)](docs/images/quota-collapsed-zh.png)

仅提供周额度时，折叠面板会显示本轮和上一轮的预估周耗。待结算时暂显示 `0%`，展开可查看具体状态。账户同时提供 5 小时额度时，折叠摘要显示 5 小时消耗。

### 另存和使用历史额度记录

展开「账户额度记录」，点击 **另存额度记录**，选择文件夹，将本机缓存中所有会话的额度记录保存为 ZIP。保存成功后，监控也从该文件夹读取备份。

[![账户额度记录中的另存按钮和保存成功提示](docs/images/quota-save-zh.png)](docs/images/quota-save-zh.png)

在 **设置 → 额度记录备份** 中可更换位置、查看备份数量与大小，并独立开启以下两项功能。两项默认都关闭。

[![额度记录备份设置中的存储位置、自动备份和结合备份数据计算额度开关](docs/images/backup-settings-zh.png)](docs/images/backup-settings-zh.png)

关闭「官方会话用量查询」后，备份设置区会变灰。重新启用查询即可修改，原有选择会保留。仍可手动另存已有记录，已开启的自动备份也会继续运行。

- **程序启动后自动备份额度记录** 在服务启动和跨日清理前保存有变化的记录。备份长期保留，无需 Windows 计划任务。
- **结合备份数据计算额度** 将可核验的历史读数和当前缓存去重，按原统计窗口计算。可滚动查看所选会话的全部可用历史。表头可跨多个周期，剩余额度仍按当前周期显示。历史越多，加载时间和内存开销越大。关闭后恢复近期记录。

默认位置为 Codex 数据目录下的 `codex-runtime-monitor/quota-backups/`。ZIP 未加密，含会话标识、时间、额度和 Token 数量，请妥善保管。详见[额度备份说明](使用说明.md#额度记录备份)。

> **已知问题**　部分会话开启「结合备份数据计算额度」后，近期的实际周耗合计可能暂时不显示。关闭该选项即可回到近期视图，备份文件会保留。

<details>
<summary>查看合并备份后的表格示例</summary>

下图中，12 月 4 日的两轮合计 0.63%，加上近期的 2.10%，「历史实际周耗合计」为 2.73%。顶部的 84% 仍是当前周期的剩余额度。

[![历史实际周耗合计覆盖七轮记录，剩余额度仍按当前周期显示](docs/images/quota-history-zh.png)](docs/images/quota-history-zh.png)

</details>

## 排查等待和连接问题

**先看最近一次活动。** 如果工具仍在计时，可从「最近活动」查看它何时启动。点击「工具与连接」中的重试、失败或传输回退次数，可以对照该时段的连接事件。日志安静时，仅凭等待时长无法判断模型内部进度或定位故障。

[![连接重试详情，按时间显示等待间隔](docs/images/connections-zh.png)](docs/images/connections-zh.png)

**再看代理流量。** 使用兼容的 Clash Verge / Mihomo 时，可以按全部 Codex 进程或单个 PID 查看最近 1、5、10 或 30 分钟的速率。蓝色为下载，橙色为上传，虚线跨越缺少采样的时段。曲线只覆盖能匹配到 Codex 的代理连接，同一进程中的多个会话共用一条曲线。

[![Codex 进程的代理上传、下载及趋势图](docs/images/traffic-zh.png)](docs/images/traffic-zh.png)

<details>
<summary>调整布局、切换语言和检查更新</summary>

- 点击右上角的齿轮，在「界面与提醒」中切换语言、颜色模式或修改无活动提醒时间。会话名与任务内容保持原文。
- 会话选择固定在顶部。在「设置 → 模块顺序」选择「调整顺序」，可拖动列表或用箭头调整，也可点击「在主窗口拖动」。任务步骤在有计划时显示，位置固定。折叠后仍会采样。拖动额度、连接或最近活动表格底部可改变高度。
- 点击「检查更新」可查询 GitHub 最新正式版。程序不会自动检查或安装更新。

[![设置面板的「界面与提醒」，展开模块顺序后可使用箭头或在主窗口拖动](docs/images/arrange-zh.png)](docs/images/arrange-zh.png)

[![窗口底部的当前版本与检查更新按钮](docs/images/updates-zh.png)](docs/images/updates-zh.png)

</details>

## 数据留在哪里？

监控服务仅监听 `127.0.0.1`。它读取本地会话日志和 SQLite 记录，不改写原始对话。任务标题、会话名和工作目录可能出现在窗口里，分享截图前请先检查。**监控不上传提示词、工具输出或流量记录，不收集遥测。**

| 功能 | 数据和联网范围 |
| --- | --- |
| 任务与活动 | 只读访问本地 JSONL、压缩会话日志（`.jsonl.zst`）和 SQLite。活动记录受日志完整性和窗口历史限制。 |
| 账户额度 | 读取本地快照，并通过已登录的 Codex 查询账户限额。`CODEX_MONITOR_CODEX_BIN` 可指定程序路径。设置 `CODEX_MONITOR_QUOTA_DISABLED=1` 可关闭主动额度查询，包括会话查询。 |
| 会话用量 | 开启后才发送上述会话元数据。凭据仅在内存中使用。Codex 数据目录的 `cache/codex-runtime-monitor/quota-v2/` 保留约 8 天的额度读数和 Token 样本，任务起止时间、状态及关联信息保留约 16 天。可核验的多轮结算组和表尾连续未归属的旧记录会整组保留已有明细，直到组内最后一轮结束满 8 天，最长保留 16 天。明细包括额度变化、预估和 Token 数量，结算组另存合计和核验信息。静置推算仅在本地保存核验所需的轮次标识、时间、金额和摘要。用于推算的已确认金额随相关任务记录到期，最长保留 16 天。 |
| 流量与更新 | 通过本机 Windows 端点和 Mihomo 命名管道匹配 TCP/UDP 流量。曲线最多保留 30 分钟，服务重启后重新采集。手动检查更新只请求 GitHub 公开发布信息。 |

<details>
<summary>开发、验证与反馈</summary>

源码使用 Node.js 内置模块、浏览器 JavaScript 和 CSS、PowerShell 及少量 C#。在项目根目录打开 PowerShell，运行常规测试。

```powershell
$tests = Get-ChildItem -File -Name -Filter '*.test.mjs' | Where-Object { $_ -ne 'network-native.test.mjs' }
node --disable-warning=ExperimentalWarning --test --test-concurrency=1 $tests
```

Windows 原生 TCP/UDP 联调单独运行。它会在本机建立回环连接，核对端口所属进程。如果回环通信受限，测试可能超时。超时后若进程仍未退出，可按 `Ctrl+C` 结束。

```powershell
node --disable-warning=ExperimentalWarning --test network-native.test.mjs
```

以下命令在安装了 Edge 的 Windows 上用合成数据重新生成文档截图和动图，会覆盖 `docs/images/` 中的对应文件。

```powershell
node docs/render-screenshots.mjs
```

遇到问题时，请向 [GitHub Issues](https://github.com/ClencyX/codex-runtime-monitor/issues) 提交复现步骤、运行环境和脱敏截图。不要附上真实会话文件、登录文件或凭据。

</details>

<details>
<summary>为什么开发这个工具 · 作者的话</summary>

我最初想在 PyCharm 旁边放一个小窗口。网络不稳定时，Codex 一直显示「正在思考」，我想知道自己究竟等了多久、最近有没有新活动，以及连接是否在重试。

我是一个刚刚加入国企工作的大学生，参加工作了以后才发现许多的工作可以使用Codex也能做到用Codex完成。Claude Code和Codex这类工具给了所有人无论是工作还是创造还是做自己喜欢的事一种很好的工具。因为我今后也会长期使用Codex，进而我会持续使用和改进我目前开发的这款简易版本的Codex监控台。所以我希望走过路过的大家多多支持一下我的项目，大家可以随时获取我最新更新的这款小工具，也可以克隆仓库并改进为适合自己用的工具，只要有人能用得上就是对我最大的鼓励！欢迎大家提出意见！

</details>

本项目由社区独立开发，与 OpenAI 无隶属关系。自 v0.1.1 起采用 [MIT 许可证](LICENSE)，v0.1.0 归档沿用当时的许可条款。
