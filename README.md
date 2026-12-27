<p align="center"><img src="docs/assets/hero.svg" alt="deskhand: computer use for AI agents. Verified writes, rules you set, a record you can check." width="100%"></p>

<p align="center">
  <a href="https://github.com/all3n2601/deskhand-mcp/actions/workflows/ci.yml"><img src="https://github.com/all3n2601/deskhand-mcp/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI status on main"></a>
  <a href="https://github.com/all3n2601/deskhand-mcp/actions/workflows/docs-deploy.yml"><img src="https://github.com/all3n2601/deskhand-mcp/actions/workflows/docs-deploy.yml/badge.svg?branch=main" alt="Docs site deploy status"></a>
  <a href="https://all3n2601.github.io/deskhand-mcp/"><img src="https://img.shields.io/badge/docs-all3n2601.github.io-338ced" alt="Documentation site"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="License: Apache-2.0"></a>
  <img src="https://img.shields.io/badge/version-0.0.1%20(not%20released)-lightgrey" alt="Version 0.0.1, not released">
</p>

<p align="center">
  <img src="https://img.shields.io/badge/built%20with-Rust-e76624?logo=rust&logoColor=white" alt="Built with Rust">
  <img src="https://img.shields.io/badge/MCP-stdio-00a888" alt="Model Context Protocol over stdio">
  <img src="https://img.shields.io/badge/macOS-checked%20on%20real%20apps-000000?logo=apple&logoColor=white" alt="macOS: checked on real apps">
  <img src="https://img.shields.io/badge/Linux-AT--SPI-fcc624?logo=linux&logoColor=black" alt="Linux: AT-SPI">
  <img src="https://img.shields.io/badge/Windows-UI%20Automation-0078d4" alt="Windows: UI Automation">
  <img src="https://img.shields.io/badge/browsers-Chrome%20%C2%B7%20Firefox-4285f4?logo=googlechrome&logoColor=white" alt="Browser extension for Chrome and Firefox">
</p>

<p align="center">
  <a href="https://github.com/all3n2601/deskhand-mcp/stargazers"><img src="https://img.shields.io/github/stars/all3n2601/deskhand-mcp?style=flat&logo=github" alt="GitHub stars"></a>
  <a href="https://github.com/all3n2601/deskhand-mcp/commits/main"><img src="https://img.shields.io/github/last-commit/all3n2601/deskhand-mcp" alt="Last commit"></a>
  <a href="https://github.com/all3n2601/deskhand-mcp/issues"><img src="https://img.shields.io/github/issues/all3n2601/deskhand-mcp" alt="Open issues"></a>
  <a href="https://github.com/all3n2601/deskhand-mcp/pulls"><img src="https://img.shields.io/github/issues-pr/all3n2601/deskhand-mcp" alt="Open pull requests"></a>
  <a href="CONTRIBUTING.md"><img src="https://img.shields.io/badge/PRs-welcome-brightgreen" alt="Pull requests welcome"></a>
  <a href="SECURITY.md"><img src="https://img.shields.io/badge/security-private%20reports-blueviolet" alt="Security: private vulnerability reports"></a>
</p>

<p align="center">
  <a href="docs/quickstart.md"><b>Quick start</b></a> ·
  <a href="https://all3n2601.github.io/deskhand-mcp/"><b>Docs site</b></a> ·
  <a href="docs/tools.md">Tools</a> ·
  <a href="docs/trust.md">Trust and safety</a> ·
  <a href="docs/roadmap.md">Roadmap</a> ·
  <a href="CHANGELOG.md">Changelog</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

**A computer-use engine for AI agents.** It lets an agent read and operate desktop apps (and, through a small extension, web pages in Chrome and Firefox) the way a person would, with the rules set by **you** and a record of everything it did.

