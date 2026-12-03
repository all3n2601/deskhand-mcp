# Changelog

All notable changes to Deskhand. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/). Each release's binaries and checksums are on the [releases page](https://github.com/all3n2601/deskhand-mcp/releases).

Versions before 0.11.0 were released by the upstream project, [Munim Computer Use](https://github.com/munimtechnologies/munim-computer-use), which Deskhand is a modified version of. This file starts at the first Deskhand release.

## [0.11.0] - 2026-12-02

First release of Deskhand as its own project: published to npm as [`deskhand-mcp`](https://www.npmjs.com/package/deskhand-mcp) and to the MCP Registry as `io.github.all3n2601/deskhand-mcp`, with binaries for macOS (universal), Windows (x64) and Linux (x64, arm64).

### Added

- **Release binaries and the npm launcher.** `npx -y deskhand-mcp` downloads the binary for your platform from the release and runs it. The macOS build is ad-hoc signed, not notarized.
- **A Mozilla-signed Firefox add-on (built and tested on Zen).** It is signed as an unlisted add-on, so it survives browser restarts. A test fails CI if the signed file no longer matches `firefox-extension/`.
- **A native-host log.** The Chrome native host writes why it started and why it exited to `native-host.log` in the support directory, so a disconnect can be explained.
- **`browser_fill` for date, time, month, week and datetime-local inputs**, and for ARIA comboboxes. Checkboxes and radios are activated by click.
- **`scripts/bench.mjs`**, a repeatable benchmark of the browser tools, concurrency and native-host recovery against a throwaway Chrome.
- **Docs:** a code of conduct, this changelog, a docs index, a troubleshooting guide and a release guide.

### Changed

- The project is named Deskhand (`deskhand-mcp` on npm); the README was rewritten from verified behavior.
- `manage_window`, `menu_action`, `file_picker_state` and `file_picker_choose` are no longer advertised on Windows and Linux, where they only ever returned `unsupported` (46 tools there, 55 on macOS).
- The macOS server's `main.swift` is split into one file per concern.
- CI runs rustfmt and clippy, pins the Rust toolchain, and checks the native host installer, the multi-host bridge and the signed add-on.

### Fixed

- **"Chrome's native host is not connected" while a host was still alive.** Chrome's extension opens one native host per registered name, and the bridge remembered only the newest connection, so dropping it reported no host even if the older one was connected. The bridge now tracks every live host and fails only the calls that were waiting on the one that dropped.
- **A native host that hung before running.** A host Chrome launched from a binary under `~/Desktop`, `~/Documents` or `~/Downloads` could block in macOS's protected-folder check before `main`. `install-native-host` now copies the binary to `~/Library/Application Support/deskhand/deskhand` and the wrappers run the copy.

[0.11.0]: https://github.com/all3n2601/deskhand-mcp/releases/tag/v0.11.0
