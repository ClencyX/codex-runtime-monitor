# Changelog / 更新记录

## v0.1.16 — 2026-12-29

**Happy holidays! 🎄🎉**

### What's new

- **Back up quota records.** Choose **Account quota → Save quota records as…** to save a local ZIP. Enable automatic backups to save changed records on startup. Keep these unencrypted files private.

  ![Save quota records as… and the confirmation after a successful save](docs/images/quota-save-en.png)

- **Review older usage.** Turn on **Include backups in quota calculations** to view saved and recent records together. Overlapping records count only once.

  ![Quota backup folder, automatic backups and the option to include backups in calculations](docs/images/backup-settings-en.png)

- **See more detail in Weekly actual.** A **Cross-cycle estimate** shows a group total across a quota reset. A **Quiet period estimate** shows usage for a single turn or a group when the available readings support it. Both count toward the session total.
- **Open older sessions from compressed logs.** The monitor reads Codex `.jsonl.zst` files directly without modifying them.
- Further improved quota calculations.
- Fixed cases where historical totals disappeared after a quota reset or group totals were missing while scrolling.

> **Known issue.** Including backups can hide recent weekly usage totals for some sessions. Turn off **Include backups in quota calculations** to return to the recent view. Your backup files stay in place.

---

**假期快乐！🎄🎉**

### 更新内容

- **新增「另存额度记录」。** 在「账户额度记录」中选择文件夹，即可将本机记录保存为 ZIP。启用自动备份后，监控会在启动时保存有变化的记录。ZIP 未加密，请妥善保管。

  ![账户额度记录中的另存按钮和保存成功提示](docs/images/quota-save-zh.png)

- **支持回看更早的额度记录。** 开启「结合备份数据计算额度」后，可在同一张表中查看备份和近期记录，重复记录只计一次。

  ![额度记录备份设置中的存储位置、自动备份和结合备份数据计算额度开关](docs/images/backup-settings-zh.png)

- **「实际周耗」新增两种推算。** 「跨周期合计推算」显示跨越额度重置的多轮合计。「静置推算」根据可核验的读数显示单轮用量或整组合计。两种推算均计入表头合计。
- **支持读取压缩会话日志。** 无需手动解压，即可查看 Codex 已压缩的 `.jsonl.zst` 会话记录，原文件保持不变。
- 进一步优化额度计算逻辑。
- 修复了部分会话在额度重置后历史合计消失、滚动表格时分组合计显示不完整等问题。

> **已知问题**　部分会话开启「结合备份数据计算额度」后，近期的实际周耗合计可能暂时不显示。关闭该选项即可回到近期视图，备份文件会保留。

## v0.1.15 — 2026-12-20

### What's new

- **See when GPT-6.3 Astra is using Persistent mode.** The task row shows **Persistent（∞）** when the logs confirm this mode. Expand the task to see each step’s recorded reasoning level. If a step has no recorded level, hover over **∞** for an explanation.
- **New “Posting” status for weekly usage.** Weekly usage, estimates and token counts for related turns stay visible until the whole group expires.
- Further improved quota calculations.
- Fixed incorrect reasoning levels and missing weekly usage totals in some cases.

---

### 更新内容

- **支持识别 GPT-6.3 Astra 的 Persistent 模式。** 日志确认后，主任务行显示 **Persistent（∞）**。展开任务可查看每一步的推理等级。未记录等级的步骤显示 **∞**，悬停可查看说明。
- **实际周耗新增「入账中」状态。** 相关轮次的周耗、预估和 Token 明细按组保留，到期后整组隐藏。
- 进一步优化额度计算逻辑。
- 修复了部分推理等级显示错误、周耗合计缺失等问题。

## v0.1.14 — 2026-12-18

### What's new

- **Find running sessions at a glance.** The session picker shows the number of running sessions and lists them first. A teal dot marks each running session. A check mark identifies the session you’re viewing. Status updates in place while the list is open. Reopen it to refresh the order.
- **Spot possible delays in weekly usage.** A group shows **Awaiting posting** in orange when its actual usage is less than half the sum of its settled estimates and the gap exceeds 0.02 percentage points. If the totals up to the official cutoff are close and later groups exceed their estimates, the label may change to **Cross-group posting?** Estimate errors can cause the same pattern. Neither label changes the totals.
- Fixed issues with weekly usage attribution, settlement status and session switching.

