<p align="center"><img src="docs/assets/hero.svg" alt="deskhand: computer use for AI agents. Verified writes, rules you set, a record you can check." width="100%"></p>

<p align="center">
  <a href="https://www.npmjs.com/package/deskhand-mcp"><img src="https://img.shields.io/npm/v/deskhand-mcp?logo=npm&label=npm" alt="npm version"></a>
  <a href="https://github.com/all3n2601/deskhand-mcp/releases/latest"><img src="https://img.shields.io/github/v/release/all3n2601/deskhand-mcp?label=release" alt="Latest release"></a>
  <a href="https://github.com/all3n2601/deskhand-mcp/actions/workflows/ci.yml"><img src="https://github.com/all3n2601/deskhand-mcp/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI status on main"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="License: Apache-2.0"></a>
  <img src="https://img.shields.io/badge/MCP-stdio-00a888" alt="Model Context Protocol over stdio">
  <img src="https://img.shields.io/badge/macOS%20%C2%B7%20Linux%20%C2%B7%20Windows-informational" alt="macOS, Linux and Windows">
</p>

<p align="center">
  <a href="#get-started"><b>Get started</b></a> ·
  <a href="https://all3n2601.github.io/deskhand-mcp/"><b>Docs site</b></a> ·
  <a href="docs/tools.md">Tools</a> ·
  <a href="docs/trust.md">Trust and safety</a> ·
  <a href="docs/roadmap.md">Roadmap</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

**A computer-use engine for AI agents.** It lets an agent read and operate desktop apps (and, through a small extension, web pages in Chrome and Firefox) the way a person would, with the rules set by **you** and a record of everything it did.

