<!-- Banner Image -->

<p align="center">
  <a href="https://github.com/all3n2601/deskhand">
    <img alt="Deskhand" height="128" src="./.github/resources/banner.png?v=1">
    <h1 align="center">Deskhand</h1>
  </a>
</p>

<p align="center">
  <a aria-label="License" href="https://github.com/all3n2601/deskhand/blob/main/LICENSE" target="_blank">
    <img alt="License: Apache-2.0" src="https://img.shields.io/badge/License-Apache%202.0-success.svg?style=flat-square&color=33CC12" />
  </a>
  <a aria-label="MCP" href="https://modelcontextprotocol.io" target="_blank">
    <img alt="MCP stdio server" src="https://img.shields.io/badge/MCP-stdio%20server-8A2BE2?style=flat-square" />
  </a>
  <img alt="Platforms" src="https://img.shields.io/badge/Platforms-macOS%20%7C%20Windows%20%7C%20Linux-lightgrey?style=flat-square" />
</p>

> Deskhand is a modified version of an Apache-2.0 licensed computer-use server; the original copyright notice is kept in `LICENSE`. It has its own binary, native-messaging hosts, extension ids and support folder, so it never collides with the project it started from.

Deskhand is an [MCP](https://modelcontextprotocol.io) server that lets a coding agent (Claude Code, Codex, T3 Code, Cursor or any other MCP client) use your computer the way a person does, **without taking it away from you**. It reads apps through their accessibility trees, acts by element id in the background so your mouse and keyboard stay yours, and drives tabs in your signed-in **Chrome** and **Zen** browsers.

It is built for working next to an agent all day: one shared runtime for every agent session, a strict mode that refuses anything that would interrupt you, browser tools that keep working while Zen is full screen on another Space, and health checks that say what is wrong instead of failing silently. No vision model is needed to interact.

### What Deskhand adds

| Feature | What it does | Platforms |
| ------- | ------------ | --------- |
| **Strict background-only mode** | `COMPUTER_USE_BACKGROUND_ONLY=1` refuses every fallback that would move your pointer, take focus or pop a window, with a `foreground_required` result instead | macOS, Windows, Linux |
| **Shared broker** | Every Claude Code, Codex and T3 session started through the launcher connects to one per-user runtime with one browser bridge; sessions keep their own tabs and clean up only their own | macOS |
| **Zen browser control** | The same browser tools as Chrome, through a Zen add-on: read, snapshot, fill, type, click, upload, press keys, frames, sign-in prompts, and take over or release your tabs | macOS |
| **Deep tools** | `observe_app`, `wait_for_state`, `edit_text`, `open_resource`, `list_windows`, `manage_window`, `get_media_state`, `media_control`, `menu_action`, and `structuredContent` error codes on every result | macOS, Windows, Linux (`manage_window`, `menu_action` macOS only, not advertised elsewhere) |
| **Health checks** | `deskhand doctor` reports permissions, bridges, extension versions, native hosts and processes, with fixes; the Chrome extension logs its last 200 connection events | macOS (doctor), Chrome |
| **Site-rule hardening** | Site patterns are normalized the same way in the servers and both extensions, so a rule cannot miss because of case, `*.` or a trailing dot | all |

Everything else (accessibility-first reading, background input, the agent pointer, zoom, OCR fallback, app and site policy, credential prompts) carries over from the codebase Deskhand builds on.

## Table of contents

- [Status board](#status-board)
- [Quick start](#quick-start)
- [How it works](#how-it-works)
- [Browser control: Chrome and Zen](#browser-control-chrome-and-zen)
- [Works alongside you](#works-alongside-you)
- [Apps and sites the agent may use](#apps-and-sites-the-agent-may-use)
- [Tools](#tools-50)
- [Benchmarks](#benchmarks)
- [Findings](#findings)
- [Capability matrix](#capability-matrix)
- [Why it works well](#why-it-works-well)
- [Troubleshooting](#troubleshooting)
- [Repository layout](#repository-layout)
- [Environment flags](#environment-flags)
- [Embedding in an app](#embedding-in-an-app)
- [Prompting your agent](#prompting-your-agent)
- [Contributing](#contributing)
- [Credits and license](#credits-and-license)

## Status board

Done in this fork:

- [x] Strict background-only mode (`COMPUTER_USE_BACKGROUND_ONLY=1`) that refuses foreground fallbacks with `foreground_required`
- [x] Deep tools (`observe_app`, `wait_for_state`, `edit_text`, `open_resource`, `list_windows`, `manage_window`, `get_media_state`, `media_control`, `menu_action`) and `structuredContent` on every result
- [x] Shared broker, so every Claude Code, Codex and T3 session uses one MCP runtime and one browser bridge
- [x] Chrome reconnect diagnostics: the extension keeps a log of its last 200 connect, disconnect, alarm and wake events
- [x] Zen read tools: `browser_list_tabs`, `browser_read`, `browser_snapshot`, `browser_form_snapshot`
- [x] Zen write tools: `browser_open_tab`, `browser_navigate`, `browser_type`, `browser_fill`, `browser_close_tab`
- [x] Zen interaction tools: `browser_click`, `browser_upload_file`, `browser_press_key`, `browser_use_tab`, `browser_release_tab`, `browser_frames`, `browser_request_credentials`
- [x] Zen page readers generated from the Chrome extension, with a CI check that fails while the copy is stale
- [x] Site rules normalized the same way in Swift, Rust and both extensions (case, leading `*.`, trailing dot)
- [x] Renamed to Deskhand, with its own binary, native hosts, extension ids, support folder and logo
- [x] macOS Finder and Zen read times re-measured on Deskhand (see [Benchmarks](#benchmarks))
- [x] Tool descriptions match what Zen supports (navigating and releasing tabs taken over with `browser_use_tab`)

Still open:

- [ ] Find the cause of the Chrome reconnect outage. It was seen once (over 150 s, after the bridge owner changed) and not reproduced since; the diagnostics log is in place for the next one
- [ ] Keep agent tabs across a server restart. The browser client id is random per process, so a restart leaves old agent tabs to close when their 180 s lease runs out
- [ ] Keep the broker running between sessions (for example under launchd) instead of exiting 5 s after the last client
- [ ] Get a Mozilla-signed build of the Zen add-on; the temporary add-on disappears whenever Zen restarts
- [ ] Re-measure Windows, Linux and the Chrome browser tools on Deskhand
- [ ] Publish signed release binaries, and pick an npm name: `deskhand` on npm belongs to an unrelated project

## Quick start

There are no Deskhand release binaries yet, and the `deskhand` package on npm is an unrelated project, so do not install it with `npx`. Build from a checkout instead:

1. [Build from source](#build-from-source): `cd macos && swift build -c release` on macOS, `cd windows-linux && cargo build --release` on Windows and Linux.
2. Put the binary somewhere stable (`macos/.build/release/deskhand`, or copy it to `/usr/local/bin/deskhand`; `windows-linux/target/release/deskhand.exe` on Windows).
3. macOS only: run `deskhand request-permissions` once to be prompted for Accessibility and Screen Recording.
4. Register it with your agent, using the binary's absolute path:

```sh
# Claude Code. Add `--scope user` to register it for every project instead of just this one.
claude mcp add deskhand -- /usr/local/bin/deskhand
```

```sh
# Codex — writes the entry below into ~/.codex/config.toml for you (needs a Codex CLI
# with `codex mcp`; check with `codex mcp --help`)
codex mcp add deskhand -- /usr/local/bin/deskhand
```

```toml
# Codex — ~/.codex/config.toml, if you would rather edit it yourself
[mcp_servers.deskhand]
command = "/usr/local/bin/deskhand"
```

```json
// Cursor — ~/.cursor/mcp.json (every project) or .cursor/mcp.json (one repo)
{ "mcpServers": { "deskhand": { "command": "/usr/local/bin/deskhand" } } }
```

5. For browser control, set up [Chrome and Zen](#browser-control-chrome-and-zen).
6. Check everything with `deskhand doctor` (macOS).

Then ask: _"Open Safari, find the cheapest flight to Denver on Tuesday and put it in a note."_ The agent reads the UI with `get_app_state`, acts by element id, and verifies with `screenshot`.

## How it works

```mermaid
flowchart LR
  S1["Claude Code session"] --> L
  S2["Codex session"] --> L
  S3["T3 Code session"] --> L
  L["t3-only-deskhand-mcp.sh<br/>(one broker-adapter per session)"] --> B["Broker daemon<br/>(one per user)"]
  B --> W["Deskhand worker"]
  W --> A["Accessibility / UI Automation / AT-SPI<br/>apps, windows, screenshots"]
  W --> CB["Chrome bridge"] --> CH["native host"] --> CE["Chrome extension"]
  W --> ZB["Zen bridge"] --> ZH["zen-native-host"] --> ZE["Zen add-on"]
```

Each agent session is an **adapter**. All adapters share one owner-only Unix-socket **broker**, which runs a single **worker**, remaps colliding JSON-RPC ids, scopes browser sessions per adapter, and closes only that adapter's tabs when it disconnects. If the worker crashes, the next request starts a new one. The broker exits five seconds after the last adapter leaves.

### T3-only launcher

`scripts/t3-only-deskhand-mcp.sh` accepts a launch only when its environment or parent processes belong to T3 Code, and exits with status 78 anywhere else. Point T3's provider MCP registrations (Claude Code and Codex) at it, and do not also register the raw binary globally. Give every registration the same `env`: the broker keeps the environment of whichever client started it.

```toml
# ~/.codex/config.toml
[mcp_servers.deskhand]
command = "/path/to/deskhand/scripts/t3-only-deskhand-mcp.sh"
env_vars = ["T3CODE_THREAD_ID", "T3CODE_CLI_PATH"]
env = { COMPUTER_USE_BROWSER = "1" }
```

### Health check

```sh
macos/.build/release/deskhand doctor
```

It reports permissions, bridge and extension versions, native-host manifests, Deskhand processes, overlay windows and provider registrations, with concrete fixes. [docs/reliability.md](docs/reliability.md) has the lifecycle guarantees and the recovery runbook.

## Browser control: Chrome and Zen

The `browser_*` tools drive your real, signed-in browsers. Chrome is the default; pass `browser: "zen"` to use Zen (macOS). Both extensions talk to Deskhand over native messaging, so no remote-debugging port is opened.

### Chrome

1. `chrome://extensions` → Developer mode → **Load unpacked** → select `chrome-extension/`.
2. Register the native-messaging hosts: `deskhand install-native-host`, or from a checkout `sh chrome-extension/install.sh` (macOS/Linux) / `powershell -File chrome-extension/install.ps1` (Windows). Point `COMPUTER_USE_PATH` at the binary if it is not in the default build location.

The agent works in its own labelled **Deskhand** tab group and leaves your tabs alone unless you hand one over with `browser_use_tab`. The standalone server's host is `dev.deskhand.desktop`; an app that bundles Deskhand registers `dev.deskhand.embedded`, and the extension serves both at once. If the tools say the extension is not connected, run `deskhand check-native-host` in an ordinary terminal; it looks the host up the way Chrome does and names the step that fails ([details](docs/browser-tools.md#chrome-native-messaging-troubleshooting)).

### Zen (macOS)

1. Run `deskhand install-native-host`; it also writes Zen's Mozilla native-messaging manifest (`dev.deskhand.zen`).
2. Open `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on** → select `firefox-extension/manifest.json`. Temporary add-ons disappear when Zen restarts; a permanent install needs a Mozilla-signed XPI (**Add-ons and themes → Install Add-on From File**).

Zen runs the Chrome extension's page readers through `tabs.executeScript`, so the tools return the same text, snapshots and form fields whatever Space or full-screen state Zen is in. `screenshot(app: "Zen")` captures the active page's viewport through the same add-on when the window is full screen on another Space.

| | Chrome | Zen |
| --- | --- | --- |
| Tabs the agent sees | its own tab group; `all: true` for every tab | every tab; unloaded (💤) tabs are marked and cannot run scripts until opened |
| New tabs | in the agent's tab group | in the background, no group |
| Navigate | tabs it opened or took over | tabs it opened or took over |
| Click | real mouse input through the debugger, page events as fallback | page events by snapshot index only; some pages ignore them |
| Press a key | real key events | the key event plus its default effect (Backspace, Enter, Tab) |
| Upload | Chrome debugging bridge | `DataTransfer`, sent in base64 chunks (25 MB total) |
| Frames | same-origin frames | every frame, cross-origin included (`zf…` ids) |
| Close a taken-over tab | released, not closed | released, not closed |
| `browser_select_tab`, `browser_close_all_tabs`, `browser_preserve_tab` | yes | Chrome only |

Typing refuses password fields in both, `browser_request_credentials` opens the same sign-in prompt in both, and site rules apply to every frame. `firefox-extension/page-scripts.js` and the Zen prompt files are generated from `chrome-extension/background.js`: after changing a page reader there, run `node scripts/build-zen-page-scripts.mjs` (CI fails while the copy is stale).

Wait rules, snapshot scoping, safe retries and the indicator failsafe are in [docs/browser-tools.md](docs/browser-tools.md).

## Works alongside you

The agent has its own pointer; yours stays yours.

**macOS — guaranteed.** Every action goes through accessibility (press, set value, select text, show menu, scroll bars) or through events addressed to the target app's process and window. The server never moves your pointer, never posts into the system-wide input stream, and never holds or blocks your input, so you can keep clicking and typing in other apps while the agent works — even in the same app, on another window. Events come from a private source, so a modifier you are holding does not leak into the agent's clicks. The target app may be brought forward when that is the point of the step (`activate_app`, or handing you a password field), but not on every action.

Command shortcuts sent to a background app run through its menu bar (macOS gives menu key equivalents only to the front app), so `cmd+W`, `cmd+S` and the like work without bringing it forward. A minimized window, or a hidden app, is moved for the moment it needs pixels or input (typing, a coordinate click, a screenshot, OCR) onto an invisible display, where it works while nobody sees it; it is minimized or hidden again after 20 idle seconds, when another app's window needs the display, or when the server exits. If you bring the app up yourself meanwhile, its windows come back on screen where they were. Accessibility actions on such a window (press, set value) need none of this. `COMPUTER_USE_PARK_WINDOWS=0` turns it off, and those actions then return an error asking for the window to be restored.

The exceptions refuse instead of borrowing your pointer: a click, hover or scroll with no target app (coordinates over the desktop before any `get_app_state`), and drags that leave the source window (between apps, or onto the desktop). The error says what to pass instead.

**Windows — best effort, reported.** Element presses (Invoke), `set_value`, `select_text` and scrolling through UI Automation's ScrollPattern never touch your pointer, and classic Win32 controls also take clicks, hovers, wheel and drags as posted window messages. Other UI (Chromium, Electron, WPF, UWP) only reacts to real mouse input, so those clicks, hovers and drags move your pointer, and `type_text`/`press_key` go to the focused window. Whenever the real pointer was used, the result says `via cursor`. A coordinate action on an element that another app's window covers is refused rather than clicking that window, and pointer and keyboard actions on a minimized window return an error asking for it to be restored (accessibility actions still work on it).

**Linux — pointer actions use it.** XTEST input moves the real pointer and goes to the focused window, and results say `via cursor`. Element actions through AT-SPI (press, set value, insert text, select) do not move it.

### Strict background-only mode

Set `COMPUTER_USE_BACKGROUND_ONLY=1` for an agent that must not interrupt the
user's foreground work. Background-safe accessibility actions, window-targeted
input and background browser operations continue. Before any fallback can move
the real pointer, borrow keyboard focus, activate a window, force a Chrome tab
forward or show an approval/credential popup, the server fails closed with a
`foreground_required` result. The caller can continue with another background
route or ask the user for a separate foreground handoff; an agent argument
cannot disable the process policy.

On Windows and Linux, some apps accept only real pointer or focused-keyboard
input. Strict mode deliberately refuses those actions instead of claiming they
ran in the background. Prefer element actions such as `click`/Invoke,
`set_value`, `select_text`, and element-targeted scrolling where the platform
supports them.

## Apps and sites the agent may use

You decide which apps and websites the agent may touch. Put a `policy.json` in the server's support directory (`~/Library/Application Support/deskhand` on macOS, `%LOCALAPPDATA%\deskhand` on Windows, `~/.local/share/deskhand` on Linux; `deskhand identity` prints it as `supportDir`), or point `COMPUTER_USE_POLICY` at a file anywhere. An app that [embeds](#embedding-in-an-app) the server under its own profile reads the file from its own support directory:

```json
{
  "apps": { "Keychain Access": "block", "com.apple.MobileSMS": "ask" },
  "sites": { "bank.example": "block", "mail.google.com": "ask", "*": "allow" }
}
```

- **`allow`**, **`ask`** or **`block`** per app or site. `ask` shows the user a prompt the first time the agent reaches for it (a system dialog for apps, a small Chrome window for sites), App approvals currently last for the shared worker process; site approvals are keyed by the browser session client ID. These are not per-action confirmations. An unanswered prompt counts as no after two minutes.
- **Apps** match their name or bundle id, ignoring case. The rule applies when the agent reads, captures or activates the app. Actions then target elements from a snapshot that was allowed.
- **Sites** match a host and all its subdomains, and the most specific pattern wins. They are checked on every browser action against the page the tab is showing at that moment, so following a link into a blocked site does not get around it.
- **`*`** sets the default, which is otherwise `allow`, so `{"apps": {"*": "block", "Notes": "allow"}}` is an allow-list.
- Changes apply at once, with no restart. A file that is not valid blocks everything rather than being ignored, so a typo cannot quietly turn a block into an allow.

This is a guard rail for an agent that follows its instructions, not a sandbox. A coordinate click lands wherever it points, and a whole-display screenshot shows every window.

## Tools (50)

macOS advertises all 50. Windows and Linux advertise 46: `manage_window`, `menu_action`, `file_picker_state` and `file_picker_choose` are macOS only, so they are left out of `tools/list` there (a direct call returns `unsupported`, and `run_steps` rejects them).

Native picker recovery: `file_picker_state`, `file_picker_choose` (macOS only). See [exact-file application uploads](docs/application-uploads.md) for verification and recovery limits. Browser upload uses the Chrome debugging bridge in Chrome; in Zen, files reach the snapshotted input through `DataTransfer` (see [Browser control](#browser-control-chrome-and-zen)).

| Area    | Tools                                                                                                                                                                                                      |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| See     | `list_apps`, `get_app_state` (with `query`), `observe_app`, `list_windows`, `get_media_state`, `screenshot`, `zoom`, `list_displays`, `wait_for_state`                                                    |
| Act     | `open_app`, `open_resource`, `click`, `right_click`, `hover`, `drag`, `scroll`, `type_text`, `set_value`, `edit_text`, `select_text`, `press_key`, `manage_window`, `media_control`, `menu_action`, `activate_app`, `wait`, `run_steps` |
| Clipboard | `clipboard_read`, `clipboard_write` (plain text)                                                                                                                                                         |
| Browser | `browser_open_tab`, `browser_list_tabs`, `browser_use_tab`, `browser_release_tab`, `browser_select_tab`, `browser_navigate`, `browser_snapshot`, `browser_form_snapshot`, `browser_read`, `browser_click`, `browser_type`, `browser_fill`, `browser_upload_file`, `browser_request_credentials`, `browser_press_key`, `browser_frames`, `browser_preserve_tab`, `browser_close_tab`, `browser_close_all_tabs` |

Every action tool also takes `return_state`, which returns current state after the action in the same call. `run_steps` runs a list of them in one call and stops at the first that fails.

Every text result also carries `structuredContent` — `{ok, error_code, text}` — so an agent can branch on `stale_element`, `verification_failed`, `timeout`, `foreground_required` and the rest without parsing prose. What each of the newer tools does on each platform, and the exact rules they share, is in [docs/deep-tools.md](docs/deep-tools.md).

### Codex/T3 intelligent workflow

The model-invoked [`deskhand` skill](skills/deskhand/SKILL.md) supplies the host-side operating loop: define an observable completion condition, inspect semantically first, act through fresh element IDs, verify the actual result, escalate through OCR/screenshots only when needed, and stop bounded recovery attempts. The MCP remains the deterministic driver and policy boundary; the host model supplies planning and visual judgment. See the [Codex parity map](docs/codex-computer-use-parity.md) for the capability comparison and remaining gaps.

Names, argument shapes and descriptions are the same on every platform apart from the few platform-only parameters listed in `scripts/check-tool-parity.mjs`, and CI enforces it; a model that learned them on a Mac needs nothing new on Windows. To change a tool, edit both literals at once with `scripts/tool-defs.mjs` rather than by hand.

Wait rules, snapshot scoping and safe retries for the browser tools are in [docs/browser-tools.md](docs/browser-tools.md).

## Benchmarks

Reading a window is the step an agent repeats most. The first two tables were measured on Deskhand on 21 November 2026. The comparison with other servers further down is inherited from the base codebase (0.10.0, measured 4 November 2026, before this fork) and its rows are labelled **base**. Deskhand's Windows and Linux reads and its Chrome browser tools have not been re-measured yet.

### Deskhand on macOS · Finder

| Read tool | 100 files | 1,000 | 5,000 | 20,000 | Tokens per read (≈) | Files listed |
| --------- | --------- | ----- | ----- | ------ | ------------------- | ------------ |
| `get_app_state`, `window: 0` | 0.037 s | 0.034 s | 0.042 s | 0.071 s | 1.0K | 18 |

MacBook Pro (Apple M4 Pro, 24 GB) on macOS 27.0.1, release build of this repository. Calls went through the T3-only launcher and the shared broker (`broker-adapter` → daemon → worker), the path agents use, so broker overhead is included. Finder stayed in the background (`frontmost=false`), in list view, with a fresh window for each folder size. Same method as the inherited runs: one warm-up call dropped, then 5 timed calls, the whole run twice, so each time is the median of 10; tokens are characters / 4. The result hardly grows with the folder (4,153 to 4,162 characters) because only the rows on screen are listed. The base codebase's 0.04 to 0.10 s below was measured on an M1 MacBook Air, so the two tables are not a like-for-like comparison.

### Deskhand · Zen browser reads

| Tool | Call | Median | Tokens (≈) |
| ---- | ---- | ------ | ---------- |
| `browser_list_tabs` | `browser: "zen"`, `all: true`, 33 tabs | 0.011 s | 1.4K |
| `browser_read` | a loaded GitHub repository page | 0.033 s | 5.1K |
| `browser_snapshot` | the same page | 0.029 s | 2.3K |

Same Mac, method and broker path. The page was loaded but was not Zen's active tab. These times include the round trip through the Zen extension and its native-messaging host.

### Inherited comparison (base 0.10.0)

Every server that could be run read the same file manager window on each system as the folder grew from 100 to 20,000 files: File Explorer on Windows, Finder on macOS and Thunar on Linux. Each ran its latest release on 4 November 2026. The base codebase was the fastest at every folder size on all three systems, and returned the fewest tokens.

#### Windows 11 · File Explorer

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./.github/resources/chart-scale-dark.svg">
  <img alt="Five servers reading File Explorer with 100 to 20,000 files on Windows 11. Time per read: base 0.10.0 about 0.12 s, Cua Driver about 0.16 s, computer-use-mcp (zavora) about 0.42 s, open-computer-use about 3.1 s, Windows-MCP 0.8.8 about 15.5 s. Tokens per read: base about 2.0K, Cua Driver and Windows-MCP about 3.9K, open-computer-use about 4.9K, zavora about 9.3K." src="./.github/resources/chart-scale-light.svg" width="820">
</picture>

| Server | Read tool | 100 files | 1,000 | 5,000 | 20,000 | Tokens per read (≈) | Files listed |
| ------ | --------- | --------- | ----- | ----- | ------ | ------------------- | ------------ |
| **base 0.10.0** | `get_app_state` | **0.12 s** | **0.12 s** | **0.13 s** | **0.12 s** | **2.0K** | 16 |
| base 0.9.3 | `get_app_state` | 0.12 s | 0.12 s | 0.13 s | 0.13 s | 2.0K | 16 |
| Cua Driver 0.38.0 | `get_window_state`, `include_screenshot: false` | 0.15 s | 0.16 s | 0.15 s | 0.16 s | 3.9K | 17 |
| Windows-MCP 0.8.8 | `Snapshot` | 15.37 s | 15.71 s | 15.24 s | 15.59 s | 1.2–3.9K | 0 |
| computer-use-mcp 7.8.0 (zavora) | `get_ui_tree` (`COMPUTER_USE_PROFILE=full`) | 0.44 s | 0.40 s | 0.43 s | 0.40 s | 9.3–9.4K | 17 |
| open-computer-use 1.1.3 | `get_app_state`, `include_screenshot: false` | 3.09 s | 2.96 s | 3.23 s | 3.22 s | 4.9K | 17 |

Windows-MCP 0.8.8 takes about 15 s per `Snapshot` on this PC, where 0.8.5 took 0.7 s on the same windows the same day (and in our 27 October run), so the slowdown is in that release. At 1,000 files its last read left the File Explorer window out (1.2K tokens, no files). The base server lists 16 rows and the others 17: its on-screen check leaves out the row at the bottom edge of the list.

#### macOS 27 · Finder

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./.github/resources/chart-scale-macos-dark.svg">
  <img alt="Five servers reading a Finder list view with 100 to 20,000 files on macOS 27. Time per read: base 0.10.0 0.04 to 0.10 s, Cua Driver about 0.3 s, open-computer-use 0.13 s growing to 3.6 s, zavora about 1.2 s, MacOS-MCP 0.36 s growing to 74 s. Tokens per read: base about 1.0K, open-computer-use about 1.1K, Cua Driver about 2.4K, MacOS-MCP 2.6 to 17K, zavora about 22K." src="./.github/resources/chart-scale-macos-light.svg" width="820">
</picture>

| Server | Read tool | 100 files | 1,000 | 5,000 | 20,000 | Tokens per read (≈) | Files listed |
| ------ | --------- | --------- | ----- | ----- | ------ | ------------------- | ------------ |
| **base 0.10.0** | `get_app_state`, `window: 0` | **0.04 s** | **0.05 s** | **0.06 s** | **0.10 s** | **1.0K** | 18 |
| base 0.9.3 | `get_app_state`, `window: 0` | 0.04 s | 0.05 s | 0.06 s | 0.10 s | 2.3–2.4K | 18 |
| Cua Driver 0.38.0 | `get_window_state`, `include_screenshot: false` | 0.29 s | 0.29 s | 0.30 s | 0.35 s | 2.4K | 13 |
| computer-use-mcp 7.8.0 (zavora) | `get_ui_tree` (`COMPUTER_USE_PROFILE=full`) | 1.16 s | 1.18 s | 1.16 s | 1.17 s | 22.4K | 38 |
| open-computer-use 1.1.3 | `get_app_state`, `include_screenshot: false` | 0.13 s | 0.30 s | 0.98 s | 3.59 s | 1.1K | 20 |
| MacOS-MCP 0.4.7 | `Snapshot`, `use_vision: false` | 0.36 s | 2.26 s | 8.63 s | 73.91 s | 2.6–17.3K | 18 |

A MacBook Air (M1) on macOS 27.2. The base server reads one window here (`window: 0`), as the others do; without it, `get_app_state` lists every Finder window. Cua Driver ran with `mcp --direct` and open-computer-use with `OPEN_COMPUTER_USE_DISABLE_APP_AGENT_PROXY=1`, their documented switches for running inside the process that holds the permissions, since their own apps had none on this Mac. Cua Driver's read stops at 99 elements, which leaves out part of the file list; zavora lists rows scrolled out of view too. MacOS-MCP's reads swing between about 0.3 s and 17 s at 5,000 files and take over a minute at 20,000.

#### Linux · Thunar

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./.github/resources/chart-scale-linux-dark.svg">
  <img alt="Four servers reading Thunar's details view with 100 to 20,000 files on Linux. Time per read: base 0.10.0 about 0.2 s, Cua Driver 0.29 to 0.66 s, zavora about 0.9 s, open-computer-use 1.6 s growing to 12.9 s. Tokens per read: base about 1.2K, Cua Driver 2.3 to 5.7K, zavora about 29K, open-computer-use 26 to 43K." src="./.github/resources/chart-scale-linux-light.svg" width="820">
</picture>

| Server | Read tool | 100 files | 1,000 | 5,000 | 20,000 | Tokens per read (≈) | Files listed |
| ------ | --------- | --------- | ----- | ----- | ------ | ------------------- | ------------ |
| **base 0.10.0** | `get_app_state` | **0.19 s** | **0.20 s** | **0.24 s** | **0.23 s** | **1.2K** | 33 |
| base 0.9.3 | `get_app_state` | 0.51 s | 0.52 s | 0.55 s | 0.20 s | 0.4–1.9K | 33 |
| Cua Driver 0.38.0 | `get_window_state`, `include_screenshot: false` | 0.66 s | 0.30 s | 0.29 s | 0.29 s | 2.3–5.7K | 0 |
| computer-use-mcp 7.8.0 (zavora) | `get_ui_tree` (`COMPUTER_USE_PROFILE=full`) | 0.85 s | 0.91 s | 0.88 s | 0.86 s | 28.6K | 0 |
| open-computer-use 1.1.3 | `get_app_state`, `include_screenshot: false` | 1.58 s | 2.89 s | 4.93 s | 12.90 s | 26.0–42.7K | 175 |

Ubuntu in WSL 2 on the same laptop, X11 (Xvfb, 1920×1080) with bspwm and AT-SPI. Thunar's default icon view tells assistive technology nothing about its files, so every server read its details view. Only the base server lists exactly the 33 rows in view: Cua Driver's read listed files only at 100 files, zavora's tree lists none of them, and open-computer-use lists every row it has, in or out of view, and timed out at 20,000 files on some calls. Base 0.9.3 read nothing of the 20,000-file folder, because AT-SPI refuses to hand over more than 65,536 children at once; 0.10.0 walks such a list by index.

#### How it was measured

For each folder size a fresh file manager window was opened in front and every server was started once, called over stdio with its own read tool (text only where the tool has a switch for it), one warm-up call dropped, then 5 timed calls; the whole run was done twice, so each time is the median of 10. Tokens are estimates at 4 characters per token. "Files listed" counts the folder's file names in the 1,000-file read. [Terminator](https://github.com/mediar-ai/terminator) was left out: its `get_window_tree` picks the first `explorer` process, which is the taskbar, and it takes no pid. The scripts are in a scratch kit, not this repository; ask in an issue if you want them.

#### Acting (Windows)

On the same Windows PC: the five clicks of 1 + 2 = on Calculator (clear, 1, +, 2, =), each a separate call by element id, after one read. Median of 3 runs.

| Server                        | Five clicks | Per click  |
| ----------------------------- | ----------- | ---------- |
| **base 0.10.0** | **1.70 s**  | **0.34 s** |
| Cua Driver 0.38.0             | 2.31 s      | 0.46 s     |

Most of a click is the agent pointer flying to the target so you can see where the agent acts. `run_steps` sends all five in one call.

#### Every Windows release of the base codebase

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./.github/resources/chart-history-dark.svg">
  <img alt="get_app_state on the same File Explorer window in every Windows release: about 0.4 s and 2.5K tokens from 0.2.0 through 0.6.1, about 0.25 s and 1.9K tokens from 0.7.0, and 0.16 s in 0.8.0; Windows-MCP 0.8.5 took 0.75 s and about 3.7K tokens" src="./.github/resources/chart-history-light.svg" width="820">
</picture>

The same window read by every Windows release, from the release binaries, in two rounds of all 17 with Windows-MCP in each round, plus 0.8.0 measured against 0.7.3 the same way, on 27 October 2026 (an earlier run than the ones above, so the times differ a little; Windows reads have not changed since 0.8.0, and 0.9.3 and 0.10.0 measured alike above). 0.7.0 is where `get_app_state` started reading only what is on screen and fetching each element's attributes in one request; 0.8.0 fetches the whole window in one request instead of one per element, with the same output.

<details>
<summary>The numbers</summary>

| Release | Read time (median) | Characters | Tokens (≈) |
| ------- | ------------------ | ---------- | ---------- |
| 0.2.0   | 0.40 s              | 9,860      | 2.5K       |
| 0.3.0   | 0.43 s              | 9,860      | 2.5K       |
| 0.3.1   | 0.38 s              | 9,860      | 2.5K       |
| 0.4.0   | 0.38 s              | 9,860      | 2.5K       |
| 0.4.1   | 0.38 s              | 9,860      | 2.5K       |
| 0.4.2   | 0.39 s              | 9,860      | 2.5K       |
| 0.4.3   | 0.40 s              | 9,860      | 2.5K       |
| 0.4.4   | 0.38 s              | 9,860      | 2.5K       |
| 0.5.0   | 0.38 s              | 9,860      | 2.5K       |
| 0.5.1   | 0.37 s              | 9,860      | 2.5K       |
| 0.5.2   | 0.43 s              | 9,860      | 2.5K       |
| 0.6.0   | 0.37 s              | 9,860      | 2.5K       |
| 0.6.1   | 0.41 s              | 9,860      | 2.5K       |
| 0.7.0   | 0.23 s              | 7,499      | 1.9K       |
| 0.7.1   | 0.28 s              | 7,499      | 1.9K       |
| 0.7.2   | 0.25 s              | 7,520      | 1.9K       |
| 0.7.3   | 0.25 s              | 7,520      | 1.9K       |
| 0.8.0   | 0.16 s              | 7,515      | 1.9K       |
| Windows-MCP 0.8.5 `Snapshot` | 0.75 s | 14,929 | 3.7K |

</details>

`node scripts/readme-charts.mjs` redraws the charts; the coverage chart is counted from the capability matrix.

## Findings

What testing this fork against Claude Code, Codex and T3 turned up.

**Connection reliability**

- The shared broker daemon keeps the environment of whichever client started it. A flag such as `COMPUTER_USE_BROWSER=0` in one client's config therefore applies to every session until the daemon exits. Give every client config the same `env`, and restart the broker after changing it.
- A Codex config without a `deskhand` entry means Codex threads have no Deskhand tools at all, even while Claude Code sessions work.
- A Chrome window on screen may be a Playwright or Chrome for Testing instance with its own profile and no extension. Check which profile it is before debugging the extension.
- Chrome's native-messaging host is a relay that exits when its socket closes. The extension's service worker reconnects on a one-minute alarm, when a page loads, and with 5 quick retries. One outage of over 150 s after a bridge owner change ended only when a page loaded; it has not happened again since.
- Agent tabs belong to a browser client id that is random for each process. After a restart, the old agent tabs close once their 180 s lease runs out.
- The broker exits 5 s after its last client disconnects, and the next session starts it again.

**macOS capture limits**

- ScreenCaptureKit cannot capture a full-screen window on a Space that is not active, and Gecko browsers expose only a thin accessibility tree while in the background. Zen in full screen on another Space is invisible to desktop tools for both reasons, which is why the Zen extension exists.

**Zen**

- Tabs Zen has unloaded (💤) cannot run scripts until the user opens them; `browser_list_tabs` marks them.
- Temporary add-ons disappear when Zen restarts. A permanent install needs a Mozilla-signed build.
- In a Firefox background script, `chrome.*` takes callbacks and returns nothing, while `browser.*` returns promises. The generated Zen code is rewritten to use `browser.*`.
- Native-messaging messages are capped at about 1 MB, so uploads go to the extension in base64 chunks.
- Zen extensions cannot send real mouse input. Clicks are page events and some pages ignore them.
- Cross-origin frames can be read and filled in Zen, which the Chrome path does not support.

**Security**

- Site rules are now normalized the same way everywhere: lower-cased, a leading `*.` removed, trailing dots removed. Before this, a pattern written one way in the policy file could fail to match the host the browser reported.

## Capability matrix

**Deskhand** is the highlighted first column; the others are the computer-use servers people reach for. each cell comes from that project's own README or docs in September and October 2026 (sources under [Credits and license](#credits-and-license)). ✅ present · ❌ absent or not documented · ⚠️ partial.

| Capability                                     | **Deskhand** | Cua Driver  | Codex Computer Use | OpenAI Agents API | Anthropic reference demo | Windows-MCP | MacOS-MCP | open-computer-use | computer-use-mcp (zavora) | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------------------- | ---------------------- | ----------- | ------------------ | ----------------- | ------------------------ | ----------- | --------- | ----------------- | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS                                          | **✅**                 | ✅          | ✅                 | n/a               | ❌                       | ❌          | ✅        | ✅                | ✅                        | The Anthropic demo drives a Linux desktop inside Docker, not your machine. The OpenAI Agents API (September 2026) runs a browser OpenAI hosts, so it never drives your machine either.                                                                                                                                                                                                                                                                                                                                                    |
| Windows                                        | **✅**                 | ✅          | ✅                 | n/a               | ❌                       | ✅          | ❌        | ✅                | ✅                        | Windows-MCP is Windows only; MacOS-MCP is macOS only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Linux                                          | **✅**                 | ✅          | ❌                 | n/a               | ✅ (sandbox)             | ❌          | ❌        | ✅                | ✅                        | Deskhand uses AT-SPI + X11; native Wayland apps get element actions but not coordinate clicks.                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Accessibility tree with element ids            | **✅**                 | ✅          | ⚠️                 | ❌                | ❌                       | ✅          | ✅        | ✅                | ✅                        | Codex reads the accessibility tree first on macOS and works from screenshots on Windows; the Agents API and the Anthropic demo are screenshot-driven. Ids let the agent press _the button_ instead of a pixel.                                                                                                                                                                                                                                                                                                                            |
| Background input (your mouse never moves)      | **✅**                 | ✅          | ⚠️                 | n/a               | n/a                      | ❌          | ❌        | ❌                | ❌                        | Deskhand addresses events to the target window: always on macOS (SkyLight and per-process events), for UI Automation patterns and classic Win32 controls on Windows; other Windows UI and all Linux pointer input (XTEST) still move the real pointer. Codex works in the background on macOS with cursors of its own, and takes over the pointer on Windows. Cua Driver delivers in the background by default and falls back to the foreground when that does not land. The other servers in this table drive the real cursor. |
| Agent pointer overlay                          | **✅**                 | ✅          | ✅                 | ❌                | ❌                       | ⚠️          | ❌        | ❌                | ❌                        | Windows-MCP flashes a border around captures; Codex and Cua Driver draw their own cursor on your screen.                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Zoom into a region at full resolution          | **✅**                 | ✅          | ❌                 | ❌                | ✅                       | ❌          | ❌        | ❌                | ❌                        | Anthropic's toolset has `zoom`; here it is a tool on every platform.                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Screenshots carry screen-coordinate mapping    | **✅**                 | ⚠️          | n/a                | n/a               | n/a                      | ❌          | ❌        | ❌                | ❌                        | Origin and pixels-per-point in every capture, so clicks from Retina or downscaled images land.                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Hover, wait, label query                       | **✅**                 | ⚠️          | ⚠️                 | ❌                | ⚠️                       | ✅          | ⚠️        | ❌                | ⚠️                        | Windows-MCP has Wait/WaitFor; MacOS-MCP has Wait; Anthropic has `wait`/`mouse_move`.                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Your signed-in Chrome, own tab group or yours  | **✅**                 | ⚠️          | ⚠️                 | ❌                | ❌                       | ⚠️          | ❌        | ❌                | ❌                        | Codex uses its in-app browser; Cua Driver attaches to a browser over CDP; Windows-MCP reads the DOM of open browsers. Deskhand opens its own labelled tab group in your real Chrome, and can also take over a tab you already have open when you ask it to. On macOS the same tools drive Zen with `browser: "zen"`.                                                                                                                                                                                                                                                                     |
| Act and observe in one call                    | **✅**                 | ✅          | n/a                | n/a               | ✅                       | ❌          | ❌        | ❌                | ❌                        | `return_state` on any action appends the fresh accessibility tree or page snapshot, so one call acts and checks. Cua Driver's `run_steps` runs several actions and reports what changed. The Anthropic demo returns a screenshot after each action; Codex and the Agents API run the loop themselves.                                                                                                                                                                                                                                     |
| Several actions in one call                    | **✅**                 | ✅          | n/a                | n/a               | ❌                       | ⚠️          | ❌        | ❌                | ✅                        | Cua Driver and computer-use-mcp (zavora) run a list of steps in one call with `run_steps`; Windows-MCP's `MultiSelect` and `MultiEdit` act on several elements at once. Deskhand's `run_steps` does the same, checks the whole list before running any of it, and stops at the first failure.                                                                                                                                                                                                                                                                       |
| Read a page's text in a signed-in tab          | **✅**                 | ⚠️          | ❌                 | ❌                | ❌                       | ⚠️          | ❌        | ❌                | ❌                        | `browser_read` returns the page as text with headings, in chunks, with a `query` filter, from a background tab. Windows-MCP scrapes pages.                                                                                                                                                                                                                                                                                                                                                                                                |
| Sign-in without the model seeing the password  | **✅**                 | ❌          | ❌                 | ✅                | ❌                       | ❌          | ❌        | ❌                | ❌                        | `browser_request_credentials` opens a Chrome (or Zen) window naming the site's real origin; what the user types goes into the page and never into the conversation. The Agents API hands sign-in to the developer's app the same way. Desktop password fields refuse typing by default.                                                                                                                                                                                                                                                            |
| Per-app and per-site allow / ask / block rules | **✅**                 | ❌          | ⚠️                 | ⚠️                | ❌                       | ❌          | ❌        | ❌                | ❌                        | A policy file the user controls; `ask` shows an approval prompt once per task. Codex asks before each new app and keeps an "Always allow" list; the Agents API asks the developer's app before each new website.                                                                                                                                                                                                                                                                                                                          |
| Works with any MCP client                      | **✅**                 | ✅          | ❌                 | ❌                | ❌                       | ✅          | ✅        | ✅                | ✅                        | Codex Computer Use is Codex only; the Anthropic demo is Claude only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Identical tool surface on every platform       | **✅**                 | ⚠️          | n/a                | n/a               | n/a                      | n/a         | n/a       | ⚠️                | ✅                        | The same schemas on every platform, checked in CI. Windows and Linux leave four macOS-only tools (`manage_window`, `menu_action`, `file_picker_state`, `file_picker_choose`) out of the list; the rest match except a few platform-only parameters (`get_app_state.window` and the Zen `browser` switch on macOS, `activate_app.window_id` on Windows and Linux). Cua Driver keeps shared parameters in step with a CI check, with a few tools on one platform only.                                                                                                                                                                                                                                                                                                                                                                |
| Prebuilt signed binaries + npm launcher        | **✅**                 | ✅ (script) | ✅                 | n/a               | ❌                       | ❌          | ❌        | ✅ (npm)          | ✅ (npm)                  | macOS universal (Developer ID signed) and Windows x64 on Releases.                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Open source                                    | **✅ Apache-2.0**      | ✅ MIT      | ❌                 | ❌                | ✅                       | ✅ MIT      | ✅ MIT    | ✅ MIT            | ✅ MIT                    |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

Also looked at: [mediar-ai/mcp-server-macos-use](https://github.com/mediar-ai/mcp-server-macos-use) (macOS, accessibility, real input), [deploymenttheory/windows-mcp-server](https://github.com/deploymenttheory/windows-mcp-server) (Windows, UIA Invoke patterns, WaitFor), [nuphus-mcp](https://github.com/mrpulor-gh/nuphus-mcp) (OCR + bring-your-own vision model, CDP Chrome), [computer-control-mcp](https://github.com/AB498/computer-control-mcp) (PyAutoGUI + OCR), and [microsoft/playwright-mcp](https://github.com/microsoft/playwright-mcp) (browser only). Corrections welcome — open an issue with a link.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./.github/resources/chart-coverage-dark.svg">
  <img alt="Capability coverage: Deskhand 19 of 19 rows; Cua Driver 12 plus 5 partly of 19; computer-use-mcp (zavora) 9 plus 1 partly of 19; open-computer-use 7 plus 1 partly of 19; Windows-MCP 5 plus 4 partly of 18; Codex Computer Use 4 plus 5 partly of 15; Anthropic reference demo 4 plus 1 partly of 16; MacOS-MCP 4 plus 1 partly of 18; OpenAI Agents API 1 plus 1 partly of 10" src="./.github/resources/chart-coverage-light.svg" width="820">
</picture>

The chart counts the table above (`n/a` cells are left out), so it shares the table's bias: we picked the rows.

## Why it works well

- **Accessibility first, pixels second.** `get_app_state` returns the app's accessibility tree with stable element ids, so the agent presses _the button_ instead of guessing at a coordinate. It costs a fraction of the tokens of a screenshot and it is what scores highest on OSWorld-style tasks. Screenshots are for verifying and for content the tree cannot describe.
- **What is on screen, fast.** `get_app_state` lists what is in view: a list or table gives its visible rows, and anything scrolled away is skipped and counted (`offscreen: true` lists it too). Attributes are read in one request per element, and on Windows the whole window comes back in a single request. Rows of a list print one to a line. Deskhand reads a Finder window in 0.03 to 0.07 s on an M4 Pro. In the base codebase's runs, File Explorer took about 0.12 s and Thunar about 0.2 s, faster than any other server measured on each system (see [Benchmarks](#benchmarks)).
- **Dialogs first.** While a sheet, alert or popover blocks a window, only its controls are listed, with a note saying so, so the agent answers the dialog instead of clicking behind it.
- **Electron and Chromium apps (macOS).** Slack, VS Code, Discord and other Chromium-based apps expose their tree only to a client that asks; `get_app_state` asks, and says so while a background app is still building it.
- **Text the tree cannot describe.** When an app exposes no labelled controls, its window is read with on-device OCR (Apple Vision on macOS, Windows OCR on Windows) and the text is listed with ids that `click`, `hover`, `right_click` and `drag` accept. The image never leaves the machine. `ocr: "always"` or `"never"` overrides it.
- **Ids that fail instead of misfiring.** Every id is rechecked before an action. If its element is gone, or its role or name changed (a dialog swapped its buttons, a list re-sorted), the action fails with a clear error instead of acting on whatever sits there now.
- **Waits as long as the app takes.** `return_state` waits for the app's accessibility notifications to stop instead of a fixed pause: about 230 ms for a field edit (was 350 ms), and long enough for a sheet to finish sliding in.
- **Background control.** Events are addressed to the target window (SkyLight on macOS, UI Automation patterns and posted window messages on Windows). On macOS the agent never takes your mouse or keyboard; see [Works alongside you](#works-alongside-you) for the exact guarantee on each platform.
- **Pointer overlay, not your pointer.** A soft lavender agent pointer shows where the agent is acting. Your cursor is untouched.
- **Visible ownership cue.** A click-through lavender border names the native app Deskhand is using; controlled Chrome tabs show the same glow inside the page until released, and Zen pulses it during capture. The cue follows the existing all-Spaces overlay and never takes focus.
- **Indicator failsafe.** Chrome and Zen sweep stale page indicators every minute and reconcile them when the extension starts. Each extension's **Options** page also has a manual cleanup control; Chrome can remove every cursor immediately while preserving the glow on tabs with a live ownership lease.
- **Coordinates that land.** Every screenshot and zoom carries its screen origin and pixels-per-point. `zoom` captures any region at full physical resolution.
- **Your browser, your logins.** The Chrome extension gives the agent its own labelled tab group in your signed-in Chrome, and leaves your tabs alone unless you point it at one.
- **Or the tab you already have open.** `browser_list_tabs all=true` shows every tab in the browser and `browser_use_tab` takes one over in place — useful when the page is already signed in or mid-flow and re-opening the URL would throw that away. An adopted tab is not moved into the agent's group, not activated and not reloaded; cleanup releases it rather than closing it, and `browser_release_tab` hands it back early.
- **Tabs the agent's clicks open are the agent's too.** A `target=_blank` link or popup opened by an agent click or key press within 10 seconds joins that task's tabs and group, and its cleanup closes it. A tab opened from an agent tab without a recent agent action stays yours.
- **Parallel tasks, one extension.** Every MCP process gets its own tab group, and one process can run several tasks by passing a stable `session_id` on its browser calls. A task cannot drive or adopt another task's tabs, and cleanup (including a process exiting) closes only its own. Any number of MCP processes share the one extension: the first owns it and the rest go through it, and if the owner exits another takes over without closing anyone's tabs. Browser ownership is a renewable lease, so tabs created by a process that dies are eventually closed while adopted user tabs are only released. Tasks share Chrome's cookies and logins, and desktop apps and the clipboard are not isolated.
- **Model-agnostic.** No vision model is required for interaction; local models work too.
- **Look → act → verify.** `hover` for mouse-over menus, `wait` for loads, `query` to find a control by label without reading a whole tree.
- **Act and look in one call.** Pass `return_state: true` to any action (`click`, `type_text`, `set_value`, `browser_click`, `browser_navigate`, …) and the result carries the app's fresh accessibility tree, or the page's current snapshot. Browser actions report readiness separately: a loaded tab is not proof that delayed SPA UI has rendered. Use `wait_for_selector` for an expected visible element (see below). `state_query` narrows the desktop tree the same way `query` does.
- **Several steps, one call.** `run_steps` takes a list like click the field, type, press return and runs it in order, each step with the same checks as a direct call. The whole list is checked before anything runs, the first failing step stops the rest, and the result says what ran and what did not. Put `return_state` on it to see the app after the last step.
- **Pages as text.** `browser_read` returns a page's readable text with its headings, including what is scrolled out of view, from a tab in the background. It comes in chunks you can continue with `offset`, `query` keeps only the matching lines under their heading, and `include_links` lists the links.
- **Passwords stay out of the conversation.** `browser_request_credentials` asks the user to sign in in a small Chrome window that shows the site's real origin. What they type goes straight into the page's fields and is never returned to the model. `browser_snapshot` never shows a password field's value, and on the desktop, typing into password fields is refused by default.
- **Pick up what you are looking at.** `get_app_state` and `screenshot` take `app: "frontmost"` for the app in front of the user, so a client can hand the agent "this window" in one step.

## Troubleshooting

- **Run `deskhand doctor` first** (macOS). It names the broken piece and the fix.
- **Browser tools missing in one agent but not another:** that agent's MCP config has no `deskhand` entry, or its `env` differs. The broker keeps the first client's environment, so restart it after changing configs (quit every agent session, or wait for the broker to exit).
- **Chrome "not connected":** make sure the Chrome on screen is your own profile and not a Playwright or Chrome for Testing window, that the Deskhand extension is enabled, and run `deskhand check-native-host`. Reloading the extension reconnects at once.
- **Zen tools fail:** the temporary add-on is gone after every Zen restart; load it again. A 💤 tab must be opened by you before it can be read.
- **Nothing visible for a full-screen app on another Space:** macOS cannot capture it; for Zen, use the browser tools or `screenshot(app: "Zen")` through the add-on.

### Sandboxed agents (Windows)

Some agents run their commands in a sandbox: a restricted or low-integrity token, a separate Windows account, or another desktop. A server started there can still list windows and their titles, but other apps' UI Automation refuses it and captures come back black, without any error. When that happens the server says so: `get_app_state` explains an empty tree, `screenshot` and `zoom` flag a capture that is one flat colour, and `activate_app` checks that the window really came forward. Each names the cause it found (for example "runs at low integrity" or "runs as another account"). Retrying from the same context will not help; configure the agent to start the MCP server in your own, unsandboxed context.

## Repository layout

| Path | What |
| ---- | ---- |
| `macos/` | Swift server on the Accessibility API and ScreenCaptureKit (macOS 14+), plus the broker, doctor and Zen bridge |
| `windows-linux/` | Rust server: UI Automation on Windows, AT-SPI + X11 on Linux |
| `chrome-extension/` | Chrome extension and native-messaging host installers |
| `firefox-extension/` | Zen add-on: page capture and the Zen browser tools (`page-scripts.js` and the prompt files are generated) |
| `scripts/` | T3-only launcher, test suites, tool-definition and chart generators, Zen page-script generator |
| `skills/deskhand/` | The agent skill for Claude Code and Codex |
| `docs/` | Reliability, deep tools, browser tools, embedding, uploads and design notes |
| `npm/` | npm launcher (not published; see [Status board](#status-board)) |
| `Dockerfile` | Headless Linux build of the Rust server for registry introspection; no desktop control inside a container |

### Build from source

On Fedora, install the native development libraries before building the Rust
server (in addition to your Rust toolchain):

```sh
sudo dnf install gcc pkgconf-pkg-config clang-devel pipewire-devel \
  libdrm-devel mesa-libgbm-devel mesa-libEGL-devel wayland-devel libxcb-devel
```

These are needed by the screen-capture dependencies even on X11. In particular,
a missing `libpipewire-0.3.pc` during the build means `pipewire-devel` is missing.

```sh
# macOS
cd macos && swift build -c release
# Windows / Linux
cd windows-linux && cargo build --release
```

Linux notes: element actions work everywhere; coordinate clicks need an X11 or XWayland client, since native Wayland apps do not expose absolute geometry.

### Tests

```sh
cd windows-linux && cargo test                  # Rust server
cd macos && swift test                          # macOS rules, lifecycle, and settling
node scripts/lifecycle-process.test.mjs macos/.build/release/deskhand
node scripts/broker.test.mjs macos/.build/release/deskhand
node scripts/t3-only-wrapper.test.mjs
node scripts/zen-bridge.test.mjs macos/.build/release/deskhand
# The deep tools live on this Mac, background-only, against TextEdit and Zen;
# needs Accessibility and Screen Recording for the terminal:
node scripts/deep-tools.e2e.mjs macos/.build/debug/deskhand
node chrome-extension/background.test.mjs       # extension, against a fake Chrome
node firefox-extension/background.test.mjs      # Zen extension, against a fake Firefox
node scripts/build-zen-page-scripts.test.mjs    # Zen page scripts match the Chrome extension
node scripts/check-tool-parity.mjs              # Swift and Rust tool lists match
# Snapshot and SPA readiness regressions (dependency-free CDP, isolated profile):
node scripts/snapshot-dom.test.mjs --chrome <Chrome for Testing binary>
# The browser tools end to end, in a throwaway Chrome for Testing profile that
# never touches your own Chrome (npx playwright install chromium to get one):
node scripts/e2e-browser.mjs --server <deskhand binary> --chrome <Chrome for Testing binary>
```

## Environment flags

| Variable                                   | Effect                                                          |
| ------------------------------------------ | --------------------------------------------------------------- |
| `COMPUTER_USE_BROWSER=0`                   | Hide the `browser_*` tools                                      |
| `COMPUTER_USE_AGENT_CURSOR=0`              | Do not draw the agent pointer                                   |
| `COMPUTER_USE_AGENT_CURSOR_TASK_FADE_SECS` | How long the pointer/glow waits before fading after the last tool call (default 0.75) |
| `COMPUTER_USE_USE_INDICATOR=0`             | Do not draw the app/window/tab ownership glow                   |
| `COMPUTER_USE_ALLOW_SECURE_FIELD_INPUT=1`  | Allow typing into password fields (refused by default)          |
| `COMPUTER_USE_BACKGROUND_ONLY=1`           | Refuse foreground focus, real-pointer and popup fallbacks       |
| `COMPUTER_USE_REMOTE_CONTROL=1`            | Remote-desktop mode: input takes over the real pointer          |
| `COMPUTER_USE_PARK_WINDOWS=0`              | macOS: do not move minimized or hidden windows to an invisible display to act on them |
| `COMPUTER_USE_POLICY=<file>`               | Where to read the [app and site policy](#apps-and-sites-the-agent-may-use) (default `policy.json` in the support directory) |

### Remote control

Normally this server never touches the pointer: coordinate clicks are routed to
a specific window, keystrokes are posted to a specific process, and an action
that cannot be targeted is refused rather than taking over the machine. That is
what lets an agent work while the user keeps using their computer.

`COMPUTER_USE_REMOTE_CONTROL=1` inverts that contract for one process, for the
case where a person is watching this machine's screen from another one and is
steering it themselves. Then `click`, `right_click`, `drag`, `hover` and
`scroll` move the real cursor and `type_text` and `press_key` go to whatever is
focused, the way Chrome Remote Desktop or Screen Sharing behave. `scroll` also
accepts `x`/`y` so the wheel acts over the point the viewer scrolled at, and the
agent-cursor overlay stays hidden — there is only one pointer now.

`COMPUTER_USE_BACKGROUND_ONLY=1` takes precedence if both flags are present;
the process remains fail-closed and never enters remote-control input.

A host that runs both an agent and a viewer runs them as two processes, so
turning this on for the viewer never takes the pointer away from the user on
the agent's behalf.

## Embedding in an app

An app can ship the Deskhand binary inside its own bundle and run it under its own identity (support folder, bridge socket, agent-cursor app, native-host names and extension ids), so it never shares a browser bridge with a standalone install. Pass a profile with `--profile <json|file>` or `COMPUTER_USE_PROFILE`. The profile keys, the extension-variant builder and the macOS permission notes are in [docs/embedding.md](docs/embedding.md).

## Prompting your agent

Look → act → verify. `get_app_state` for ids, act by id with `return_state: true` to see the result in the same call, and `screenshot` when the tree cannot show it. Read pages with `browser_read`, and let the user type passwords through `browser_request_credentials`. Use `zoom` for small text, `hover` for menus that appear on mouse-over, `wait` after loads, keyboard shortcuts for stubborn widgets.

## Contributing

Deskhand is maintained at [all3n2601/deskhand](https://github.com/all3n2601/deskhand). Issues and pull requests are welcome.

- Read [CONTRIBUTING.md](CONTRIBUTING.md) first: setup, branch and PR rules, and what CI checks. Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).
- Run the suites under [Tests](#tests) before sending a change; changes are made test-first.
- Edit tool definitions with `scripts/tool-defs.mjs`, which rewrites the Swift and Rust lists together; `node scripts/check-tool-parity.mjs` must pass.
- After changing a Chrome page reader, regenerate the Zen copy with `node scripts/build-zen-page-scripts.mjs`.
- After changing benchmark numbers or the capability matrix, redraw the charts with `node scripts/readme-charts.mjs`.

## Credits and license

On-screen pruning, dialog scoping, notification-based settling, OCR fallback, menu shortcuts and window parking follow [arc-cua](https://github.com/shhivv/arc-cua) (MIT). Deskhand is a modified version of an Apache-2.0 licensed work; the original copyright notice is kept in `LICENSE`, and modifications are copyright 2026 the Deskhand contributors. Licensed under the Apache License 2.0; see `LICENSE`.

Comparison sources: [Codex Computer Use](https://openai.com/index/codex-for-almost-everything/), [its docs](https://developers.openai.com/codex/app/computer-use), [its Windows notes](https://learn.chatgpt.com/docs/computer-use) and [MacStories on how it reads apps](https://www.macstories.net/notes/openais-new-codex-app-has-the-best-computer-use-feature-ive-ever-tested/) · [Cua Driver](https://github.com/trycua/cua) and [its tool reference](https://cua.ai/docs/cua-driver/reference/mcp-tools) · [OpenAI Agents API computer use](https://developers.openai.com/api/docs/guides/agents-api/tools/computer-use) · [Anthropic computer-use demo](https://github.com/anthropics/anthropic-quickstarts/tree/main/computer-use-demo) · [CursorTouch/Windows-MCP](https://github.com/CursorTouch/Windows-MCP) · [CursorTouch/MacOS-MCP](https://github.com/CursorTouch/MacOS-MCP) · [QwenLM/open-computer-use](https://github.com/QwenLM/open-computer-use) · [zavora-ai/computer-use-mcp](https://github.com/zavora-ai/computer-use-mcp) · [mediar-ai/mcp-server-macos-use](https://github.com/mediar-ai/mcp-server-macos-use) · [deploymenttheory/windows-mcp-server](https://github.com/deploymenttheory/windows-mcp-server) · [nuphus-mcp](https://github.com/mrpulor-gh/nuphus-mcp) · [computer-control-mcp](https://github.com/AB498/computer-control-mcp) · [microsoft/playwright-mcp](https://github.com/microsoft/playwright-mcp)
