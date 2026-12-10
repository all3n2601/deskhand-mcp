# What was verified

Everything the README states about behavior was built, run or read in the source. This page records what ran, when, and what did not. Where something was not checked, the README says so instead of repeating an older claim.

The Zen timings in the README are from 28 November 2026, commit `8206eef`; the Chrome timings are from 3 December 2026, commit `2ce9eb2` (`scripts/bench.mjs`). The checks in this table were run again on 1 December 2026 on this Mac (macOS 27, Apple M4 Pro), except the rows that name 30 November.

| Check | Result |
| ----- | ------ |
| `swift build -c release` | passes |
| `cargo build --release` | passes (dead-code warnings: Windows and Linux code compiled on a Mac) |
| `swift test` | 120 tests pass on 10 Dec 2026 |
| `cargo test --locked` | 224 pass on 10 Dec 2026 |
| `cargo fmt --check` | clean on 30 Nov 2026 |
| `cargo clippy -D warnings` | fails on this Mac with dead-code errors in platform-gated code. CI runs clippy on Ubuntu and Windows only |
| Tool parity, T3 wrapper, Zen page-script freshness, extension builder, `snapshot-cleanup`, `draft-preservation`, `bridge-peers` | pass |
| `run_steps`, `broker`, `lifecycle-process`, `zen-bridge` (against the built binary) | pass |
| Chrome extension tests (fake Chrome) | 106 pass |
| Zen extension tests (fake Firefox) | pass |
| `deskhand doctor` | Chrome and Zen extensions connected, version 0.11.0 |
| `tools/list` | 56 tools (Swift), 52 (Rust) on 10 Dec 2026 |
| Strict mode, policy block, invalid policy, pointer and focus unchanged | behaved as described above |
| `scripts/deep-tools.e2e.mjs` (live, TextEdit and Zen) | **85 pass** on 30 Nov 2026. Zen's empty accessibility tree is reported as unsupported and the test stops there |
| `scripts/e2e-browser.mjs` (throwaway Chrome for Testing) | **20 pass** on 10 Dec 2026 (Swift server, Chrome for Testing 159). The extension connects when the native-host manifest is in Chrome's real support directory, the server path is absolute, and the binary is outside a protected folder such as Desktop (Chrome cannot launch it from there, and the run fails with "the extension never connected") |
| `scripts/zen-e2e.mjs` (headless Zen, throwaway profile, add-on loaded over WebDriver BiDi) | **12 pass** on 10 Dec 2026 (Zen 1.25b): reads on a loading page, navigate with `return_state`, combobox fill, `select_option`, hover, background screenshot, a `target=_blank` click, unloaded tabs, first call after a server restart, `close_all_tabs`, `changes_only` on a snapshot and on a click with `return_state`, and a stale `expect_label` refused. Against the 0.11.0 add-on it fails on the first timing check (a read took 1004 ms) |
| `read_text`, `get_app_state` `query` and password-field refusal (live, a throwaway AppKit window with a text field, an `NSSecureTextField` and a 374-character text view, background-only mode) | pass on 10 Dec 2026: a query found text past character 120 and across a line break, shown as an excerpt; `read_text` paged the text view and stopped at the right offsets, and refused the password field; ids stayed valid after it. The `NSSecureTextField` reported `AXTextField` with subrole `AXSecureTextField`: before the fix `type_text`, `set_value` and `edit_text` all wrote into it, after it all three were refused |
| `type_text` line breaks and tabs (live, a throwaway AppKit text view that logs every key event, background-only mode) | pass on 10 Dec 2026: the 307-character three-line text (twice), a newline and a tab ending a 16-character chunk, a newline at character 15, `\r\n` at a boundary, three newlines at a boundary and 12 flag and family emoji all arrived intact, with no Return or Tab key press; a chunk ending in a newline inserted a literal newline. A leading newline was its own event, which AppKit ran as `insertNewline:` |
| `type_text` into a focused password field (live, the same `NSSecureTextField` window with the password field focused, background-only mode) | pass on 10 Dec 2026: `type_text` without `element_id` was refused and the field kept its value; `read_text` refused it; typing into the plain field by id and then without an id (focus now on the plain field) went through |
| Windows and Linux on real desktops | **not run** |
| Install steps for Chrome and Zen from scratch | **not run** |

See also [troubleshooting.md](troubleshooting.md) and the [changelog](../CHANGELOG.md).