It reads apps through the accessibility tree, not screenshots, so the agent presses *the Save button* instead of guessing at pixels. Writes are read back and checked. Policy, approvals, a stop key and an audit log sit between the agent and your machine, and the model cannot turn any of them off. It is a single Rust binary, `deskhand`, that speaks the [Model Context Protocol](https://modelcontextprotocol.io) over stdio, so Claude Code, Codex, Cursor or any other MCP client can use it.

> [!IMPORTANT]
> **Early: version 0.0.1, not released.** There is no signed download and no npm package yet; today you [build it from source](#install-and-try-it). macOS is the platform with real-app evidence. Linux and Windows are built and tested in CI, with fewer live checks. [docs/manual-tests.md](docs/manual-tests.md) says exactly what has and has not been run on a real machine.

> [!NOTE]
> **This repository was `deskhand-mcp`.** The earlier Swift and Rust server (releases 0.11.0 to 0.12.2) was replaced by this engine. Those releases and the npm package `deskhand-mcp` are in the history and in the [CHANGELOG](CHANGELOG.md), the first release of the engine will be numbered above 0.12.2, and the old tool names are mapped in [Migrating from deskhand-mcp](docs/migrating-from-deskhand-mcp.md). The engine's development history before the move is in [all3n2601/deskhand](https://github.com/all3n2601/deskhand) (archived).

## Contents

[Why use it](#why-use-it) · [How it works](#how-it-works) · [Install and try it](#install-and-try-it) · [Connect an MCP client](#connect-an-mcp-client) · [Set the rules](#set-the-rules) · [What it can do](#what-it-can-do) · [Browsers](#browsers) · [Build on it](#build-on-it) · [Platforms](#platforms) · [Numbers](#numbers) · [How it compares with Munim](#how-it-compares-with-munim-computer-use) · [Limits](#limits) · [Build and release status](#build-and-release-status) · [Layout](#layout) · [Documentation](#documentation) · [Contributing and support](#contributing-and-support)

## Why use it

<p align="center"><img src="docs/assets/loop.svg" alt="A request goes from the agent through policy and approval to the engine and the app; the value is then read back and the agent is told whether it was verified." width="100%"></p>

| | |
| --- | --- |
| **Verified, not hopeful** | A write sets the value through accessibility and reads it back. If the app ignored it, the answer says so. If the UI moved between your read and your action, the engine re-finds the element you meant (same role, title and ancestors) or refuses; it never acts on whatever now sits at the old id. |
| **You hold the controls** | Allow and deny lists for apps and sites, per-action approvals a person grants, a risky-label gate (Send, Delete, Buy...), per-minute budgets, a taint guard against prompt injection from the app's own text, and pressing Escape twice halts every action. The policy is set by whoever starts deskhand, never by the model. On macOS a small pill says which app the agent is using and that Escape twice stops it, and a pointer overlay shows where a pointer action lands. See [docs/trust.md](docs/trust.md). |
| **A record you can check** | Every call is written to an append-only, hash-chained audit log (`deskhand audit --verify`). Typed text is logged by length only. Any run can be recorded, replayed and viewed as one HTML file. |
| **Stays out of your way** | Accessibility actions work on an app in the background, and the engine counts, reports and hands back any focus an action steals ([docs/focus.md](docs/focus.md)). Pointer actions and `cmd` shortcuts need the app in front: by default they are refused, and `--foreground allow` brings the app forward for that one action and hands the front back (see [Limits](#limits)). |
| **Small and fast** | About 5 ms to start, a 7 MB binary, and one tool list of about 51 KB for 60 tools (see [Numbers](#numbers)). |

## How it works

An agent reads the state, acts on an id from that read, and checks the result. Every action passes six checks first, in order. The model cannot switch any of them off.

<p align="center"><img src="docs/assets/gates.svg" alt="Six checks an action passes: allow and deny lists, the stop key, the risky-label gate, the taint guard, budgets and a person's approval. A request on a Delete button is stopped with risky_blocked." width="100%"></p>

```
list_apps → read_tree TextEdit → set_value e12 "hello" → read_tree (or pass return_state)
```

`read_tree` gives one line per element with a short name like `e12`; `set_value`, `append_text` and `press` act on that name. Ids are positions in the read you made, so when the UI changes the engine re-finds the element or says it cannot.

## Install and try it

You need a [Rust toolchain](https://rustup.rs). Nothing is published yet, so build from a clone of this repository (macOS shown; Linux needs the AT-SPI accessibility bus and Windows uses UI Automation, and `deskhand doctor` says what is missing).

```sh
cargo build --release -p deskhand-cli
./target/release/deskhand doctor        # checks Accessibility and Screen Recording; --fix opens the right pane
./target/release/deskhand tree TextEdit # the element tree, with ids
./target/release/deskhand append TextEdit --role AXTextArea "hello"
```

macOS ties permissions to the program, so copy the binary somewhere stable (for example `~/bin/deskhand`) first, grant Accessibility to the app that launches it (your terminal or your MCP client), and restart that app. The [quick start](docs/quickstart.md) walks through it.

## Connect an MCP client

Always say which apps the agent may touch: with `--allow`, only those apps are reachable.

```sh
claude mcp add deskhand -- /path/to/deskhand mcp --allow TextEdit,Notes   # policy from flags
claude mcp add deskhand -- /path/to/deskhand mcp --daemon                 # through a daemon: leases and audit log
claude mcp add deskhand -- /path/to/deskhand mcp --foreground ask         # let an agent bring an app forward for a click, with your approval
```

Claude Desktop, Cursor and other clients take the same thing as JSON:

```json
{
  "mcpServers": {
    "deskhand": {
      "command": "/path/to/deskhand",
      "args": ["mcp", "--allow", "TextEdit,Notes"]
    }
  }
}
```

## Set the rules

The policy is set by whoever starts deskhand, from flags, a policy file, or both. A policy file is watched while running: an edit applies without a restart, and an edit that is not valid blocks everything. Details and every key are in [docs/policy.md](docs/policy.md).

```json
{
  "version": 2,
  "allow": ["TextEdit", "Mail", "Notes"],
  "deny": ["Terminal"],
  "ask": { "apps": ["Mail"], "sites": ["bank.example"], "actions": ["type_text"], "risky": true },
  "foreground": "ask",
  "capabilities": {
    "screenshot": "ask",
    "clipboard": "deny",
    "apps": {
      "Mail": { "input": "deny", "screenshot": "deny" },
      "TextEdit": { "screenshot": "allow" }
    }
  }
}
```

```sh
deskhand mcp --policy-file policy.json
deskhand policy explain Mail screenshot   # why a call would be allowed, asked or refused
deskhand approvals --watch --daemon       # grant or deny what is waiting for a person
deskhand audit --verify                   # check the hash chain of the audit log
```

| Flag | Effect |
| --- | --- |
| `--allow a,b` / `--deny a,b` | only these apps / never these apps (deny wins) |
| `--ask a,b`, `--ask-sites a.com`, `--ask-actions type_text` | a person must approve (prompt or Touch ID); with nobody to approve, it is a refusal |
| `--risky deny` | refuse a press on a control labelled Send, Delete, Buy, Pay, Submit... |
| `--max-actions-per-minute N` | budgets for actions, bytes read and focus steals |
| `--taint-guard enforce` | refuse an action steered by text that came from the app |
| `--clipboard read\|write\|both` | the clipboard is **off** unless you turn it on |
| `--foreground block\|ask\|allow` | what to do when a pointer action needs an app that is not in front |

## What it can do

60 tools, one list. The full list, every argument and every annotation is in [docs/tools.md](docs/tools.md) (generated from `tools/list`).

| Area | Tools |
| --- | --- |
| Read | `list_apps`, `read_tree` (`query`, `since` deltas, closed menus collapsed, off-screen rows skipped, OCR for apps with no tree), `find`, `read_text`, `element_at`, `ocr`, `list_windows`, `menu_list`, `watch_events`, `wait_for` |
| Act by element | `press` (focuses a text field that has no press action), `set_value`, `append_text`, `type_text`, `type_secret`, `press_key`, `perform` (select, scroll, show menu...), `scroll` by id tries the area's own scroll bars first, `menu_action`, `undo`, `run_steps` |
| Apps and windows | `launch_app` (can wait for a window), `activate_app`, `quit_app`, `manage_window`, `open_resource` |
| Pointer (app in front, or brought forward with `--foreground`) | `click_at`, `hover`, `drag`, `scroll` |
| Pictures and displays | `screenshot`, `zoom`, `ocr`, `list_displays` (macOS) |
| Pickers and media | `file_picker_state`, `file_picker_choose` (macOS), `get_media_state`, `media_control` |
| Clipboard (off unless you turn it on) | `clipboard_read`, `clipboard_write` |
| Browser (extension) | tabs (open, select, close, navigate), `read_tree` and `browser_read` on pages, `browser_fill` and `browser_form_snapshot`, `browser_select_option`, `browser_hover`, `browser_press_key`, `browser_screenshot`, `browser_upload_file`, `browser_handle_dialog`, `browser_page_errors`, `browser_request_credentials` (the person types the password; the model never sees it) |
| Engine | `doctor`, `metrics` |

## Browsers

A small extension lets a local deskhand daemon read and operate pages in your browser. It talks only to a native host that the browser launches, which talks only to a daemon on your machine, and the daemon applies the same policy. Password fields are listed but their values are never sent, and only http(s) pages are reachable.

```sh
cargo build                                    # builds deskhand and deskhand-browser-host
extension/build.sh chrome                      # -> extension/dist/chrome
deskhand browser install --browser chrome      # registers the native host
# chrome://extensions > Developer mode > Load unpacked > extension/dist/chrome
deskhand daemon --browser-bridge --allow Chrome --allow-sites example.com,docs.rs
```

The extension asks for access to all sites, because it must work on whichever page you point an agent at, so the daemon limits it: a blocklist by default, an allowlist with `--allow-sites`, a re-check of the address before every action, and a separate browser profile is the stronger boundary. Read [extension/README.md](extension/README.md), [docs/extension-permissions.md](docs/extension-permissions.md) and [docs/extension-privacy.md](docs/extension-privacy.md) before you use it on a profile that is signed in to anything.

## Build on it

Around the tools: a **daemon** with sessions, leases and the audit log; **approvals** a person grants; **recipes** (saved, parameterised `run_steps`) with schedules and triggers; **plugins** over a small JSON-RPC protocol; **trace, replay and eval** for deterministic reruns; and Python and TypeScript SDKs in [`sdk/`](sdk) (not published yet).

```toml
# recipes/textedit-append-text.toml
name = "textedit-append-text"
description = "Add text at the end of the document that is open in TextEdit. Reads nothing back and changes nothing else."
app = "TextEdit"

[params.text]
type = "string"
description = "The text to add at the end"
max_len = 2000
multiline = true

[[steps]]
tool = "append_text"
role = "AXTextArea"
text = "{{text}}"
```

```sh
deskhand recipe run textedit-append-text --param text="hello" --allow TextEdit
deskhand record --app TextEdit --out run.jsonl --daemon   # record what happens in an app
deskhand replay run.jsonl --dry-run --allow TextEdit      # plan every step, run none
deskhand view run.jsonl --out run.html                    # one HTML file you can open and share
deskhand eval                                             # the deterministic task suite
```

```python
import deskhand  # sdk/python

with deskhand.connect(name="my-agent", allow=["TextEdit"]) as dh:
    box = dh.tree("TextEdit", menus=False).find(role="AXTextArea")
    out = dh.append_text("TextEdit", box.id, "hello")
    print(out.verified, out.after)   # True hello
```

See [recipes](docs/recipes.md), [replay](docs/replay.md), [eval](docs/eval.md), [plugins](docs/plugins.md), the [Python SDK](sdk/python/README.md) and the [TypeScript SDK](sdk/typescript/README.md).

## Platforms

| | desktop apps | web pages (extension) |
| --- | --- | --- |
| macOS | Accessibility API: everything above. Checked on real apps | Chrome checked in a throwaway profile; Firefox and Zen written, not verified |
| Linux | AT-SPI: tree, verified append, press, events, focus detection (CI, GTK3 on X11). Wayland: reads and AT-SPI actions work, synthetic input and activation are explicitly unsupported ([docs/wayland.md](docs/wayland.md)) | not tested |
| Windows | UI Automation: tree, verified append, press, events, focus detection (a local WinForms run; CI builds it) | installer written, not tested in a browser |

## Numbers

One machine (Apple silicon, macOS 27). Munim Computer Use 0.20.1 (the signed release, checksum verified) was measured on 21 December 2026; deskhand's figures were re-taken on 22 December 2026 for the one-tool-list build. Method, raw files and what was not measured are in [docs/benchmark.md](docs/benchmark.md).

<p align="center"><img src="docs/assets/compare.svg" alt="Bar charts, deskhand against Munim 0.20.1. Start to initialize: 5.4 ms against 136 ms. Tool list size: 50.8 KB against 106.7 KB. Tools advertised: 60 against 60." width="100%"></p>

| | deskhand | Munim 0.20.1 |
| --- | --- | --- |
| Tools | 60 | 60 |
| `tools/list` size | 50,799 B | 106,668 B |
| Start to `initialize`, median of 7 | 5.4 ms | 136 ms |

Live task check (21 December, on the build before the one-list change) on TextEdit and Calculator, 24 tasks scored by an outside oracle (AppleScript, `pbpaste`, pixels), strict background mode, no focus change for either engine: the new engine passed 17, the old Swift server 15. The pointer tools were not part of it. Earlier read and write benchmarks against Munim 0.18.0 are in the benchmark page; they have **not** been re-run against 0.20.1.

## How it compares with Munim Computer Use

[Munim Computer Use](https://github.com/munimtechnologies/munim-computer-use) is the more mature project, with signed releases, three platforms in daily use, and background pointer input without bringing the app forward. deskhand's edge is trust, verification and size. The honest, row-by-row account is in **[docs/vs-munim.md](docs/vs-munim.md)**. In short:

| | deskhand | Munim 0.20.1 |
| --- | --- | --- |
| Clicks and hovers in an app that is **not** in front | refused (`foreground_required`) by default; with `--foreground allow` (or `ask`) the app is brought forward for that one action and the front handed back; no private APIs, so never silently in the background | yes, without bringing it forward (SkyLight on macOS) |
| Write read back and checked | every write | not described in its README; in our 0.18.0 runs 5 to 6 of 12 background writes landed |
| Stale element id | re-found by role, title and ancestors, or refused | refused |
| Per-app and per-site rules | allow / deny / ask, with a person's approval (prompt or Touch ID) | allow / ask / block |
| Taint guard, risky-label gate, budgets, hash-chained audit log | yes | not described in its README |
| Several agents on one desktop (daemon, leases) | yes | one process per client |
| Agent pointer overlay | macOS: a click-through pointer for pointer actions that passed every gate (`--no-indicator` turns it off) | yes |
| Live screenshot, `speak`/`listen`, `run_script`, recording | no | yes |
| Browser tools | 20 | 28, including network, console, downloads, evaluate |
| Platforms in daily use | macOS | macOS, Windows, Linux |
| Release | build from source | signed, notarized, npm launcher |

## Limits

- **Pointer tools need the app in front.** `click_at`, `hover`, `drag` and pointer `scroll` return `foreground_required` unless the app is frontmost and nothing covers the point. This is deliberate (decision D1 in [docs/roadmap.md](docs/roadmap.md): no private macOS APIs). `--foreground allow` (or `ask`, with a person's approval) lets the engine bring the app forward for that one action and hand the front back; it never moves your real pointer and never overrides the stop key, `user_active`, budgets, the risky gate or the app lists. What it still cannot do is deliver a click to an app that stays in the background. See [Foreground actions and the pointer](docs/focus.md#foreground-actions-and-the-pointer). Everything addressed by element id works in the background, including `scroll` through an area's own scroll bars. `cmd` shortcuts need the app in front too (or `--foreground`); `menu_action` is the background route.
- **Not yet checked live:** the foreground bring-forward and hand-back and the pointer overlay are tested against the fake platform, not run against real apps ([docs/manual-tests.md](docs/manual-tests.md)).
- **Not yet released.** Version 0.0.1; the signing and notarization pipeline ([docs/releasing.md](docs/releasing.md)) has had one rehearsal on a Mac, and the Mozilla signing of the Firefox add-on has not run yet.
- **Not measured:** task success with a model in the loop, a real tokenizer, apps other than Finder, TextEdit and Calculator, Windows and Linux timings, and the browser tools against a real signed-in browser.

## Build and release status

Every change is built and tested on macOS, Linux and Windows before it merges, and `main` is protected: a pull request, a linear history and passing checks. The checks a change has to pass are listed in [CONTRIBUTING.md](CONTRIBUTING.md); how a release is cut is in [docs/releasing.md](docs/releasing.md).

| Workflow | What it does | When it runs |
| --- | --- | --- |
| [`ci`](.github/workflows/ci.yml) | tests and clippy on three OSes; real Linux toolkits (GTK 3 and 4, Qt 6, Electron), WPF and WinUI on Windows, the extension in real Chrome and Firefox, the SDKs, packaging checks (Homebrew, winget, npm, extension), the registry entry, the docs site, `cargo-deny` and fuzzing | every push and pull request |
| [`docs-deploy`](.github/workflows/docs-deploy.yml) | builds the [docs site](https://all3n2601.github.io/deskhand-mcp/) and publishes it to GitHub Pages | a push to `main` that changes the docs, or by hand |
| [`prepare-release`](.github/workflows/prepare-release.yml) | bumps every version file, moves the changelog and opens the release pull request | by hand |
| [`release`](.github/workflows/release.yml) | builds, signs and notarizes the macOS binary, has Mozilla sign the Firefox add-on and drafts the release | a pushed version tag, or by hand for a rehearsal |
| [`publish-mcp`](.github/workflows/publish-mcp.yml) | publishes the npm package and the MCP Registry entry | started by `release` after it publishes the release, or by hand |
| [`eval`](.github/workflows/eval.yml) | runs a model through the task suite (it costs money) | by hand |

## Layout

<p align="center"><img src="docs/assets/architecture.svg" alt="MCP clients, SDKs and the CLI reach the mcp server or the daemon; both run the same engine, which calls the macOS, Linux, Windows or browser backend." width="100%"></p>

| Crate | Role |
| --- | --- |
| `crates/core` | types, the `Platform` trait, `Policy`, `Engine` (policy, approvals, timing, focus-steal detection, metrics), an in-memory `FakePlatform` for tests |
| `crates/platform-macos`, `platform-linux`, `platform-windows` | Accessibility (AX), AT-SPI and UI Automation backends |
| `crates/rpc` | JSON-RPC over a private local socket: server and client |
| `crates/mcp` | the MCP server: the one tool list |
| `crates/browser`, `extension/` | the browser bridge and the Chrome/Firefox extension |
| `crates/trace`, `crates/eval` | trace format, recorder and replayer; the deterministic task suite |
| `crates/plugins`, `plugin-sdk`, `plugin-workflows`, `plugin-watchers` | plugin host, SDK and the two built-in plugins |
| `crates/recipes`, `recipes/` | recipes and the built-in ones |
| `crates/cli` | the `deskhand` command |
| `sdk/python`, `sdk/typescript`, `npm/` | client SDKs and the planned npm launcher |
| `docs/`, `scripts/`, `packaging/`, `docker/` | the docs (also built into the site), release and CI scripts, Homebrew and winget packaging, the sandbox image |

## Documentation

Read it on the **[docs site](https://all3n2601.github.io/deskhand-mcp/)** (searchable, built from `docs/` on every change) or here:

| Start here | |
| --- | --- |
| [Quick start](docs/quickstart.md) | build, permissions, first read and act |
| [Tool reference](docs/tools.md) | every tool, argument and annotation |
| [Sandbox image](docs/sandbox.md) | a container with a virtual Linux desktop, so an agent works in a box (not published; build it yourself) |
| [Trust and safety](docs/trust.md) | policy, approvals, taint guard, the stop key, what is and is not a boundary |
| [Compared with Munim](docs/vs-munim.md) | the full comparison |
| [Benchmarks](docs/benchmark.md) · [Parity](docs/parity.md) | numbers and a tool-by-tool table against Munim |
| [Migrating from deskhand-mcp](docs/migrating-from-deskhand-mcp.md) | old tool name to native tool |
| [Focus](docs/focus.md) · [Replay](docs/replay.md) · [Recipes](docs/recipes.md) · [Plugins](docs/plugins.md) · [Eval](docs/eval.md) | the rest of the engine |
| [Releasing](docs/releasing.md) · [Docs site](docs/site.md) | how a release and the site are built |
| [Roadmap](docs/roadmap.md) · [PLAN](PLAN.md) · [CHANGELOG](CHANGELOG.md) · [Versioning](docs/versioning.md) | where it is going and what changed |

## Contributing and support

Contributions are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) says how to build, how to open a pull request and what a change needs before it merges; please read the [Code of Conduct](CODE_OF_CONDUCT.md) too. Bugs and ideas go in [issues](https://github.com/all3n2601/deskhand-mcp/issues). A security problem goes through [a private report](SECURITY.md), never a public issue.

## Credits

deskhand is a separate project with its own design and its own code. It is compared with [munim-computer-use](https://github.com/munimtechnologies/munim-computer-use) by Munim Technologies (Apache-2.0), and of its fork `deskhand-mcp`, whose repository this now is: the old code was replaced, and its history (which includes Munim's Apache-2.0 code, with its licence) stays in git. **No code from either is included.** If any is ever added, it keeps its licence and NOTICE, changed files are marked, and it is named in the file header and in [NOTICE](NOTICE). The rules are in [CONTRIBUTING.md](CONTRIBUTING.md).

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
