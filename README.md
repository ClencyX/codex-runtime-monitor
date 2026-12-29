# Codex Runtime Monitor

**English** · [简体中文](README.zh-CN.md)

[![Latest release](https://img.shields.io/github/v/release/ClencyX/codex-runtime-monitor?label=Release&color=007ec6)](https://github.com/ClencyX/codex-runtime-monitor/releases/latest) [![License: MIT](https://img.shields.io/badge/License-MIT-007ec6)](LICENSE) ![Platform: Windows](https://img.shields.io/badge/Platform-Windows-007ec6) ![npm dependencies: zero](https://img.shields.io/badge/npm_dependencies-zero-brightgreen)

[Download a release](https://github.com/ClencyX/codex-runtime-monitor/releases/latest) · [User guide in Chinese](使用说明.md) · [Changelog](CHANGELOG.md) · [Report an issue](https://github.com/ClencyX/codex-runtime-monitor/issues)

**Is Codex running a command, waiting for a subagent, or retrying a connection?** Keep a local window beside your editor to see elapsed time, the last recorded activity, and when each tool or subagent started and returned.

The monitor reads local Codex records independently of the agent. It needs no API key, model calls or progress reports from the agent. You can also check remaining quota and compare token counts and weekly usage across turns in a session.

[![A running Codex task with session controls, model, elapsed time, last activity and first reply wait](docs/images/dashboard-en.png)](docs/images/overview-en.png)

[Full dashboard](docs/images/overview-en.png) · [Chinese light theme](docs/images/overview-zh.png) · [Understand weekly usage](#weekly-usage)

*This guide covers source version v0.1.16. Screenshots and animations show the real interface with synthetic data and optional session queries enabled. The Release badge above tracks the latest published version on GitHub.*

## Quick start

Use **Windows with Windows PowerShell and [Node.js 24.x](https://nodejs.org/en/download)**. Your Codex client must write readable session logs on this machine. The monitor has been tested with PyCharm on Windows. Available details vary with the client's log format.

1. Download **Source code (zip)** from [Releases](https://github.com/ClencyX/codex-runtime-monitor/releases/latest) and extract the whole archive. There's no npm install or build step.
2. Double-click **`启动监控.cmd`**. The launcher prefers a standalone Edge window. If the window doesn't appear, open <http://127.0.0.1:47831/> in a browser.
3. Start a Codex task. The monitor follows the latest main session by default. Open the session list to see running sessions first, marked with a teal dot. A check mark identifies the session you're viewing. Choosing another session turns off **Follow the latest session**.

To stop monitoring, click **Exit monitor** at the bottom of the window or run `停止监控.cmd`. Your Codex tasks keep running.

**Upgrading? Exit the old monitor first.** Closing the window leaves the service running, so the launcher may reconnect to the old version. Extract the new ZIP to a separate folder and run `启动监控.cmd` from there.

<details>
<summary>Run from source, choose a data directory or change the port</summary>

```powershell
git clone https://github.com/ClencyX/codex-runtime-monitor.git
cd codex-runtime-monitor
node --version
node --disable-warning=ExperimentalWarning server.mjs --open
```

The default data directory is `%USERPROFILE%\.codex`. The monitor uses `CODEX_HOME` if set. You can also point just the monitor at another directory or port.

```powershell
$env:CODEX_MONITOR_HOME = 'D:\path\to\your\.codex'
node --disable-warning=ExperimentalWarning server.mjs --port 47832 --open
```

`CODEX_MONITOR_HOME` takes precedence. On a custom port, stop the service from that window. The stop script targets only the default port.

</details>

## Follow a task into its subagents

**Recent activity** groups file operations, commands and tool calls by turn. A call starts with a live timer and finishes with the duration on the same row. The latest turn opens automatically. Expand an earlier turn to review it.

![A running group of calls returns in place and retains the elapsed times](docs/images/activity-en.gif)

Expand `spawn_agent` to see the child’s model, operations and completion time. The parent records incoming messages and the final reply separately. In this example GPT‑6.3 Astra delegates a check to GPT‑6.2 Sol.

[![A parent session showing dispatch, the child model, a tool call and the final reply](docs/images/activity-en.png)](docs/images/activity-en.png)

Select **Show subtask sessions** at the top to inspect a child on its own. This setting and **Show internal review sessions** are saved separately. Hiding children from the list keeps linked activity and usage in the parent. When the log contains a structured plan, **Task steps** shows completed and upcoming steps.

<a id="weekly-usage"></a>

## How much quota did this turn use?

**Account quota** shows your remaining weekly allowance, the reset countdown and the last update. A five-hour allowance appears when the account provides one. Select **Show tokens** to see input, output and cached tokens. Input already includes cached input.

[![Account quota with estimates, actual usage, group totals and token counts](docs/images/quota-expanded-en.png)](docs/images/quota-expanded-en.png)

| What do you want to know? | Column | How to read it |
| --- | --- | --- |
| How much did the account use while this turn ran? | Weekly used | The difference between account readings at the start and end. Other sessions, ChatGPT and other devices can contribute. `0%` means no visible percentage-point change. |
| How was one drop shared across several tasks? | Weekly est. ≈ | Weighted tokens divide the drop across local turns. An asterisk marks an estimate. Use it only when all usage comes from Codex on this machine. |
| How much usage has been posted for this session? | Weekly actual | The monitor compares official totals for the same session. It shows one turn when the readings isolate it, or a group total when they span several turns. Later postings may change inferred results. |

**Compare the same group of turns.** In the example, the estimates at 11:20 and 11:50 total `*0.88%`. The forward calculation gives `0.85%`. Both totals stay under the header while you scroll through that group. The header shows 5/5 and 4/5 because the two columns cover different subsets of the five retained turns.

An orange **Awaiting posting** label flags a group whose actual usage falls well below its settled estimates. If the actual and estimated totals up to the official cutoff are close and later groups exceed their estimates, you may see **Cross-group posting?** instead. Estimate errors can produce the same pattern. Neither label changes the totals.

### Enable session queries (optional)

Open **⚙ Settings → Data collection → Session usage**, review the request details and select **Enable checks**. Session usage is off by default. It requires Codex signed in with ChatGPT and a readable local session database.

- The monitor asks OpenAI about the selected parent session and local parent sessions active in the past eight days. The request body contains only parent session IDs, creation times and known descendant IDs.
- Account quota, session usage and network traffic have separate switches. Changes take effect immediately and survive restarts. With account checks off, session totals still refresh. New breakdowns require a verified plan and weekly cycle.
- The service checks about every five minutes while running. Official batches may arrive less often. If a refresh fails, previously verified readings remain available. Collection stops when you exit the service.
- **Official window** is the period used to compare local records with the official total. For partial totals the monitor provisionally looks back seven days from 45 minutes before the **As of** timestamp. Late postings and shifts in the window can change group totals. Hover over the **?** at the lower right of the panel for details, or read the [worked example](CHANGELOG.md).
- **Cross-cycle estimate** shows the total for a group of turns spanning a quota reset. It counts toward the session total and is excluded from this week's increase.
- **Quiet period estimate** shows individual amounts when the records support them. Consecutive turns that can only be measured together share one subtotal, even when you scroll across pages. For nonconsecutive turns, check the subtotal above the table. The **Weekly actual** header counts each covered turn and adds the subtotal once. Conflicting readings remove the estimate. Confirmed usage replaces it.

[![Settings for data collection, quota backups, display and alerts](docs/images/settings-en.png)](docs/images/settings-en.png)

[![Collapsed panel with estimates for the current and previous turns and the remaining weekly allowance](docs/images/quota-collapsed-en.png)](docs/images/quota-collapsed-en.png)

On weekly-only plans, the collapsed panel shows estimates for the current and previous turns. Pending estimates temporarily show `0%` there. Expand the panel to see the status. If the account also provides a five-hour allowance, the summary shows five-hour usage.

### Save and use quota history

Expand **Account quota**, select **Save quota records as…** and choose a folder. The monitor saves the cached records for all local sessions to a ZIP file and uses the same folder to read backups.

[![Save quota records as… and the confirmation after a successful save](docs/images/quota-save-en.png)](docs/images/quota-save-en.png)

Open **Settings → Quota backups** to change the folder, check backup count and size, or enable the two options below. Both switches are independent and off by default.

[![Quota backup folder, automatic backups and the option to include backups in calculations](docs/images/backup-settings-en.png)](docs/images/backup-settings-en.png)

Turning off **Session usage** grays out the backup settings and preserves your choices. Turn it back on to edit them. You can still save existing records manually, and automatic backups continue if already enabled.

- **Back up quota records on startup** saves changed records at service startup and before daily cleanup. The monitor keeps the ZIP files until you remove them. No scheduled task is needed.
- **Include backups in quota calculations** deduplicates observations and applies each original reporting window. Scroll through all available turns in the selected session. Table totals can span multiple periods. The remaining balance still covers the current period. Larger histories take longer to load and use more memory. Turn this off to return to recent records.

The default folder is `codex-runtime-monitor/quota-backups/` under the Codex data directory. Keep these unencrypted ZIP files private. They include session IDs, timestamps, quota readings and token counts.

> **Known issue.** Including backups can hide recent weekly usage totals for some sessions. Turn off **Include backups in quota calculations** to return to the recent view. Your backup files stay in place.

<details>
<summary>See an example with backups included</summary>

The two turns from December 4 add 0.63% to the recent 2.10%, bringing **Historical weekly usage** to 2.73%. The 84% remaining at the top still refers to the current period.

[![Historical weekly usage covers seven turns while the balance shows the current period](docs/images/quota-history-en.png)](docs/images/quota-history-en.png)

</details>

## Investigate a wait or a network problem

**Check the last recorded event.** If a tool is still running, **Recent activity** shows when it started. Select a retry, failure or fallback count in **Tools & connections** to review events around that time. A quiet log alone cannot reveal model progress or identify the cause of a delay.

[![Retry records with timestamps and wait intervals](docs/images/connections-en.png)](docs/images/connections-en.png)

**Check the traffic trend.** With a compatible Clash Verge or Mihomo setup, watch all Codex processes or one PID over the last 1, 5, 10 or 30 minutes. Blue shows downloads, orange shows uploads and dashed lines bridge missing samples. The chart covers matched Codex proxy connections. Sessions running in the same process share a curve.

[![Codex upload and download rates, traffic totals and trend chart](docs/images/traffic-en.png)](docs/images/traffic-en.png)

<details>
<summary>Arrange panels, switch languages and check for updates</summary>

- Open the gear at the top right. Under **Display and alerts**, choose a language, color mode or inactivity threshold. Session names and task text stay in their original language.
- The session selector stays at the top. Under **Settings → Panel order**, select **Arrange panels**. Drag list items, use the arrows or choose **Drag in main window**. Task steps stay in a fixed position and appear when a session records a plan. Sampling continues while panels are collapsed. Drag the bottom edge of the quota, connection or activity table to change its height.
- Click **Check for updates** to check the latest GitHub release. The monitor never checks or installs updates automatically.

[![Display and alerts with panel ordering expanded, move buttons and the option to drag in the main window](docs/images/arrange-en.png)](docs/images/arrange-en.png)

[![Local version and manual update button](docs/images/updates-en.png)](docs/images/updates-en.png)

</details>

## Where does the data go?

The service listens only on `127.0.0.1`. It reads local logs and SQLite records without modifying your conversations. Task titles, session names and working directories may appear in the window. Check them before sharing screenshots. **The monitor collects no telemetry and does not upload prompts, tool output or traffic records.**

| Feature | Data and connections |
| --- | --- |
| Sessions and activity | Reads local JSONL, compressed session logs (`.jsonl.zst`) and SQLite in read-only mode. Coverage depends on log completeness and window history. |
| Account quota | Local snapshots and account limits queried through your signed-in Codex client. `CODEX_MONITOR_CODEX_BIN` selects the executable. `CODEX_MONITOR_QUOTA_DISABLED=1` disables active quota queries, including session queries. |
| Session usage | The optional query sends only the session metadata listed above in its request body. Credentials are used in memory. The local `cache/codex-runtime-monitor/quota-v2/` cache keeps readings and token samples for about 8 days and turn boundaries, status and links for about 16 days. Verified groups of settled turns and blocks of older unassigned turns below them keep their displayed usage, estimates and token counts until the last turn in the group is 8 days old, up to 16 days in total. Settled groups also store their subtotal and the information needed to verify it. The monitor keeps turn IDs, timestamps, amounts and checksums locally to verify quiet period estimates. Confirmed amounts used for these estimates expire with their supporting turn records, within 16 days. |
| Traffic and updates | Windows endpoints and a local Mihomo named pipe match TCP/UDP traffic. The chart retains up to 30 minutes and starts over on service restart. Manual update checks request public release information from GitHub. |

<details>
<summary>Development, tests and feedback</summary>

The monitor uses built-in Node.js modules, browser JavaScript and CSS, PowerShell and a small C# sampler. Run the regular tests in PowerShell from the project root.

```powershell
$tests = Get-ChildItem -File -Name -Filter '*.test.mjs' | Where-Object { $_ -ne 'network-native.test.mjs' }
node --disable-warning=ExperimentalWarning --test --test-concurrency=1 $tests
```

Run the Windows TCP/UDP integration test separately. It opens local sockets and checks which process owns each port. If loopback traffic is blocked, the test may time out. Press `Ctrl+C` if it stays open after the timeout.

```powershell
node --disable-warning=ExperimentalWarning --test network-native.test.mjs
```

To regenerate the documentation images with synthetic data, run this command on Windows with Edge installed. It replaces the generated files in `docs/images/`.

```powershell
node docs/render-screenshots.mjs
```

Open a [GitHub issue](https://github.com/ClencyX/codex-runtime-monitor/issues) with steps to reproduce, your environment and a redacted screenshot. Leave out session logs, login files and credentials.

</details>

<details>
<summary>Why I built this · A note from the author</summary>

I wanted a small window beside PyCharm. When my connection was unstable and Codex kept showing “Thinking,” I wanted to know how long I had waited, what had happened most recently and whether it was retrying the connection.

I am a university graduate who has just started working at a state-owned enterprise. It was only after I started working that I realized how many tasks I could use Codex to accomplish. Tools like Claude Code and Codex give everyone a great way to work, create, and pursue the things they enjoy. Since I plan to keep using Codex for the long term, I will also continue using and improving this simple Codex monitoring dashboard I have built. I hope everyone who comes across this project will support it. You can always get the latest version of this little tool, or clone the repository and adapt it to your own needs. Knowing that someone finds it useful is the greatest encouragement I could receive! Feedback and suggestions are always welcome!

</details>

This independent community project is unaffiliated with OpenAI. Version v0.1.1 and later use the [MIT License](LICENSE). The v0.1.0 archive retains its original license.
