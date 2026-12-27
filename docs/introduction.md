<p align="center"><img src="assets/hero.svg" alt="deskhand: computer use for AI agents. Verified writes, rules you set, a record you can check." width="100%"></p>

# Welcome to deskhand

**A computer-use engine for AI agents.** It lets an agent read and operate desktop apps, and web pages in Chrome and Firefox, the way a person would, with the rules set by **you** and a record of everything it did.

It reads apps through the accessibility tree, not screenshots, so the agent presses *the Save button* instead of guessing at pixels. Writes are read back and checked. Policy, approvals, a stop key and an audit log sit between the agent and your machine, and the model cannot turn any of them off. It is one Rust binary, `deskhand`, that speaks the [Model Context Protocol](https://modelcontextprotocol.io) over stdio, so Claude Code, Codex, Cursor and any other MCP client can use it.

> **Status: early, version 0.0.1, not released.** There is no signed download and no npm package yet: today you [build it from source](quickstart.md). macOS is the platform with real-app evidence; Linux and Windows are built and tested in CI with fewer live checks. [Manual tests](manual-tests.md) says exactly what has and has not been run on a real machine.

## At a glance

| Topic | Detail |
| --- | --- |
| **Tools** | 60, one list, about 51 KB ([reference](tools.md)) |
| **Start to `initialize`** | about 5 ms; a 7 MB binary |
| **Platforms** | macOS (Accessibility), Linux (AT-SPI), Windows (UI Automation) |
| **Browsers** | Chrome through a small extension; Firefox and Zen written, with a Mozilla signing step in the release pipeline that has not run yet |
| **Clients** | any MCP client over stdio; Python and TypeScript SDKs for the daemon |
| **Licence** | Apache-2.0 |

## Why use it

- **Verified, not hopeful.** A write sets the value through accessibility and reads it back. If the app ignored it, the answer says so. If the UI moved between your read and your action, the engine re-finds the element you meant or refuses.
- **You hold the controls.** Allow and deny lists, per-action approvals, a risky-label gate (Send, Delete, Buy...), budgets, a taint guard against prompt injection from the app's own text, and Escape twice halts every action. See [Trust, policy and approvals](trust.md).
- **A record you can check.** Every call goes into an append-only, hash-chained audit log, and any run can be recorded, replayed and viewed as one HTML file. See the [audit log](audit-log.md) and [replay](replay.md).
- **Stays out of your way.** Actions by element id work on an app in the background, and the engine reports any focus an action steals. See [Focus protection](focus.md).

<p align="center"><img src="assets/loop.svg" alt="A request goes from the agent through policy and approval to the engine and the app; the value is then read back and the agent is told whether it was verified." width="100%"></p>

## Start here

| I want to... | Read |
| --- | --- |
| Build it and connect an MCP client | [Quick start](quickstart.md) |
| See every tool and its arguments | [Tool reference](tools.md) |
| Know what stops an agent and what does not | [Trust, policy and approvals](trust.md) · [Policy file](policy.md) |
| Let an agent use my browser | [Extension permissions](extension-permissions.md) · [Extension privacy](extension-privacy.md) |
| Run it in a box | [Sandbox image](sandbox.md) |
| Script repeatable work | [Recipes](recipes.md) · [Plugins](plugins.md) · [Replay](replay.md) |
| Compare it with Munim Computer Use | [Comparison](vs-munim.md) · [Parity](parity.md) · [Benchmark](benchmark.md) |
| Move from the old `deskhand-mcp` server | [Migrating](migrating-from-deskhand-mcp.md) |
| See where it is going | [Roadmap](roadmap.md) · [Versioning](versioning.md) · [Releasing](releasing.md) |

## What changed lately

The newest entries, as of 26 December 2026. The full list is the [CHANGELOG](../CHANGELOG.md).

- **Repository.** This repository now holds the engine; the earlier Swift and Rust `deskhand-mcp` server (releases 0.11.0 to 0.12.2) is in the history, and the first release of the engine will be numbered above 0.12.2. See [Migrating](migrating-from-deskhand-mcp.md).
- **Release pipeline.** `prepare-release` bumps every version file and opens the release pull request; a tag builds, signs and notarizes the macOS binary and has Mozilla sign the Firefox add-on. See [Releasing](releasing.md).
- **Extension.** A restarted extension lets go of orphaned debugger tabs, the options page has a Clean up button, and a cleaned-up tab refuses writes and credential requests (audit findings B11 and B14).
- **macOS.** The activity indicator helper never takes the front; background secure fields can be filled with `type_secret`; the signed and notarized rehearsal passed.
- **Real toolkits in CI.** GTK 3 and 4, Qt 6, Electron, WPF and WinUI fixtures run on every change, and the Homebrew formula and winget manifest are installed from, not only validated.
- **This site.** It is published from `main` on every change to the docs.

## Help and contributing

Bugs and ideas go in [issues](https://github.com/all3n2601/deskhand-mcp/issues). A security problem goes through a [private report](https://github.com/all3n2601/deskhand-mcp/security/policy), never a public issue. To contribute, read [CONTRIBUTING.md](../CONTRIBUTING.md) and the [Code of Conduct](../CODE_OF_CONDUCT.md).
