# Changelog

All notable changes to Deskhand. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/). Each release's binaries and checksums are on the [releases page](https://github.com/all3n2601/deskhand-mcp/releases).

Versions before 0.11.0 were released by the upstream project, [Munim Computer Use](https://github.com/munimtechnologies/munim-computer-use), which Deskhand is a modified version of. This file starts at the first Deskhand release.

## [Unreleased]

## [0.12.2] - 2026-12-13

### Changed

- The npm package's README now has a quick start for Claude Code, Codex and Cursor, the macOS permission commands, how the launcher downloads and caches the binary, and links to the docs. It was three lines.

## [0.12.1] - 2026-12-13

### Fixed

- **The "Deskhand is using" glow covered windows in front of its target (macOS).** The glow was always frontmost. The highlight now carries the target window's id and the overlay orders the glow relative to that window, so windows in front of a background target stay in front of its glow. With no window id the glow stays frontmost, and a target that is off screen hides it.

## [0.12.0] - 2026-12-12

### Changed

- The MCP server now reports its name as `deskhand` (it was `mt-desktop`, from the upstream project), so clients such as T3 Code label its tools "deskhand".

### Fixed

- **`get_app_state`'s `query` could not find text past the first 120 characters.** The filter matched the printed outline lines, which are cut at 120 characters, so most of a TextEdit document, or a long field's value, could never be found by `get_app_state`, `wait_for_state` or `state_query`. The query now searches each element's full text, and long text is printed as an excerpt around the match. Matching ignores case, reads a line break as a space, and keeps its place when case folding changes a string's length. On Linux, a query also reads the text of entries and text views (for at most 500 elements per read, skipping one whose name already matches).
- **macOS typed into `NSSecureTextField` password fields.** `type_text`, `set_value` and `edit_text` refused only elements whose role is `AXSecureTextField`, but AppKit's own password field reports `AXTextField` with the subrole `AXSecureTextField`, so all three wrote into it. They now check the subrole too, and the outline never prints such a field's value. `type_text` also checks the field that actually has keyboard focus in the target app, with or without `element_id`, so keys never land in a focused password field. On macOS and Linux, an element whose role cannot be read is refused by `read_text` (and, on macOS, by the input tools) instead of being assumed safe, and a field the latest snapshot listed as a password field is refused even if it reads otherwise now; on Linux, so is anything listed inside one, whose text a `get_app_state` query no longer reads either.
- **Password values could reach disk or a result (macOS).** The computer-history sampler wrote the focused field's value to its log with no check; it now skips password fields and fields whose role it cannot read. `edit_text` with `COMPUTER_USE_ALLOW_SECURE_FIELD_INPUT=1` no longer echoes a password field's value.
- **Zen pages read and filled slowly.** Firefox runs extension scripts at `document_idle` by default, which holds each one about a second on any page still loading an image, ad or long poll. A form fill makes dozens of these calls. The Zen add-on now runs them at `document_end`; a form snapshot on such a page went from about 1000 ms to under 10 ms.
- **"Zen does not let extensions read this page" right after a navigation.** `browser_navigate` and `browser_open_tab` returned before the new document existed, and a read in that gap got no answer from Firefox, which was reported as a protected page. They now return once the document is there (bounded at 10 s), and a reader waits up to 5 s for a loading tab. Firefox's own `NS_BINDING_ABORTED` before a commit is not reported as a failed load.
- **A link the agent clicked in Zen took over the user's screen.** A `target=_blank` tab opened in front and was not the agent's, so it could not be read or closed. It is now the agent's tab, and the user's selected tab is put back.
- **Calls failed during the seconds after the MCP server restarted.** While Zen is running, the server now waits up to 5 s for the add-on to reconnect after it starts or after a drop; the add-on retries at least every 4 s.
- **`type_text` lost text after a line break or tab (macOS).** Text was sent as 16-character key events, and AppKit turns an event that starts with a control character into a command (`insertNewline:`, `insertTab:`) and drops the rest of its characters, so "\nnpm: the deskha" arrived as a bare newline. Line breaks and tabs stay literal text (never pressed as Return or Tab, which would send a chat message, submit a form or move focus into the next field), but no event starts with a control character any more: one that would start an event ends the previous one instead. Only control characters at the very start of the text go as events of their own, and a leading newline may act like Return in some apps. Events are also budgeted to 20 UTF-16 units, the documented limit, so long emoji sequences are no longer cut. `edit_text` and remote-control typing share the fix. When the target field's value can be read back, `type_text` warns if it did not change or lacks the typed text up to the first line break, and says to read the field before typing again rather than retyping.
- **One stuck screen capture stalled the whole server (macOS).** A ScreenCaptureKit request that timed out could not be cancelled and stayed pending, so every later capture waited its full 15 s, and every call queued behind it (such as `browser_screenshot`) waited too. While an abandoned request is outstanding, window and OCR captures skip ScreenCaptureKit and, like a capture that times out, fall back to `screencapture` for the same window (killed after 5 s); display and region captures (`screenshot` of a display, `zoom`) fail at once with an error that says the previous capture is still waiting and for how long. Once the gate has been shut for 60 s, one request at a time is let through to check whether ScreenCaptureKit recovered. The thumbnails `return_state` uses to watch a window settle never fall back and are skipped while a capture is stuck. A timeout now says whether the window list or the image capture hung. The live-test client (`scripts/mcp-client.mjs`) now sends `notifications/cancelled` when a request times out, so the server drops the abandoned call.

### Added

- **Release workflows.** `prepare-release.yml` opens the version PR and signs the Zen add-on; `release.yml` builds every binary on GitHub's runners, publishes the release, then npm and the MCP Registry. The Zen add-on updates itself from 0.12.0.
- **`read_text`**, a read-only tool that reads the full text of a text field, text area or document by element id, a page at a time (`offset`, `max_chars`), so an agent can verify what it typed. It leaves element ids valid and always refuses password fields. On macOS, offsets count UTF-16 units, like `select_text`'s, whose default length now counts the same unit.
- **Stable snapshot numbers, change lists and `expect_label`.** An element keeps its `browser_snapshot` number until it is reported gone. `changes_only` on `browser_snapshot`, and on actions that take `return_state`, returns only what was added, changed or removed since the caller's last snapshot of the page, falling back to a full snapshot when most of it changed. `browser_click`, `browser_hover` and `browser_select_option` take `expect_label` and refuse, doing nothing, when the element's label has changed. Chrome and Zen.
- **Zen:** comboboxes in `browser_fill`; `browser_screenshot` of any tab, background ones included; `browser_hover`; `browser_select_option`; `browser_close_all_tabs`; `return_state` and `wait_for_selector` on actions; loading unloaded tabs the agent owns or was handed. Without an update the add-on says it is older than the server.
- **Zen:** the add-on reconnects with backoff (0.5 s, doubling to 4 s) and stops quick retries when the native host is not installed. Zen agent tabs are scoped per MCP process and `session_id`, as in Chrome, so one task's `browser_close_all_tabs` leaves another's tabs open. `scripts/zen-e2e.mjs` checks all of this in a headless Zen.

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

[Unreleased]: https://github.com/all3n2601/deskhand-mcp/compare/v0.12.2...HEAD
[0.12.2]: https://github.com/all3n2601/deskhand-mcp/releases/tag/v0.12.2
[0.12.1]: https://github.com/all3n2601/deskhand-mcp/releases/tag/v0.12.1
[0.12.0]: https://github.com/all3n2601/deskhand-mcp/releases/tag/v0.12.0
[0.11.0]: https://github.com/all3n2601/deskhand-mcp/releases/tag/v0.11.0