It reads apps through the accessibility tree, not screenshots, so the agent presses *the Save button* instead of guessing at pixels. Writes are read back and checked. Policy, approvals, a stop key and an audit log sit between the agent and your machine, and the model cannot turn any of them off. It is a single Rust binary, `deskhand`, that speaks the [Model Context Protocol](https://modelcontextprotocol.io) over stdio, so Claude Code, Codex, Cursor or any other MCP client can use it.

> [!NOTE]
> **Platform support.** The signed, notarized download and the npm launcher are for **macOS**, which is also the platform with the most real-app evidence. Linux and Windows are built and tested in CI and you [build them from source](#build-from-source). [docs/manual-tests.md](docs/manual-tests.md) says exactly what has and has not been run on a real machine.

## Get started

You need macOS and [Node 18 or later](https://nodejs.org). Nothing is compiled: the launcher downloads the signed binary on its first run, checks its SHA-256, and refuses it unless it is signed by the project's Apple Team ID.

**1. Install and check**

```sh
npm install -g deskhand-mcp
deskhand doctor            # checks Accessibility and Screen Recording; add --fix to open the right pane
```

To skip the global install, run `npx -y deskhand-mcp <command>` instead of `deskhand <command>`.

**2. Grant the permissions.** In System Settings > Privacy & Security, switch on **Accessibility** for the app that launches deskhand (your terminal, or your MCP client such as Claude Desktop or Cursor), then **restart that app** and run `deskhand doctor` again. Switch on **Screen Recording** too only if you want `screenshot`, `zoom` and `ocr`. macOS ties the grant to the program, so a binary that moves keeps asking.

**3. Connect an MCP client.** Always say which apps the agent may touch: with `--allow`, only those apps are reachable.

```sh
claude mcp add deskhand -- deskhand mcp --allow TextEdit,Notes
```

Claude Desktop, Cursor and other clients take the same thing as JSON. Desktop apps often do not see your shell's `PATH`, so give the absolute path from `which deskhand`, or use `npx`:

```json
{
  "mcpServers": {
    "deskhand": {
      "command": "npx",
      "args": ["-y", "deskhand-mcp", "mcp", "--allow", "TextEdit,Notes"]
    }
  }
}
```

**4. Try it.** Open a blank TextEdit document and ask the agent to list the apps it can see, read TextEdit and append a line. Or do it by hand:

```sh
deskhand tree TextEdit                                 # the element tree, with ids
deskhand append TextEdit --role AXTextArea "hello"     # writes, reads back, says whether it was verified
```

The [quick start](docs/quickstart.md) has the details, the flags and what to do when a permission is missing.

### Build from source

For Linux, Windows or a change of your own, you need a [Rust toolchain](https://rustup.rs). Linux needs the AT-SPI accessibility bus and Windows uses UI Automation; `deskhand doctor` says what is missing.

```sh
git clone https://github.com/all3n2601/deskhand-mcp && cd deskhand-mcp
cargo build --release -p deskhand-cli
./target/release/deskhand doctor
```

Copy the binary somewhere stable, for example `~/bin/deskhand`, and use that path in your client.

## Why use it

<p align="center"><img src="docs/assets/loop.svg" alt="A request goes from the agent through policy and approval to the engine and the app; the value is then read back and the agent is told whether it was verified." width="100%"></p>

| | |
| --- | --- |
| **Verified, not hopeful** | A write sets the value through accessibility and reads it back. If the app ignored it, the answer says so. If the UI moved between your read and your action, the engine re-finds the element you meant (same role, title and ancestors) or refuses; it never acts on whatever now sits at the old id. |
| **You hold the controls** | Allow and deny lists for apps and sites, per-action approvals a person grants, a risky-label gate (Send, Delete, Buy...), budgets, a taint guard against prompt injection from the app's own text, and pressing Escape twice halts every action. The policy is set by whoever starts deskhand, never by the model. See [docs/trust.md](docs/trust.md). |
| **A record you can check** | Every call goes into an append-only, hash-chained audit log (`deskhand audit --verify`). Typed text is logged by length only. Any run can be recorded, replayed and viewed as one HTML file. |
| **Stays out of your way** | Actions by element id work on an app in the background, and the engine counts and reports any focus an action steals ([docs/focus.md](docs/focus.md)). On macOS clicks, drags, scrolls and `cmd` shortcuts reach a window that is behind others or on another Space too, with the front app and your cursor left alone. |
| **Small and fast** | About 5 ms to start, a 7 MB binary, and one tool list of about 51 KB for 60 tools (see [Numbers](#numbers)). |

## How it works

An agent reads the state, acts on an id from that read, and checks the result. Every action passes six checks first, in order, and the model cannot switch any of them off.

<p align="center"><img src="docs/assets/gates.svg" alt="Six checks an action passes: allow and deny lists, the stop key, the risky-label gate, the taint guard, budgets and a person's approval. A request on a Delete button is stopped with risky_blocked." width="100%"></p>

```
list_apps → read_tree TextEdit → set_value e12 "hello" → read_tree (or pass return_state)
```

`read_tree` gives one line per element with a short name like `e12`; `set_value`, `append_text` and `press` act on that name. Ids are positions in the read you made, so when the UI changes the engine re-finds the element or says it cannot.

## Set the rules

The policy is set by whoever starts deskhand, from flags, a policy file, or both. A policy file is watched while running: an edit applies without a restart, and an edit that is not valid blocks everything. Every key is in [docs/policy.md](docs/policy.md).

| Flag | Effect |
| --- | --- |
| `--allow a,b` / `--deny a,b` | only these apps / never these apps (deny wins) |
| `--ask a,b`, `--ask-sites a.com`, `--ask-actions type_text` | a person must approve (prompt or Touch ID); with nobody to approve, it is a refusal |
| `--risky deny` | refuse a press on a control labelled Send, Delete, Buy, Pay, Submit... |
| `--max-actions-per-minute N` | budgets for actions, bytes read and focus steals |
| `--taint-guard enforce` | refuse an action steered by text that came from the app |
| `--clipboard read\|write\|both` | the clipboard is **off** unless you turn it on |
| `--foreground block\|ask\|allow` | what to do when a pointer action needs an app that is not in front (Windows and Linux; on macOS it does not) |
| `--daemon` | go through a running `deskhand daemon`: sessions, leases and the audit log |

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

## What it can do

60 tools, one list. Every argument and annotation is in [docs/tools.md](docs/tools.md) (generated from `tools/list`).

| Area | Tools |
| --- | --- |
| Read | `list_apps`, `read_tree` (`query`, `since` deltas, closed menus collapsed, OCR for apps with no tree), `find`, `read_text`, `element_at`, `ocr`, `list_windows`, `menu_list`, `watch_events`, `wait_for` |
| Act by element | `press`, `set_value`, `append_text`, `type_text`, `type_secret`, `press_key`, `perform`, `scroll`, `menu_action`, `undo`, `run_steps` |
| Apps and windows | `launch_app`, `activate_app`, `quit_app`, `manage_window`, `open_resource` |
| Pointer (in the background on macOS; elsewhere app in front, or `--foreground`) | `click_at`, `hover`, `drag`, `scroll` |
| Pictures and displays | `screenshot`, `zoom`, `ocr`, `list_displays` (macOS) |
| Pickers and media | `file_picker_state`, `file_picker_choose` (macOS), `get_media_state`, `media_control` |
| Clipboard (off unless you turn it on) | `clipboard_read`, `clipboard_write` |
| Browser (extension) | tabs, `browser_read`, `browser_fill`, `browser_form_snapshot`, `browser_select_option`, `browser_hover`, `browser_press_key`, `browser_screenshot`, `browser_upload_file`, `browser_handle_dialog`, `browser_page_errors`, `browser_request_credentials` (the person types the password; the model never sees it) |
| Engine | `doctor`, `metrics` |

## Browsers

A small extension lets a local deskhand daemon read and operate pages in your browser. It talks only to a native host that the browser launches, which talks only to a daemon on your machine, and the daemon applies the same policy. Password fields are listed but their values are never sent, and only http(s) pages are reachable.

| Browser | Extension |
| --- | --- |
| Firefox and Zen | The Mozilla-signed `deskhand-firefox-<version>.xpi` on the [latest release](https://github.com/all3n2601/deskhand-mcp/releases/latest) |
| Chrome | [Deskhand Browser Bridge](https://chromewebstore.google.com/detail/deskhand-browser-bridge/cmapicgiebjcmapmakocilhhgmehhncp) on the Chrome Web Store |

The extension needs the native host, `deskhand-browser-host`. Releases after 0.13.2 install it with the npm launcher, next to `deskhand`, so this is all it takes:

```sh
deskhand browser install --browser firefox   # registers the native host (chrome, chromium and zen too)
deskhand daemon --browser-bridge --allow Firefox --allow-sites example.com,docs.rs
```

On 0.13.2 the launcher installs only `deskhand`, so `browser install` fails with "cannot copy the host binary". Take both files from the [release](https://github.com/all3n2601/deskhand-mcp/releases/latest) zip instead (or build from source) and run `deskhand` from there by its absolute path:

```sh
chmod +x stage/deskhand stage/deskhand-browser-host   # a zip does not keep the executable bit
/absolute/path/to/stage/deskhand browser install --browser firefox
```

The extension asks for access to all sites because it must work on whichever page you point an agent at, so the daemon limits it: a blocklist by default, an allowlist with `--allow-sites`, a re-check of the address before every action, and a separate browser profile is the stronger boundary. Read [extension/README.md](extension/README.md), [docs/extension-permissions.md](docs/extension-permissions.md) and [docs/extension-privacy.md](docs/extension-privacy.md) before you use it on a profile that is signed in to anything.

## Build on it

Around the tools: a **daemon** with sessions, leases and the audit log; **approvals** a person grants; **recipes** (saved, parameterised `run_steps`) with schedules and triggers; **plugins** over a small JSON-RPC protocol; **trace, replay and eval** for deterministic reruns; and Python and TypeScript SDKs in [`sdk/`](sdk) (not published yet).

```sh
deskhand recipe run textedit-append-text --param text="hello" --allow TextEdit
deskhand record --app TextEdit --out run.jsonl --daemon   # record what happens in an app
deskhand replay run.jsonl --dry-run --allow TextEdit      # plan every step, run none
deskhand view run.jsonl --out run.html                    # one HTML file you can open and share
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

| | Desktop apps | Web pages (extension) | Install |
| --- | --- | --- | --- |
| macOS | Accessibility API: everything above, checked on real apps | Chrome, Firefox and Zen checked headless in a throwaway profile | signed, notarized download; npm |
| Linux | AT-SPI: tree, verified append, press, events, focus detection (CI, GTK 3 on X11). Wayland reads and AT-SPI actions work; synthetic input is unsupported ([docs/wayland.md](docs/wayland.md)) | Chrome and Firefox checked headless on WSL | [from source](#build-from-source) |
| Windows | UI Automation: tree, verified append, press, events, focus detection (a local WinForms run; CI builds it) | Chrome and Firefox checked headless | [from source](#build-from-source) |

"Checked headless" means a scripted run against a test page, not a real signed-in browser; that has not been done.

## How it compares

A short version; the full tables, with where deskhand is ahead and where it is behind, and a source for every row, are in **[docs/comparison.md](docs/comparison.md)** (read 29 December 2026).

| | deskhand | [Munim](https://github.com/munimtechnologies/munim-computer-use) | [Cua Driver](https://github.com/trycua/cua) | [Windows-MCP](https://github.com/CursorTouch/Windows-MCP) | [Playwright MCP](https://github.com/microsoft/playwright-mcp) |
| --- | --- | --- | --- | --- | --- |
| Platforms | macOS signed; Linux, Windows from source | macOS, Windows, Linux | macOS, Windows, Linux | Windows | browser only |
| Reads through | accessibility tree | accessibility tree, OCR, screenshots | accessibility tree, screenshots | UI Automation tree | accessibility snapshots |
| Rules per app and site | yes, hot-reloaded file | yes | allow-list manifest | tool lists, control policies | origin lists (not a boundary) |
| Human approval | yes | yes | no built-in dialog | consent countdown | no |
| Secrets the model never sees | yes | yes (you type it) | not found in docs | not found in docs | a secrets file (not a boundary) |
| Verifiable audit log | hash-chained, exportable | call recording | activity events | none by default | session save |
| Background pointer input | yes on macOS | yes on macOS | where supported | partly | not applicable |

deskhand is the smaller and the more controllable one; the others are further along in reach and maturity. Read the page before choosing.

## Numbers

One machine (Apple silicon, macOS 27). Munim Computer Use 0.20.1 was measured on 21 December 2026; deskhand's figures were re-taken on 22 December 2026. Method, raw files and what was not measured are in [docs/benchmark.md](docs/benchmark.md).

<p align="center"><img src="docs/assets/compare.svg" alt="Bar charts, deskhand against Munim 0.20.1. Start to initialize: 5.4 ms against 136 ms. Tool list size: 50.8 KB against 106.7 KB. Tools advertised: 60 against 60." width="100%"></p>

| | deskhand | Munim 0.20.1 |
| --- | --- | --- |
| Tools | 60 | 60 |
| `tools/list` size | 50,799 B | 106,668 B |
| Start to `initialize`, median of 7 | 5.4 ms | 136 ms |

[Munim Computer Use](https://github.com/munimtechnologies/munim-computer-use) is the more mature project: three platforms in daily use, more browser tools, and background pointer input without bringing the app forward. deskhand's edge is trust, verification and size. The honest, row-by-row account is in [docs/vs-munim.md](docs/vs-munim.md).

## Limits

- **Pointer tools in the background are macOS only, and use private calls.** `click_at`, `drag`, pointer `scroll` and `cmd` shortcuts reach a window that is behind others, covered, or on another Space without bringing it forward or moving your pointer. A minimized window or a hidden app takes no pointer: deskhand uses accessibility there or says why not. `hover` seldom shows a hover effect, and an app is free to ignore any of it, which the result then says. Apple can change the private calls; without them (or with `DESKHAND_PRIVATE_API=off`), and always on Windows and Linux, a pointer action returns `foreground_required` unless the app is in front and nothing covers the point, and `--foreground allow` (or `ask`, with your approval) brings it forward for that one action and hands the front back. See [Foreground actions and the pointer](docs/focus.md#foreground-actions-and-the-pointer).
- **Not yet checked live:** the foreground bring-forward and hand-back and the pointer overlay are tested against the fake platform, not against real apps ([docs/manual-tests.md](docs/manual-tests.md)).
- **No Linux or Windows download.** Only macOS has a signed release; the others are built from source.
- **Not measured:** task success with a model in the loop, a real tokenizer, apps other than Finder, TextEdit and Calculator, Windows and Linux timings, and the browser tools against a real signed-in browser.

## Documentation

Read it on the **[docs site](https://all3n2601.github.io/deskhand-mcp/)** (searchable, built from `docs/` on every change) or here:

| Start here | |
| --- | --- |
| [Quick start](docs/quickstart.md) | install, permissions, first read and act |
| [Tool reference](docs/tools.md) | every tool, argument and annotation |
| [Trust and safety](docs/trust.md) · [Policy](docs/policy.md) | policy, approvals, taint guard, the stop key, what is and is not a boundary |
| [Focus](docs/focus.md) · [Replay](docs/replay.md) · [Recipes](docs/recipes.md) · [Plugins](docs/plugins.md) · [Eval](docs/eval.md) | the rest of the engine |
| [Compared with Munim](docs/vs-munim.md) · [Benchmarks](docs/benchmark.md) · [Parity](docs/parity.md) | the full comparison |
| [Migrating from the old deskhand-mcp](docs/migrating-from-deskhand-mcp.md) | old tool name to native tool |
| [Sandbox image](docs/sandbox.md) | a container with a virtual Linux desktop (not published; build it yourself) |
| [Releasing](docs/releasing.md) · [Roadmap](docs/roadmap.md) · [CHANGELOG](CHANGELOG.md) · [Versioning](docs/versioning.md) | how a release is cut, where it is going, what changed |

## Contributing and support

Contributions are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) says how to build, the repository layout, the CI checks and what a change needs before it merges; please read the [Code of Conduct](CODE_OF_CONDUCT.md) too. Bugs and ideas go in [issues](https://github.com/all3n2601/deskhand-mcp/issues). A security problem goes through [a private report](SECURITY.md), never a public issue.

## History and credits

This repository was the earlier Swift and Rust `deskhand-mcp` server (releases 0.11.0 to 0.12.2). Its code was replaced by this engine, a separate rewrite; the first release of the engine is 0.13.2, on the same npm package and MCP registry entry. The old releases stay in the history, and the old tool names are mapped in [Migrating from the old deskhand-mcp](docs/migrating-from-deskhand-mcp.md). The engine's development history before the move is in the archived [all3n2601/deskhand](https://github.com/all3n2601/deskhand).

deskhand is compared with [munim-computer-use](https://github.com/munimtechnologies/munim-computer-use) by Munim Technologies (Apache-2.0), and with its own fork `deskhand-mcp`, whose repository this now is: its history, which includes Munim's Apache-2.0 code and licence, stays in git. **No code from either is included.** If any is ever added, it keeps its licence and NOTICE, changed files are marked, and it is named in the file header and in [NOTICE](NOTICE). The rules are in [CONTRIBUTING.md](CONTRIBUTING.md).

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

## Privacy and terms

deskhand runs on your machine and collects no data. Read the [privacy policy](docs/privacy.md) ([public page](https://all3n2601.github.io/deskhand-mcp/privacy.html)), the [terms of service](docs/terms.md) ([public page](https://all3n2601.github.io/deskhand-mcp/terms.html)) and, for the browser extension, the [extension privacy policy](docs/extension-privacy.md).