---

### 更新内容

- **切换会话时一眼看出哪些还在运行。** 列表顶部显示运行中的会话数，打开时这些会话排在前面。青色圆点和「运行中」标明任务状态，勾选表示正在查看的会话。列表展开时状态实时更新，位置保持不变，下次打开时再排序。
- **实际周耗明显偏低时提示「等待延迟入账」。** 一组多轮任务的实际周耗不足已结算预估合计的一半，且相差超过 0.02 个百分点时，合计下方会显示橙色提示。如果截至官方统计时间的实际与预估合计接近，后续分组的实际周耗又高于预估，提示可能改为「可能存在跨组补录」。预估误差也可能触发提示，两种提示都不改变统计结果。
- 修复了周耗归属、结算状态和会话切换中的多处问题。

## v0.1.12 — 2026-12-16

### What's new

**This is a major update. For the first time, Codex Runtime Monitor can measure the exact share of a weekly allowance used by a turn or group of turns when official readings isolate that work.**

Around the [release of GPT‑6.3 Astra](https://openai.com/index/introducing-gpt-6-3-astra/), OpenAI began bringing Chat and Work together. [ChatGPT and Codex now share an allowance](https://help.openai.com/en/articles/20001625-understanding-chatgpt-and-codex-shared-usage-limits) as the change rolls out to eligible accounts. If you run several Codex sessions while using ChatGPT, a one-point drop in the account balance tells you little about any one task. **v0.1.12 can read a separate cumulative percentage for each main session.**

#### What does the official reading measure?

In the ChatGPT desktop app, go to **Codex → Settings → Usage & billing → Analytics → Top chats**. On supported accounts, the monitor uses the same data as [Top chats for personal accounts](https://github.com/openai/codex/pull/45768). Each reading expresses **usage posted to that session as a percentage of the current full weekly limit**. One real response returned `0.816722138317757%`. The table shows `0.82%` and uses the unrounded number for calculations.

Session queries are **off by default**. Open **⚙ Settings → Data collection → Session usage** and select **Enable checks**. Once enabled, the monitor uses your local Codex sign-in to call `POST https://chatgpt.com/backend-api/wham/usage/thread_usage/query_v2`. It matches each `thread_id` to the included plan’s `weekly_limit_percent` and reads the batch cutoff from `data_as_of`. The request body contains only the main session ID, creation time and known descendant IDs. The monitor queries each session with its subagents and counts the returned total once. This [client endpoint](https://github.com/openai/codex/blob/main/codex-rs/backend-client/src/client/task_usage.rs) may change.

**Interval usage in percentage points = later session percentage − earlier session percentage.** The readings must be complete and comparable for the same account, plan, session and weekly cycle. Local records must cover the interval, with no late or expired usage from other periods affecting the difference. If the interval covers exactly one complete turn, the difference belongs to that turn. If it spans several turns, only the group total is known.

#### Why use a rolling window and a 45-minute delay?

Some sessions return partial totals. We saw totals fall while a session was idle, and other totals rise after the last task finished. The monitor uses a provisional rolling window to line these readings up with local activity.

![Example timeline. The 14:30 query returned a 13:00 cutoff. The inferred seven-day window ends at 12:15.](docs/images/weekly-window-v0.1.12-en.svg)

- **Checked** is when the monitor fetched the reading. **As of** is the cutoff OpenAI reported for that batch. In the example the two times are 90 minutes apart. The monitor checks about every five minutes while running and may receive the same batch repeatedly.
- **Posting delay** allows for usage that has yet to appear. For a cutoff `T`, the monitor currently ends the comparison at `T − 45 min` and looks back seven days. It starts at `T − 168 h 45 min` or the session’s creation, whichever is later. The full window spans **168 hours**.
- **Why 45 minutes?** We replayed seven batches across 11 local sessions. In two sessions with falling totals, extending the lookback beyond seven days by 38–47 minutes reproduced the order in which earlier activity left the window. We also compared 53 readings and 37 comparable pairs with local estimates. Several delays fit parts of the data. We chose 45 minutes to keep a seven-day span. **This is a local assumption. Actual posting delays vary.**

For a rolling total, `change = new usage posted + late postings − expired usage`. **Forward** uses later minus earlier when only new work enters. **Reverse** uses earlier minus later when only older work leaves. **Initial total** can cover the first partial reading if local turns cover its window. A **Combined estimate** may replace earlier groups when late postings are hard to separate from new work. If both ends change, the monitor avoids assigning the net movement to a single turn.

#### Changes in this version

1. **Compare Weekly est. ≈ and Weekly actual side by side.** Both totals appear on the last turn of a group. They stay below the header as you scroll until the group leaves view. When a cutoff falls inside a task, open **Time intervals** to see the measurable portion.
2. **See coverage in the two-line header.** Both denominators include all locally retained turns in the session, including running and terminated turns. Each column counts its own results and adds shared totals once. The question mark explains the window and readings. On weekly-only plans, the collapsed panel shows estimates for the current and previous turns.

   ![Demo data. Five turns have estimates and four have results in Weekly actual.](docs/images/turn-records-v0.1.12-en.png)

   *Compare the same two turns. The estimates at 11:20 and 11:50 add up to `*0.88%`. The forward calculation gives `2.1035% − 1.2500% = 0.8535%`, displayed as `0.85%`. The header totals cover different sets of turns, 5/5 and 4/5.*

3. **Review verified readings offline.** The monitor keeps the original cutoff, shows when the refresh failed and resumes updates on reconnection. A one-second discrepancy in the creation time of the same session on the same account and plan no longer hides previous totals.
4. **Track parallel work and subagent use.** Estimates include linked workers in the parent turn and skip inherited duplicates and automatic safety reviews. The monitor checks unusual changes by model or model mix and recovers earlier turns from large logs in chunks.
5. **Inspect subtask sessions separately.** Under **Current session**, select **Show subtask sessions**. It defaults to off and is saved separately from the internal review filter. Calls and replies remain visible in the parent session even when subtasks are hidden from the list.

   ![Demo session selector with subtasks enabled and internal reviews hidden.](docs/images/session-v0.1.12-en.png)

6. **New Settings panel.** Open the gear in the upper-right corner. If session usage is off, **Open settings** above the turn history takes you straight to its switch.
   - **Data collection** lists the requirements for account quota, session usage and network traffic. Each switch works independently and takes effect immediately.
   - **Display and alerts** lets you choose a language and color mode, set the inactivity alert and rearrange panels. The monitor remembers your choices.

   ![The Settings panel with all three data sources enabled and the display and alert controls below.](docs/images/settings-en.png)


[Enable session queries and review what is shared](README.md#weekly-usage)

---

### 更新内容

**这是一次重要更新。Codex 运行监控首次能在满足条件时，用官方会话读数准确统计一轮或连续多轮任务消耗的周额度。**

[GPT‑6.3 Astra 发布](https://openai.com/index/introducing-gpt-6-3-astra/)前后，OpenAI 开始将 Chat 与 Work 合并，用户可以在同一对话里提问和执行任务。适用账户也开始逐步启用 [ChatGPT 与 Codex 共享额度](https://help.openai.com/en/articles/20001625-understanding-chatgpt-and-codex-shared-usage-limits)。当你同时在 ChatGPT 和几个 Codex 会话中工作时，账户总额度下降 1 个百分点，单看余额很难知道哪个任务用了多少。**v0.1.12 可以直接读取每个主会话各自的累计占比。**

#### 官方读数是什么，怎样用它算周耗？

在 ChatGPT 桌面端，打开 **Codex → 设置 → 使用情况和计费 → 分析 → 聊天用量排行**。对支持此功能的账户，监控使用与[个人版排行](https://github.com/openai/codex/pull/45768)相同的会话用量数据。这里的百分比表示**该会话已入账的用量占当前完整周限额的比例**。例如一次实测返回 `0.816722138317757%`，界面显示 `0.82%`。计算使用舍入前的读数。

会话查询**默认关闭**。点击右上角的 **⚙ 设置 → 数据采集 → 官方会话用量查询**，确认查询范围并选择「启用查询」。启用后，监控用本机 Codex 登录态调用 `POST https://chatgpt.com/backend-api/wham/usage/thread_usage/query_v2`，按 `thread_id` 匹配返回结果，读取套餐内用量的 `weekly_limit_percent` 和整批数据的统计截止时间 `data_as_of`。请求正文仅包含主会话 ID、创建时间和已知后代会话 ID。主从会话按组查询，主会话累计只计一次。[桌面端使用的接口](https://github.com/openai/codex/blob/main/codex-rs/backend-client/src/client/task_usage.rs)可能变化。

**区间实际周耗（百分点）＝ 后一次会话累计占比 − 前一次会话累计占比。** 同一账户、套餐、会话和周额度周期内，前后读数完整可比，本地记录覆盖整个区间，且没有其他时段的补录或移出影响差值时，才能据此准确归属。若两次读数之间恰好完成一轮任务，就能得到该轮用量。若完成了多轮，只能确定这些轮次的合计。

#### 为什么有「官方窗口」和 45 分钟延迟？

部分会话只返回部分累计。我们观察到，有些会话没有新任务，累计值却会下降，另一些会话在任务结束后仍有用量补入。因此，监控用一个暂定的滚动窗口，把官方读数与本地轮次对齐。

![演示时间轴。查询时间 14:30，统计截至 13:00，推算窗口截至 12:15，向前覆盖 7 天。](docs/images/weekly-window-v0.1.12-zh.svg)

- **「本次查询」**是监控取得数据的时间，**「统计截至」**是官方返回的批次时间。图中 14:30 查询到截至 13:00 的数据，相差 90 分钟。监控运行期间约每 5 分钟查询一次，同一批数据可能被多次读到。
- **入账延迟**是监控为尚未入账的用量预留的时间。以官方统计截止时间 `T` 为基准，暂取 `T − 45 分钟` 为终点，再向前回看 7 天。起点为 `T − 168 小时 45 分钟`，最早从会话创建时算起。完整窗口宽度为 **168 小时**。
- **参数依据**来自本机 11 个会话、7 批数据的回放。在两个观察到累计下降的会话中，向前回看 7 天再多退 38～47 分钟，能复现样本移出的先后顺序。另用 53 个累计读数、37 对可比读数与本地预估对照，多种延迟都能解释部分变化。监控暂选范围内的 45 分钟，同时前移窗口两端，保留 7 天跨度。**这是一项本地假设，实际入账延迟会变化。**

滚动窗口内，`累计变化 = 新任务入账 + 历史补录 − 移出用量`。仅有新增时用后值减前值做**正向推算**，仅有移出时用前值减后值做**反向推算**。首笔部分累计能与本地完整轮次对应时，显示**首笔累计推算**。若新增和补录难以分开，监控可能将已有分段改为**合并推算**。两端同时有任务时，不把净变化强分给某一轮。

#### 本版更新

1. **并排查看预估周耗和实际周耗。** 多轮共用一组读数时，两项合计放在该组最后一轮。向下滚动时，合计会停留在表头下方，直到整组移出。读数落在任务中途时，可在「时段明细」查看能确定的区间用量。
2. **双层表头显示覆盖轮数。** 分母是本机保留的当前会话全部轮次，包括进行中和已终止的任务。两列分别统计有数值的轮次，多轮合计只加一次。右下角的问号解释窗口和各项读数。仅有周额度时，折叠面板显示本轮和上一轮的预估周耗。

   ![当前会话每轮记录，5 轮有预估、4 轮有实际周耗。演示数据。](docs/images/turn-records-v0.1.12-zh.png)

   *读图时请比较同一组。图中 11:20 和 11:50 两轮的预估合计为 `*0.88%`，正向推算为 `2.1035% − 1.2500% = 0.8535%`，显示 `0.85%`。表头的 5/5 和 4/5 覆盖轮次不同。*

3. **断网后可回看已核对的缓存。** 保留原统计截止时间，另标刷新失败时间。重连后继续更新。修复了同一账户、套餐和会话的创建时间相差 1 秒时，历史合计可能消失的问题。
4. **完善并行任务和子智能体的用量统计。** 已关联的工作子任务计入所属主轮，跳过继承的重复记录和自动安全审查。监控按模型或模型组合核对异常增量，并从大日志中分块补齐历史轮次。
5. **可单独查看子任务会话。** 在「正在查看的会话」勾选「显示子任务会话」即可。默认关闭，与内部审查会话的显示设置分别保存。隐藏子任务会话时，主会话仍会显示相应的调用与回复。

   ![显示子任务会话，独立保留内部审查会话筛选。演示数据。](docs/images/session-v0.1.12-zh.png)

6. **新增设置面板。** 点击右上角的齿轮即可打开。未启用会话用量查询时，也可在「当前会话每轮记录」中点击「前往设置」，直接定位到对应开关。
   - **数据采集**列出官方账户额度查询、官方会话用量查询和网络流量采集的使用条件。三项可以独立开关，立即生效。
   - **界面与提醒**集中管理语言、颜色模式、无活动提醒和模块顺序。下次打开时会保留你的选择。

   ![设置面板中的数据采集、界面与提醒。演示中已开启三项采集。](docs/images/settings-zh.png)


[查看启用方法和数据范围](README.zh-CN.md#weekly-usage)

## v0.1.10 — 2026-12-08

### What's new

1. Account Quota Records shows input, output and cached input tokens for each turn. **Show tokens** toggles all three columns. The table uses centered cells and gives more room to the task name and weekly quota.
2. Each observed weekly quota decrease is shared across local turns in proportion to their weighted token usage, even when turns overlap across sessions or several short turns finish before the next decrease. Estimates show two decimal places and an asterisk. A turn stopped before reporting any tokens shows a dash and lets other turns settle. The estimate assumes all quota usage comes from this machine.
   - For each turn in a settlement interval, use token **increments**: `W = M × [(input − cached input) + 0.05 × cached input + 5 × output]`. Input includes cached input. The model factor `M` is 4 for `gpt-6.2-astra` and 1 for other models.
   - `Estimated weekly use per turn = Σ (interval drop in percentage points × turn weight W / total weight of all local turns in that interval)`. For example, if the quota drops by 1 percentage point and a turn accounts for one quarter of the weight, its share is 0.25 percentage points. The coefficients are local estimation assumptions.
3. Reduce memory use in the Codex Runtime Monitor window.
   - The current session’s turn table loads 20 rows initially and keeps at most 40 rows rendered as you scroll. Older records remain available.
   - Recent Activity automatically opens the newest turn in each session and collapses earlier turns. Expand an older turn to read its activity.
4. Drag the bottom edge of the quota, connection and recent activity panels to give their tables more space. Each panel remembers its height. It starts at its original expanded height and stops growing when all rows fit or the panel reaches twice that height, whichever comes first.

![Current session turn records with token columns and weekly estimates (demo data)](docs/images/turn-records-v0.1.10-en.png)

---

### 更新内容

1. 账户额度记录新增每轮输入、输出和缓存输入 Token。「显示 Token」开关统一控制三列。表头与内容居中，重新分配了任务、备注和周额度消耗列的宽度。
2. 每次观测到周额度下降，按同一区间内各轮的加权 Token 比例分摊，支持跨会话并行，也支持连续多个小任务共用一次降幅。预估周耗保留两位小数，以星号标识。明确叫停且没有 Token 记录的轮次显示「—」，其余轮次照常结算。估算仅在额度消耗均来自本机时有参考意义。
   - 每个结算区间取本轮的 Token **增量**计算权重：`W = M × [(输入 − 缓存输入) + 0.05 × 缓存输入 + 5 × 输出]`。输入已包含缓存输入。模型系数 `M` 对 `gpt-6.2-astra` 取 4，其他模型取 1。
   - `本轮预估周耗 = Σ（区间周额度降幅 × 本轮区间权重 W ÷ 同区间本机所有轮次权重之和）`。例如，周额度下降 1 个百分点，本轮占区间总权重的四分之一，就分得 0.25 个百分点。上述系数均为本地估算假设。
3. 降低 Codex 运行监控窗口的内存占用。
   - 当前会话每轮记录首批加载 20 行，滚动时按需加载，表格中最多保留 40 行。更早的记录仍可回看。
   - 每个会话的「最近活动」自动展开最新一轮，之前轮次自动折叠，点击即可回看。
4. 账户额度记录、连接记录和最近活动面板支持拖动底边调高，仅表格或列表区域随之伸长，各面板分别记住高度。原展开高度为下限，全部记录可见或面板达到原高度两倍时停止拉伸，以先达到者为准。

![当前会话每轮记录，含 Token 三列和预估周耗（演示数据）](docs/images/turn-records-v0.1.10-zh.png)

## v0.1.8 — 2026-12-03

### What's new

1. Added monitoring support for tasks that use subagents.
   - The session dropdown lets you open a subagent session directly and see which parent session it belongs to.
   - In the parent task’s **Recent Activity** panel, expand a `spawn_agent` call to see the subagent’s status, elapsed time, model, and activity.
   - The parent task’s **Recent Activity** timeline shows when the parent session received messages and final replies from subagents.
2. Fixed an issue where the monitor window stayed open after you confirmed **Exit Monitor**.

---

### 更新内容

1. 新增对子智能体任务的监控支持。
   - 在会话下拉列表中，可以单独查看子智能体会话及其所属主会话。
   - 在主任务的「最近活动」中，展开 `spawn_agent` 调用，可以查看对应子任务的状态、耗时、实际使用的模型和活动记录。
   - 在主任务的「最近活动」时间线上，可以看到主会话何时收到子智能体的消息和最终回复。
2. 修复点击「退出监控」并确认后，监控窗口未自动关闭的问题。

## v0.1.7 — 2026-11-19

- Fixed incorrect or missing per-turn account quota consumption for the 5-hour and weekly windows.
- Fixed the default window width so the dashboard opens at its full content width.

- 修复每轮 5 小时和周额度消耗统计不准确或缺失的问题。
- 修复默认窗口宽度，使监控打开时能完整显示功能面板的最大宽度。

## v0.1.6 — 2026-11-13

- Improved Codex TCP/UDP traffic attribution and fixed cases where unrelated UDP traffic could be counted as Codex traffic.
- The traffic chart no longer connects missing samples with a dashed line when the gap exceeds 10 seconds.
- Fixed automatic following switching to a chat that was only opened or preparing; it now follows the session whose task started most recently.
- Fixed elapsed durations being truncated in Recent activity in some layouts.
- Improved task-title reading in account quota records when messages contain empty content blocks.

完善 Codex TCP/UDP 流量归属，修复部分情况下将无关 UDP 流量计入 Codex 的问题。流量趋势图超过 10 秒的采样缺口不再用虚线连接。修复仅打开或准备会话就触发自动跟随的问题，改为跟随最近开始执行任务的会话。修复部分布局下“最近活动”耗时显示不全的问题。改进消息包含空内容块时账户额度记录中的任务标题读取。

## v0.1.5 — 2026-11-10

Manual update checks and a bilingual visual feature tour. / 手动检查更新与中英文图文功能介绍。

- Added a local version display and an explicit, user-triggered check for the latest stable GitHub Release. Startup and background monitoring do not check automatically.
- Added numeric version comparison, publication dates and release/download links. Checks use a fixed anonymous endpoint, bounded responses, timeouts, shared in-flight requests and a 30-second result cache. Failed checks never report that the application is up to date. Downloads and installation remain manual.
- Clarified that monitoring data stays local: no conversation content, task/tool records, working directories or traffic statistics are uploaded, and no telemetry is collected. Documented official quota queries and user-triggered GitHub requests separately.
- Rebuilt the English and Chinese README with language-matched full-window screenshots, feature details and actual UI animations generated from synthetic data. Added a reproducible local-only capture tool.
- Removed four unreferenced legacy screenshots from the current source tree; historical releases and commits remain available.
- Corrected outdated account-summary and App Server descriptions, and translated the remaining English quota-table status.
- 139 automated tests passed on Windows with Node.js 24.19.0. Isolated-browser checks covered both languages, narrow layouts, update success/failure, all panels and zero external page requests during documentation capture.
- Retained the standard MIT License and source-based distribution. Existing releases and tags are preserved.

新增底部手动检查更新：仅用户点击时匿名查询 GitHub 正式版信息，在本机比较版本，提供日期与下载入口，不自动安装。完善“不上传监控数据、无遥测”的声明，同时说明官方额度查询和 GitHub 请求的联网范围。中英文 README 分别配套完整界面、功能截图与动态演示，全部使用合成数据。修正折叠额度摘要、App Server 和英文状态文案。保留历史版本和纯 MIT 许可证。

## v0.1.4 — 2026-11-08

Account quota records, customizable layout and interrupted-call diagnostics. / 新增账户额度记录、模块排序与调用中断诊断。

- Added 5-hour and weekly account balances, progress bars, collapsed summary rings and reset countdowns. Both windows independently turn red-orange below 10% remaining.
- Added official quota reads through the installed Codex executable using its existing sign-in: automatic queries at least 60 seconds apart, a manual refresh action, bounded request timeouts and log fallback. No model call or conversation is created.
- Prevented delayed, lower-usage log snapshots from rolling a balance back within the same quota window; fresh official reads can still apply genuine corrections.
- Added observed per-turn quota differences for the selected session. Concurrent activity is labelled; missing/stale boundaries, resets and corrections remain unknown instead of becoming fabricated consumption.
- Added persistent panel ordering with drag handles, up/down buttons, keyboard controls and restore-defaults. The session selector remains fixed, while existing panel state and scroll positions are preserved.
- Unified compact collapsed-card dimensions and placed layout, language and theme controls together in the header.
- Added exact-call diagnostics for code-mode host interruptions. Unreturned calls show completion unconfirmed with a stop/retry suggestion; a late return repairs the same row without declaring the whole task terminated.
- Updated English/Chinese documentation and retained the standard MIT License. This remains a source release without an installer.
- 134 automated tests passed on Windows with Node.js 24.19.0. Isolated-browser checks covered ordering persistence, drag/button/keyboard interactions, state preservation, toolbar alignment and light/dark quota colors.

新增 5 小时与周额度展示、恢复倒计时、折叠圆环、低于 10% 的红橙色提示及官方主动刷新。每轮记录为账户快照的观测差值，不是精确的单轮计费；多开或其他设备可能共同消耗。模块支持拖动、按钮和键盘排序并保存顺序，折叠卡片统一为紧凑布局。脚本宿主中断但调用未返回时显示“结束未确认”，保留真实未知状态，迟到返回后恢复同一行。继续采用纯 MIT 许可证。

## v0.1.1 — 2026-11-04

License-only release. / 仅变更许可及相关文档。

- Replaced the project-specific no-paid-redistribution license with the standard MIT License.
- Commercial use, modification, redistribution, sublicensing and selling copies are permitted under MIT.
- Updated the bilingual README, repository description and release information.
- Runtime behavior is unchanged. The v0.1.0 tag and source archives retain their original license text.

改为标准 MIT 许可证，移除禁止收费销售、收费分发及另行书面授权的附加限制。程序运行逻辑未变更；v0.1.0 历史标签和源码归档保留原有许可文本。

## v0.1.0 — 2026-11-03

Initial public source release. / 首个公开源码版本。

- Local Codex session monitoring independent of the agent loop.
- Task timing, first reply wait and time since the latest activity.
- Tool-call start/return merging, task history and explicit parent/child grouping.
- Retry, failure and transport-fallback summaries with expandable details.
- Codex-owned proxy traffic, process filtering and up to 30 minutes of chart history.
- Chinese/English interface, light/dark themes and collapsible panels.
- Millisecond source timestamps retained; readable integer-second duration display.
- Bilingual README files and screenshots rendered from synthetic demo data.
- Source-available license: commercial use permitted; paid redistribution requires separate written permission.
- 97 local automated tests passing on Windows with Node.js 24.19.0.

This version is distributed as source; no packaged installer is included.

本版以源码形式提供，尚无打包安装程序。详细功能、环境要求和使用边界见 [中文 README](README.zh-CN.md)。
