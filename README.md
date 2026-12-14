<!-- Banner Image -->

<p align="center">
  <a href="https://github.com/all3n2601/deskhand-mcp">
    <img alt="Deskhand MCP" height="128" src="./.github/resources/banner.png?v=2">
    <h1 align="center">Deskhand MCP</h1>
  </a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/deskhand-mcp"><img alt="npm" src="https://img.shields.io/npm/v/deskhand-mcp?style=flat-square&color=cb3837" /></a>
  <a href="https://github.com/all3n2601/deskhand-mcp/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/all3n2601/deskhand-mcp?style=flat-square" /></a>
  <a href="https://github.com/all3n2601/deskhand-mcp/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/all3n2601/deskhand-mcp/ci.yml?branch=main&style=flat-square&label=CI" /></a>
  <a aria-label="License" href="https://github.com/all3n2601/deskhand-mcp/blob/main/LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/License-Apache%202.0-success.svg?style=flat-square&color=33CC12" /></a>
  <a aria-label="MCP" href="https://modelcontextprotocol.io"><img alt="MCP stdio server" src="https://img.shields.io/badge/MCP-stdio%20server-8A2BE2?style=flat-square" /></a>
  <img alt="Platforms" src="https://img.shields.io/badge/Platforms-macOS%20%7C%20Windows%20%7C%20Linux-lightgrey?style=flat-square" />
</p>

**Deskhand MCP lets an AI agent use your computer while you keep using it.**

It is an [MCP](https://modelcontextprotocol.io) server for coding agents (Claude Code, Codex, T3 Code, Cursor, or any MCP client over stdio). The agent reads apps through their accessibility trees, acts by element id, and works in tabs of your signed-in **Chrome** and **Firefox** (tested on Zen) browsers. On macOS it does this without moving your pointer or taking focus.

<p align="center">
  <a href="#quick-start"><b>Quick start</b></a> ·
  <a href="#how-deskhand-is-different">How it is different</a> ·
  <a href="#benchmarks">Benchmarks</a> ·
  <a href="docs/README.md">Docs</a> ·
  <a href="https://all3n2601.github.io/deskhand-mcp/">Site</a>
</p>

<p align="center">
  <img src=".github/resources/hero-take.webp" width="720" alt="A Claude session in T3 Code calling Deskhand tools while a background browser tab and a TextEdit window update on the right">
  <br>
  <sub>A real recording, not an illustration: a Claude session in T3 Code calling Deskhand tools while a background browser tab and a TextEdit window update on the right. <a href="docs/site/img/hero-take.mp4">Open the full-quality mp4</a>.</sub>
</p>

```sh
claude mcp add deskhand -- npx -y deskhand-mcp
```

Deskhand MCP (Deskhand for short; the repository and package name are `deskhand-mcp`, the binary and its commands are still `deskhand`) is a fork of [Munim Computer Use](https://github.com/munimtechnologies/munim-computer-use) by Munim Technologies, and most of its core comes from that project. See [Credits and thanks](#credits-and-thanks).

## Contents

- [What you can do with it](#what-you-can-do-with-it)
- [How Deskhand is different](#how-deskhand-is-different)
- [Quick start](#quick-start)
- [How it works](#how-it-works)
- [Browser control: Chrome and Firefox](#browser-control-chrome-and-firefox)
- [Benchmarks](#benchmarks)
- [Working alongside you](#working-alongside-you)
- [Apps and sites the agent may use](#apps-and-sites-the-agent-may-use)
- [Tools](#tools-56)
- [Known problems](#known-problems)
- [Environment flags](#environment-flags)
- [Build, test and repository layout](#build-test-and-repository-layout)
- [Roadmap](#roadmap)
- [Contributing](#contributing)
- [Credits and thanks](#credits-and-thanks)

## What you can do with it

Ask your agent in plain language:

> Open Notes, create a note called Shopping and paste the list from my clipboard.

> In Chrome, fill the application form at this URL from my résumé. Do not submit it.

> Read this page and summarise it into a document in another app.

> Close every tab you opened and leave mine alone.

Behind those prompts the agent uses the tools in [Tools](#tools-56): `get_app_state` to read an app, element ids to act on it, `edit_text` to enter text and check it landed, `browser_read` and `browser_form_snapshot` with `browser_fill` for pages and forms, and `browser_request_credentials` so a password never passes through the conversation.

## How Deskhand is different

These are properties of Deskhand that were checked in this repository and on a Mac (see [docs/verification.md](docs/verification.md)). No other computer-use server was built or run for this README, so it makes no head-to-head claims against any of them; [compare it yourself](#compare-it-yourself) lists the questions to ask.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/resources/guardrails-dark.svg">
    <img alt="Four safeguards: background-only mode, a policy you control, passwords kept out of the conversation, and verified edits." src=".github/resources/guardrails-light.svg" width="800">
  </picture>
</p>

| Property | What it means for you | Seen live |
| -------- | --------------------- | --------- |
| **Background by design** (macOS) | The agent works in a window you are not looking at. Your mouse and your frontmost app stay yours. | While the agent clicked an element and appended text in a background TextEdit window, the mouse position and the frontmost app were identical before and after. |
| **Strict background-only mode** | An agent that must not interrupt you cannot, even if it tries. With `COMPUTER_USE_BACKGROUND_ONLY=1` the server refuses foreground handoffs. | `activate_app` returned `error: foreground_required: background-only mode refused to activate an app…`. |
| **Your signed-in browser** | The `browser_*` tools work in tabs of the Chrome or Firefox you already use, with your logins. No separate profile, no signing in again. | Both extensions connected on a Mac running 0.11.0 (`deskhand doctor`). |
| **Passwords stay out of the conversation** | Password and one-time-code fields are refused, and `browser_request_credentials` lets you type a secret into a prompt the model never sees. | Covered by the end-to-end browser test. |
| **A policy you control** | A `policy.json` can block apps and sites. A broken policy file blocks everything instead of being ignored. | A blocked app made `get_app_state`, `screenshot` and `activate_app` all return `policy_blocked`. |
| **Verified edits** | `edit_text` reads the value back, so the agent knows the text landed. | `appended to e3 via accessibility; verified: value is now "hello  world"`. |
| **Machine-readable errors** | Every result carries `structuredContent` with an `error_code`, so an agent branches on a code instead of parsing prose. | `policy_blocked`, `foreground_required`, `not_found`. |
| **One shared runtime for many sessions** | A per-user broker serves every agent session from one worker and one browser bridge, and stays up between sessions. Agent tabs stay until the session lease ends (15 minutes by default, `COMPUTER_USE_SESSION_LEASE_SECS`; `0` exits after a few seconds). | The broker suite passes: multiplexing, id isolation, cancellation isolation, worker restart, session isolation, disconnect cancellation, idle shutdown, and the lease. |
| **The same tools on every platform** | Switch machines without relearning the tool list. | `scripts/check-tool-parity.mjs` passes: 56 tools, identical in order, text and schema, with 4 macOS-only tools left out of the Windows and Linux list. |
| **A health check that names the fault** | When something is wrong, `deskhand doctor` says what, instead of leaving you to guess. | It prints permissions, bridge state, extension capabilities and versions, and native hosts as JSON. |

### Compare it yourself

If you are choosing between computer-use servers, these are the questions this README can answer for Deskhand, and that you should ask of any alternative:

1. While the agent works in a background window, does your mouse position or frontmost app change?
2. What happens when the only way to continue is to take your pointer or focus? Does it refuse, or silently take it?
3. Can you block an app or a site, and does an invalid rule fail closed?
4. Does an error come back as a code, or only as text?
5. How many tokens and how much time does one read of an app or page cost? See [Benchmarks](#benchmarks) for Deskhand's.
6. Does it use your signed-in browser, and does a password ever reach the model?

## Quick start

**1. Register it with your agent.** Nothing to build or install first: `npx` downloads the binary for your platform from the [latest release](https://github.com/all3n2601/deskhand-mcp/releases/latest) the first time it runs.

```sh
# Claude Code. Add `--scope user` to register it for every project.
claude mcp add deskhand -- npx -y deskhand-mcp
```

```toml
# Codex: ~/.codex/config.toml
[mcp_servers.deskhand]
command = "npx"
args = ["-y", "deskhand-mcp"]
```

```json
// Cursor: ~/.cursor/mcp.json
{ "mcpServers": { "deskhand": { "command": "npx", "args": ["-y", "deskhand-mcp"] } } }
```

It is also listed in the MCP Registry as `io.github.all3n2601/deskhand-mcp`. The package is `deskhand-mcp`; `deskhand` on npm is an unrelated project.

**2. On macOS, grant permissions once, then check the setup.**

```sh
npx -y deskhand-mcp request-permissions   # Accessibility and Screen Recording
npx -y deskhand-mcp doctor                # JSON report: permissions, bridges, extensions
```

**3. To use your browser, add its extension** (see [Browser control](#browser-control-chrome-and-firefox)). Apps work without this step.

`deskhand identity` prints the support directory (`~/Library/Application Support/deskhand` on a Mac). On Windows and Linux, `deskhand check-native-host` diagnoses the Chrome native-messaging host; on macOS use `deskhand doctor`. If something does not connect, see [docs/troubleshooting.md](docs/troubleshooting.md).

<details>
<summary><b>Build from source instead</b></summary>

The release assets are `deskhand-macos-universal.zip`, `deskhand-windows-x64.zip`, `deskhand-linux-x64.tar.gz`, and `deskhand-linux-arm64.tar.gz`, with `SHA256SUMS.txt`. The macOS build is ad-hoc signed, not notarized. Or build from a checkout:

```sh
# macOS (macOS 14+; Swift 5.9 or newer, built here with Swift 6.4.2 in about 24 seconds)
cd macos && swift build -c release

# Windows / Linux (Rust 1.100, pinned in rust-toolchain.toml)
cd windows-linux && cargo build --release
```

Then run the binary directly, and register it with its absolute path:

```sh
macos/.build/release/deskhand request-permissions   # Accessibility and Screen Recording
macos/.build/release/deskhand doctor                # JSON report: permissions, bridges, extensions
claude mcp add deskhand -- /path/to/deskhand
```

For Codex or Cursor, put the same absolute path in `command`.

</details>

### Sharing one runtime between sessions

`scripts/t3-only-deskhand-mcp.sh` starts the server through the broker, and exits with status 78 unless it was launched from T3 Code (tests for both pass). The broker keeps the environment of whichever client started it, so give every registration the same `env`.

## How it works

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/resources/how-it-works-dark.svg">
    <img alt="Agents talk over stdio to one broker per user. The broker reaches a worker that reads accessibility trees and sends events to one window of your apps, and a browser bridge that reaches Chrome and Firefox (Zen) over native messaging." src=".github/resources/how-it-works-light.svg" width="800">
  </picture>
</p>

The agent reads an app's accessibility tree, and every control gets an element id. It acts on an id, and the worker delivers the action to that one window instead of to the screen, so your pointer and focus are not involved. For web pages, the browser extension reads and fills the page from inside your browser and talks to the server over native messaging. Ownership, recovery and the health check are described in [docs/reliability.md](docs/reliability.md).

## Browser control: Chrome and Firefox

The `browser_*` tools drive your real, signed-in browsers over native messaging. Chrome is the default; pass `browser: "zen"` for the Firefox add-on, which is built and tested on Zen (macOS). Other Firefox builds are untested.

- **Chrome:** download `deskhand-chrome-extension.zip` from the [latest release](https://github.com/all3n2601/deskhand-mcp/releases/latest), unzip it and load it as an unpacked extension, then run `npx -y deskhand-mcp install-native-host`. From a checkout: load `chrome-extension/` instead, then run `deskhand install-native-host` (or `sh chrome-extension/install.sh`; `COMPUTER_USE_PATH` points it at the binary).
- **Zen (Firefox):** run `npx -y deskhand-mcp install-native-host`, then install the Mozilla-signed add-on [deskhand-zen-0.12.2.xpi](firefox-extension/signed/deskhand-zen-0.12.2.xpi): download it and drag it into Zen, or open it with File ▸ Open File. It is signed as an unlisted add-on, so it survives Zen restarts. From 0.12.0 the add-on updates itself; install it once by hand. To sign your own build, see [docs/releasing.md](docs/releasing.md). For development, loading `firefox-extension/manifest.json` from `about:debugging#/runtime/this-firefox` still works, as a temporary add-on that disappears on restart. `scripts/zen-signed.test.mjs` fails CI if the signed file no longer matches the source.

The agent works in its own tabs and leaves yours alone unless you hand one over with `browser_use_tab`. Tabs Zen has unloaded are listed as unloaded: the agent's own tabs, and any tab you hand over with `browser_use_tab`, are loaded again in the background when it needs them; your other tabs stay asleep. A tab one of the agent's clicks opens becomes the agent's, and if Zen selects it, your tab is put back in front. `browser_open_tab` and `browser_navigate` answer once the new document is there, and `return_state` and `wait_for_selector` work as in Chrome. `browser_fill` fills ARIA comboboxes in Zen with page events. `browser_screenshot`, `browser_hover`, `browser_select_option` and `browser_close_all_tabs` take `browser: "zen"`. `browser_handle_dialog` and `browser_page_errors` stay Chrome-only.

In both browsers a `browser_snapshot` number stays with its element until the element is gone, so the agent need not read the page again after every action. `changes_only: true`, on `browser_snapshot` or with `return_state`, returns only what was added, changed or removed since the last snapshot, and `expect_label` on `browser_click`, `browser_hover` and `browser_select_option` refuses, doing nothing, when the numbered element now reads something else. See [Stable numbers, change lists and `expect_label`](docs/browser-tools.md#stable-numbers-change-lists-and-expect_label).

The install steps were not re-run from scratch for this README; both extensions were already installed and connected. More detail: [docs/browser-tools.md](docs/browser-tools.md).

## Benchmarks

Every number below was measured, on the date and commit given. Sizes are characters divided by 4, the same estimate used for tokens throughout. Nothing here is compared with another server, because none was run.

### Browser tools in Chrome

Measured on 3 December 2026: MacBook Pro (Apple M4 Pro, 24 GB), macOS 27.2.1, release build of commit `2ce9eb2`, driving a throwaway headless Chrome for Testing profile and a page served from 127.0.0.1, through the extension and native host. One warm-up call dropped, then 20 timed calls, median reported. Three full runs agreed within 0.5 ms on every row. Reproduce it with `node scripts/bench.mjs --server <deskhand binary> --chrome <Chrome for Testing binary>`.

| Call | Median | Size (≈ tokens) |
| ---- | ------ | --------------- |
| `browser_list_tabs` | 1 ms | 20 |
| `browser_read`, a page of about 40 paragraphs | 1 ms | 553 |
| `browser_snapshot`, a page with a form | 1 ms | 74 |
| `browser_form_snapshot`, 4 fields | 1.5 ms | 70 |
| `browser_fill`, one field, read back and verified | 8 ms | 25 |

These are loopback, local-page numbers: they show what Deskhand itself adds, not what a slow site costs.

### Reliability under load and failure

| Check | Result |
| ----- | ------ |
| 200 `browser_list_tabs` calls at once | 0 failed, 65 to 85 ms in all (5 runs) |
| The native host is killed while the agent is working | Tools answer again in about 1.1 s, in all 15 samples |
| Chrome launched with the extension installed | Connected after 0.5 to 0.8 s; 4.3 s on the first run after a build |
| The server starts | Answers `initialize` in about 50 ms (160 ms on the first run after a build) |

### What it costs to have it loaded

`tools/list` returns 56 tools, about 22K tokens of schema. Set `COMPUTER_USE_BROWSER=0` to hide the `browser_*` tools if you only need desktop apps.

### Real browser, real page (Zen)

Measured on 28 November 2026: release build of commit `8206eef`, called over stdio with the repository's own MCP client (`scripts/mcp-client.mjs`), directly to the binary and not through the broker. One warm-up call dropped, then 10 timed calls, median reported.

| Call | Median | Size (≈ tokens) |
| ---- | ------ | --------------- |
| `browser_list_tabs`, `browser: "zen"`, `all: true`, 32 tabs | 0.008 s | 1.3K |
| `browser_read`, Zen, the GitHub page of this repository in a background tab | 0.041 s | 5.1K |
| `browser_snapshot`, same tab | 0.132 s | 2.6K |

These include the round trip through the Zen extension and its native host, and a real page over the network.

**Not measured.** Chrome on real, signed-in pages (only a local page in headless Chrome was timed), Windows, Linux, and desktop reads of a large file list. A Finder benchmark was attempted and abandoned: the Finder window opened on a different Space from the agent's window, so it was not reachable, and moving your Spaces to force it was not worth it. Earlier versions of this README had numbers for those cases and for other servers; they came from a different codebase and machine and have been removed.

What passed in tests, and what did not run, is in [docs/verification.md](docs/verification.md).

## Working alongside you

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/resources/background-by-design-dark.svg">
    <img alt="A lit agent window sits behind your own window. While the agent edits text in it, your pointer and your frontmost app stay where they were." src=".github/resources/background-by-design-light.svg" width="800">
  </picture>
</p>

**macOS.** Element actions use accessibility; coordinate actions are delivered as events addressed to the target window. Verified here: pointer and frontmost app unchanged during an element click and a verified text edit in a background app.

Coordinate actions given without an `app` are delivered to the window under that point. Observed live: `click` at (400, 400) with no `app` returned `clicked at (400, 400) in background`, so aim coordinates carefully, or pass `app`. A drag that leaves its source window is refused, with an error telling the caller what to pass (`PointerTools.swift:236`).

**Windows and Linux.** The Rust server builds and its 222 unit tests pass on this Mac, but it was not run against a Windows or Linux desktop, so how well it works alongside you there is unverified here. The source says Windows UI Automation patterns avoid the pointer where they apply, and that Linux pointer input moves the real pointer; see [docs/reliability.md](docs/reliability.md) and [docs/deep-tools.md](docs/deep-tools.md).

### Strict background-only mode

Set `COMPUTER_USE_BACKGROUND_ONLY=1` for an agent that must not interrupt you. Fallbacks that would take focus, move the real pointer or show a popup fail with a `foreground_required` result instead. The process policy cannot be disabled by an agent argument.

## Apps and sites the agent may use

Put a `policy.json` in the support directory, or point `COMPUTER_USE_POLICY` at a file:

```json
{
  "apps": { "Keychain Access": "block", "com.apple.MobileSMS": "ask" },
  "sites": { "bank.example": "block", "mail.google.com": "ask", "*": "allow" }
}
```

- `block` was tested: blocked apps return `policy_blocked` from `get_app_state`, `screenshot` and `activate_app`.
- An invalid policy file blocks everything (tested).
- `ask` and the site rules exist in the source (`Policy.swift`) and are documented in the policy header; they were not exercised in this verification run.
- This is a guard rail for an agent that follows its instructions, not a sandbox: a coordinate click lands wherever it points, and a whole-display screenshot shows every window.

## Tools (56)

macOS lists 56 tools. The Rust server lists 52: `manage_window`, `menu_action`, `file_picker_state` and `file_picker_choose` are macOS only. Both lists were read from `tools/list` of the built binaries.

| Area | Tools |
| ---- | ----- |
| See | `list_apps`, `get_app_state`, `read_text`, `observe_app`, `list_windows`, `get_media_state`, `screenshot`, `zoom`, `list_displays`, `wait_for_state` |
| Act | `open_app`, `open_resource`, `click`, `right_click`, `hover`, `drag`, `scroll`, `type_text`, `set_value`, `edit_text`, `select_text`, `press_key`, `manage_window`, `media_control`, `menu_action`, `activate_app`, `wait`, `run_steps` |
| Clipboard | `clipboard_read`, `clipboard_write` |
| Browser | `browser_open_tab`, `browser_list_tabs`, `browser_use_tab`, `browser_release_tab`, `browser_select_tab`, `browser_close_tab`, `browser_close_all_tabs`, `browser_preserve_tab`, `browser_navigate`, `browser_snapshot`, `browser_form_snapshot`, `browser_read`, `browser_screenshot`, `browser_click`, `browser_select_option`, `browser_hover`, `browser_handle_dialog`, `browser_page_errors`, `browser_type`, `browser_fill`, `browser_upload_file`, `browser_press_key`, `browser_frames`, `browser_request_credentials` |
| File picker (macOS) | `file_picker_state`, `file_picker_choose` |

Every result carries `structuredContent`. `run_steps` runs a list of known actions in one call and stops at the first failure; its test passes. Per-tool behavior: [docs/deep-tools.md](docs/deep-tools.md) and [docs/browser-tools.md](docs/browser-tools.md). The agent-side operating loop is in [skills/deskhand/SKILL.md](skills/deskhand/SKILL.md).

## Known problems

These limits are still true.

- **Zen page content through desktop tools.** A Zen or Firefox window whose accessibility tree has no elements returns `error: unsupported:` and says to read and edit the page with the `browser_*` tools. A window that does expose elements is read as usual. Taking focus to force a richer tree is not done.
- **Coordinate clicks without `app`** go to the window under the point (see [Working alongside you](#working-alongside-you)).

## Environment flags

Each flag below was found in the source.

| Variable | Effect |
| -------- | ------ |
| `COMPUTER_USE_BROWSER=0` | Hide the `browser_*` tools |
| `COMPUTER_USE_AGENT_CURSOR=0` | Do not draw the agent pointer |
| `COMPUTER_USE_AGENT_CURSOR_TASK_FADE_SECS` | How long the pointer waits before fading after the last tool call |
| `COMPUTER_USE_USE_INDICATOR=0` | Do not draw the ownership glow |
| `COMPUTER_USE_ALLOW_SECURE_FIELD_INPUT=1` | Allow typing into password fields |
| `COMPUTER_USE_BACKGROUND_ONLY=1` | Refuse foreground focus, real-pointer and popup fallbacks |
| `COMPUTER_USE_REMOTE_CONTROL=1` | Remote-desktop mode: input takes over the real pointer. `BACKGROUND_ONLY` takes precedence |
| `COMPUTER_USE_PARK_WINDOWS=0` | macOS: do not move minimized or hidden windows to an invisible display to act on them |
| `COMPUTER_USE_POLICY=<file>` | Where to read the app and site policy |
| `COMPUTER_USE_PROFILE` | Run under an embedding app's identity ([docs/embedding.md](docs/embedding.md)) |
| `COMPUTER_USE_PATH` | Binary path for `chrome-extension/install.sh` |
| `COMPUTER_USE_BINARY` | Binary the npm launcher runs instead of downloading one |

## Build, test and repository layout

| Path | What |
| ---- | ---- |
| `macos/` | Swift server (Accessibility API, ScreenCaptureKit), broker, doctor, Zen bridge |
| `windows-linux/` | Rust server: UI Automation on Windows, AT-SPI and X11 on Linux |
| `chrome-extension/` | Chrome extension and native-host installers |
| `firefox-extension/` | Zen add-on (`page-scripts.js` and the prompt files are generated from the Chrome extension) |
| `scripts/` | Launcher, test suites, benchmark, tool-definition and parity tools, Zen page-script generator |
| `skills/deskhand/` | The agent skill for Claude Code and Codex |
| `docs/` | Reliability, deep tools, browser tools, troubleshooting, releasing, design notes ([index](docs/README.md)) |
| `npm/` | npm launcher, published as `deskhand-mcp` |

On Fedora, install `gcc pkgconf-pkg-config clang-devel pipewire-devel libdrm-devel mesa-libgbm-devel mesa-libEGL-devel wayland-devel libxcb-devel` before building the Rust server (not tested here).

```sh
cd windows-linux && cargo test
cd macos && swift test
node scripts/check-tool-parity.mjs
node scripts/t3-only-wrapper.test.mjs
node scripts/build-zen-page-scripts.test.mjs
node scripts/run-steps.test.mjs macos/.build/release/deskhand
node scripts/broker.test.mjs macos/.build/release/deskhand
node scripts/lifecycle-process.test.mjs macos/.build/release/deskhand
node scripts/zen-bridge.test.mjs macos/.build/release/deskhand
node chrome-extension/background.test.mjs
node firefox-extension/background.test.mjs
# Live, on a Mac with Accessibility and Screen Recording; drives TextEdit and Zen:
node scripts/deep-tools.e2e.mjs macos/.build/release/deskhand
```

Edit tool definitions with `scripts/tool-defs.mjs`, which rewrites the Swift and Rust lists together. After changing a Chrome page reader, run `node scripts/build-zen-page-scripts.mjs`.

## Roadmap

- [x] An empty Zen accessibility tree returns `error: unsupported:` and points at the `browser_*` tools. The Chrome end-to-end test passes when the native host is registered in Application Support and the server path is absolute
- [x] `browser_fill` for ARIA comboboxes. [Design](docs/superpowers/specs/2026-11-23-aria-combobox-fill-design.md)
- [x] Release binaries, and publishing to npm as `deskhand-mcp` and to the MCP Registry (`deskhand` on npm is an unrelated project). The macOS build is ad-hoc signed, not notarized
- [x] A Mozilla-signed Zen add-on, so it survives a Zen restart. [`firefox-extension/signed/`](firefox-extension/signed/)
- [x] Keep the broker running between sessions. Agent tabs stay until the idle lease; `browser_preserve_tab` hands a tab to the user and the lease does not close it
- [ ] Measure Windows and Linux on real desktops
- [ ] See the [Codex parity map](docs/codex-computer-use-parity.md) for further gaps

## Contributing

Issues and pull requests are welcome at [all3n2601/deskhand-mcp](https://github.com/all3n2601/deskhand-mcp). Read [CONTRIBUTING.md](CONTRIBUTING.md) first, and report vulnerabilities privately as described in [SECURITY.md](SECURITY.md). Changes are made test-first; run the suites above before sending one. More documentation is indexed in [docs/](docs/README.md), including [troubleshooting](docs/troubleshooting.md) and the [changelog](CHANGELOG.md). Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md). If Deskhand is useful to you, a star helps other people find it.

## Credits and thanks

**Thank you to Munim and [Munim Technologies](https://github.com/munimtechnologies).** Deskhand exists because of [Munim Computer Use](https://github.com/munimtechnologies/munim-computer-use). The idea of a computer-use server that reads accessibility trees, works in the background and leaves the user's pointer alone, and a large part of the code that does it, are theirs. Deskhand started from that code and builds on it, and their copyright notice stays in [`LICENSE`](LICENSE). If Deskhand is useful to you, go and star the original.

Thanks also to [arc-cua](https://github.com/shhivv/arc-cua) (MIT): on-screen pruning, dialog scoping, notification-based settling, OCR fallback, menu shortcuts and window parking follow its approach.

Deskhand is a modified version of an Apache-2.0 licensed work. Modifications are copyright 2026 the Deskhand contributors. Licensed under the Apache License 2.0; see [`LICENSE`](LICENSE).
