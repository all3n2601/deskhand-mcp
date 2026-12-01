# Catch-up and reliability: design

Status: proposed, waiting for approval. Size: a program of small pull requests, not one branch that rewrites the servers.

Date: 29 November 2026. Source of the gap list: the analysis of this checkout against `upstream` (`munimtechnologies/munim-computer-use` at `70a184e`, release 0.16.1) and against Deskhand's own README, `docs/deep-tools.md`, and `docs/codex-computer-use-parity.md`.

## Intent

Deskhand's macOS contract is the part worth keeping: act in the background, refuse when the only route would take the user's pointer or focus, and say so with a code. Two things around that contract are behind.

The parent project kept shipping browser fixes and tools after this repo was snapshotted and its history rewritten. The two histories do not share a merge base (163 commits on upstream, 11 on `origin/main`). A merge would pull back the monolithic `main.swift` this repo already split.

Separately, a tool result here can still disagree with the screen, in both directions. An edit that landed can be reported as a failure, and a sentence scanner decides `error_code`. Agents then retry work that already happened, or trust work that did not.

This design ports the missing behavior onto Deskhand's layout, then makes the result contract something a host can branch on. It does not rebrand upstream's README, and it does not pretend the 0.16.1 tag is this package.

## What already exists and stays

Do not rebuild or rename these. They are Deskhand's, including where upstream's tool list differs:

- Background actions, `COMPUTER_USE_BACKGROUND_ONLY`, and `foreground_required`.
- `policy.json` fail-closed behavior.
- Zen as a browser, `deskhand doctor`, and the per-user broker in `macos/Sources/Broker.swift`.
- Deep desktop tools: `edit_text`, `observe_app`, `wait_for_state`, `manage_window`, `menu_action`, `get_media_state`, `media_control`, `open_resource`, `list_windows`.
- Form tools: `browser_form_snapshot`, `browser_fill`, `browser_frames`, `browser_upload_file`, `browser_preserve_tab`, native `file_picker_state` / `file_picker_choose`.
- The skill at `skills/deskhand/SKILL.md` and the honesty rule in the README: a claim is something that was built, run, or read in source.

`open_app` stays the only launch tool. Upstream's `launch_app` is the same job. **Chosen:** extend `open_app`'s result, do not add a second name.

`browser_release_tab` stays "hand back a tab adopted with `browser_use_tab`". `browser_preserve_tab` stays the way an agent-opened tab is given to the user. Upstream later taught `browser_release_tab` to do that handoff. **Chosen:** keep both tools and their current meanings. Add closure provenance beside them. Rewriting `release_tab` would contradict the skill.

## Goals

- An agent that hits an inline editor, a native `<select>`, a hover menu, a JavaScript dialog, a page that uploads on `change`, or a background tab gets the same observable outcome upstream shipped, on Deskhand's extension and both servers.
- A failure carries `error_code` because the code that failed chose it. The sentence stays for humans.
- `edit_text` on Windows and Linux either reads the value back or returns `verification_failed`. A success line does not say the write was unchecked.
- A background Zen window whose accessibility tree has no elements is not reported as a normal page read.
- The macOS broker can stay up across a quiet gap, and agent tabs are not closed only because the last client disconnected.
- A deterministic fixture suite fails when a tool lies. A short manual checklist covers focus and the wrong target. No model is called from CI.
- One version number, asset names the npm launcher already fetches, and a publish path for `deskhand-mcp`. The first published version is **0.11.0**, not 0.16.1. That number belongs to the other package.

## Non-goals

- Merging `upstream/main`, copying `macos/Sources/main.swift`, or replaying 163 commits.
- Copying upstream's marketing README, benchmark charts, or capability-matrix claims.
- A second in-server agent, an arbitrary code interpreter, or history search.
- Cross-origin, opaque, sandboxed, and closed-shadow frames. `docs/frame-support-contract.md` still governs that.
- File upload inside a frame. Native file-picker recovery on Windows and Linux.
- Replacing `browser_preserve_tab` with upstream's `release_tab` behavior.
- The GitHub Pages site. That work is `feat/pages-site` and its own spec.
- SIMD screenshot encoding and the other pure speed changes, unless a ported test cannot pass without them.

## Anti-goals

- A green test that stubs the bug away. Browser ports land with the upstream regression, or a faithful reduction of it, running in `scripts/snapshot-dom.test.mjs` or `scripts/e2e-browser.mjs` against Chrome for Testing.
- Advertising a tool on Zen when only the Chrome debugging bridge can do it. Zen gets `unsupported` and a reason.
- Deriving a new `error_code` by adding another substring to `errorCode` in `macos/Sources/DeepLogic.swift` and `error_code` in `windows-linux/src/deep.rs`.
- Publishing, tagging, or signing from a pull request. Version files change in the release PR. The owner publishes.

## Approaches considered

1. **Port behavior, test first (chosen).** For each upstream fix, bring the regression over, run it on Deskhand, and change Deskhand's files only when it fails. Schema edits go through `scripts/tool-defs.mjs`.
2. Merge or rebase onto `upstream/main`. Rejected: unrelated histories, and it would undo the Swift split, Zen, the form snapshot, and the rewritten README.
3. Vendor upstream's `background.js` whole. Rejected: Deskhand's extension already has form snapshots, frames, and preserve-tab. A wholesale replace drops those.

## Program

Each phase is one pull request off `main`, unless the phase says to split. Branch prefix `feat/catchup-`. Do not stack them on `feat/pages-site`.

A row is added to `docs/superpowers/ports/2026-11-29-upstream.md` when a phase finishes: upstream SHA, Deskhand result (`already passed`, `ported`, `skipped`), and the test command.

### Phase 1 — The tool told the truth about work already done

Port only if Deskhand's current tests do not already cover the case.

| Upstream | SHA | Deskhand today | Outcome to land |
| --- | --- | --- | --- |
| Inline editor fill | `f47fcb3` | `chrome-extension/background.js` still throws `element N is not a text field` after the text is in | Read back the element that was typed into. If the page replaced it after the text arrived, succeed and say to take a fresh snapshot. Never write the direct-set fallback into an element that is no longer editable. |
| Upload consumed on `change` | `76674cc` | No "page took the files" result | On `input`/`change` (capture phase, before the page's handler), remember the files the input held. If the page then empties or replaces the input, name those files, say the upload has most likely started, and tell the agent to look at the page before attaching again. |
| Click reported `moved` before hover landed | `16551ea` | A hover-then-press path exists | If the upstream fixture fails here, wait until the hover is observed before treating the click as moved. |
| Background-tab capture and logo-only modal choices | `86428bd` | `captureScreenshot` exists; "logo-only" does not | A background tab screenshot is of that tab, not the user's screen. A modal whose choices are images still lists those choices. |
| Fresh bridge owner | `430d63c` | "fresh bridge" wording is absent | For 75 seconds after a server takes the bridge with no extension connection, a call waits up to 10 seconds. If it is still down, the reply says to retry in 30 seconds. It does not tell the user to kill the owner or reload the extension. |

Chrome extension and the Swift and Rust result text stay in lockstep for upload and fill messages. Zen page scripts are regenerated only if the shared page reader changed. Dialog, select, hover, and tab-screenshot work are Phase 2; they are not folded into this PR.

### Phase 2 — Browser tools this tree never had

Add these through `scripts/tool-defs.mjs`, then implement. Descriptions below are the contract. Wording may be tightened to Deskhand's voice. Behavior may not be weakened.

Chrome debugging bridge only. Zen returns `unsupported` with the reason, the same rule the combobox design uses for real input. A call does not select the tab or raise the window.

**`browser_handle_dialog`.** While a JavaScript `alert`, `confirm`, `prompt`, or leave-page dialog is open, the page is paused. `browser_snapshot` returns the dialog's type, message, and `dialog_id` instead of the page. Other browser commands on that tab say a dialog is open. `accept` presses OK, `dismiss` presses Cancel. `prompt_text` is optional; without it, a prompt accepts its default. The `dialog_id` from the snapshot is required, so a dialog that replaced the one just read is refused. A dialog that opened before the agent attached is invisible; the user answers that one. Accepting a confirm can submit, delete, or leave a page. The tool description says to read the message and ask the user before an irreversible accept. The skill says the same.

**`browser_page_errors`.** Read-only. Uncaught exceptions and console errors Chrome still holds for the page, plus failed requests since the agent attached (network errors and HTTP status 400 and above), oldest first, latest 50. URLs have query, fragment, and credentials removed. Headers, cookies, and bodies are never read. The reply says when request watching began.

**`browser_select_option`.** Choose a native `<select>` option by value or visible label. Chrome draws that popup outside the page, so snapshot and click cannot reach it. The selection changes and the page gets `input` and `change` only when the choice changed. A label matches whole; case-insensitive only when nothing matched exactly. Several values are allowed only on a multi-select. A missing or disabled option changes nothing and the reply lists the options. Snapshots show the current choice. Custom dropdowns stay on `browser_click` until Phase 5.

**`browser_hover`.** Rest the pointer on a snapshot index, or a point, so a hover menu or tooltip opens. Nothing is pressed. Trusted mouse movement, including CSS `:hover`. The element is scrolled into view and checked the way `browser_click` checks it. If something covers it, the call fails and names what is in front. `return_state` and `wait_for_selector` work as they do for click.

**`browser_screenshot`.** An image of that tab's visible page as Chrome renders it, frames included, while the tab stays in the background. Not a display capture and not `screenshot`. The text gives CSS pixel size and how to turn an image pixel into a `browser_click` coordinate.

**Closure provenance**, from `4422a10`, adapted to Deskhand's tools. When an agent tab closes, remember who did it (server pid and `session_id`) and why: `browser_close_tab`, `browser_close_all_tabs`, exit cleanup, or the user, the page, or Chrome. A later call that names that tab says so. `browser_list_tabs` includes agent tabs closed in the last hour. `browser_preserve_tab` remains the handoff. Do not make `browser_release_tab` close or retarget agent-opened tabs.

**`open_app` result contract.** No new tool. On success or refusal the structured result includes one of `opened`, `already_running`, `foreground_required`, `policy_blocked`, `not_found`. When a window is waited for, include whether it appeared within the budget. Ambiguous names are listed, not guessed. macOS still launches without activating. Windows and Linux still obey the foreground rule.

**Protocol revision `2026-07-28`.** Both servers speak it beside the revisions already listed in `macos/Sources/ServerIdentity.swift` (`2024-11-05` through `2025-11-25`). A request with `io.modelcontextprotocol/protocolVersion` in `_meta` is the modern era: `server/discover` answers, results carry `resultType` and identity in `_meta`, `tools/list` and `server/discover` carry `ttlMs` and `cacheScope`. An unknown revision returns `UnsupportedProtocolVersionError` (`-32022`) and the supported list. Missing required `_meta` is invalid params. `initialize` and bare requests stay as they are. Port `scripts/mcp-protocol.test.mjs` and run it on macOS, Linux, and Windows in CI. This phase may be its own PR after the tools, so a protocol failure does not block the extension fixes.

### Phase 3 — Desktop results that currently mislead

**Zen through desktop tools.** On 28 November, `scripts/deep-tools.e2e.mjs` failed every check that read or edited a Zen page through the desktop tools. The window tree was the title only (`windows=1`, no elements). `browser_*` on that browser worked.

**Chosen:** if a background Zen (or other Gecko) window still exposes no content elements, `get_app_state`, `wait_for_state`, `edit_text`, `get_media_state`, and `media_control` return `unsupported` with `error: unsupported:` and the sentence "this window has no accessibility elements; read and edit the page with the browser tools". They do not return a successful outline of one title. Determining whether Zen can expose the tree when it is not frontmost is allowed. Taking focus to get a richer tree is not, and strict mode must still refuse that.

**`edit_text` on Windows and Linux.** Replace, append, and clear read the value back when the platform can. Match is the same success line macOS uses, with the route named. Mismatch is `verification_failed`. A control that exposes no value may say `not verified: the field does not expose its value`. The phrase `not verified on this platform` is removed from success. Upstream `4778cac` (Windows `type_text` waits and reads back) is the donor for the Windows path. Linux uses AT-SPI's value when it has one.

**Linux coordinate space.** Upstream `1ea65cc` fixed screenshot pixels and click pixels disagreeing at fractional scale. If a fixture on this tree still disagrees, port the mapping. If it already agrees, record `already passed` and stop.

**Chrome end-to-end connection.** `scripts/e2e-browser.mjs` must complete against the Chrome for Testing build CI installs. The README's failure was "the extension never connected". Phase 1's bridge wait is the first suspect. The script stays red until a run on this machine or in CI connects and finishes. Do not skip the job to make the branch green.

**TextEdit flake.** "and closing it takes it away again" passed once and failed once. Reproduce it, then fix the assertion or the close path. A retry loop inside the test is not a fix.

### Phase 4 — Errors the host can branch on

`DeskhandFailure` already exists. `structuredResult(_ text:)` and Rust `error_code(&str)` still classify by scanning the sentence. That scanner remains only as a fallback for a string that has not been migrated, and a test fails if a new call site uses it.

Each migrated failure is built as `DeskhandFailure` (Swift) or the Rust equivalent, with the code chosen at the `return`. The text stays `error: <code>: <message>`, so today's prefix rule still matches during the migration. Image results gain `structuredContent` with `ok`, `error_code` when `ok` is false, and a short `text`. The image stays in `content`.

Add the fields the parity note asked for, on actions that already know them, not as empty keys on every call:

- `target` — element id, tab id, or app, when the call had one
- `route` — `accessibility`, `keystrokes`, `cursor`, `cdp`, or `unsupported`
- `background` — whether the user's pointer and focus were required
- `changed` — `true`, `false`, or `unknown` after a mutation
- `failure_kind` — the same string as `error_code`
- `recovery_hint` — one sentence, present only on failure

`state_version` waits until Phase 6. Inventing a version counter in this phase would be a second source of truth.

Swift and Rust tables of `retryable` stay as they are in `DeskhandErrorCode`. New codes need a row in both and in `docs/deep-tools.md`.

### Phase 5 — ARIA combobox fill

Implement the design already written on local commit `8206eef` (`docs/superpowers/specs/2026-11-23-aria-combobox-fill-design.md`). Copy that file onto this branch as part of the PR so the README link resolves. Do not reopen its choices:

- No new tool and no schema change.
- Select-only and editable comboboxes.
- Exact option text, case-insensitive, whitespace-normalized. Zero or several matches: Escape, `stopped`, the option texts, no guess.
- Trusted click and `Input.insertText` only. No Enter, no submit.
- Zen stays `unsupported` ("needs real browser input") until it has trusted input.
- Real Chrome fixtures in `scripts/snapshot-dom.test.mjs --suite forms`: portal listbox, delayed filter, missing option, ambiguous option, disabled option, readback mismatch.

### Phase 6 — Sessions that survive a quiet gap

Today `Broker.disconnect` schedules `exitIfIdle` five seconds after the last client leaves, terminates the worker, and cleanup closes that client's browser sessions (`macos/Sources/Broker.swift`).

**Chosen:** the broker process stays up until the user logs out, the binary is replaced, or an explicit shutdown runs. Idle no longer exits. The worker may stay up with it. A new client attaches to the same broker.

Tabs the agent opened stay open across that quiet gap, still owned, until the session's idle lease expires or the agent closes them. **Chosen default lease: 15 minutes** with no client and no in-flight call, then the existing cleanup runs (close agent-created tabs, release adopted tabs, hide the pointer and border, restore parked windows). `browser_preserve_tab` still hands a tab to the user immediately, and those tabs are not closed by the lease.

The lease is a broker setting, `COMPUTER_USE_SESSION_LEASE_SECS`, clamped to 60…86400, default 900. `0` means the old behavior: exit soon after the last client, for tests that need a short process.

`scripts/broker.test.mjs` gains: two clients in sequence with a gap longer than 5 seconds share one broker pid; an agent tab is still listed after the gap; after the lease it is gone; a preserved tab is still there after the lease. Cancellation, id isolation, and crash replacement tests keep their current expectations. Use the `0` lease in the tests that require exit.

Windows and Linux have no this-broker. This phase does not add one.

`state_version` is a monotonic integer per app or tab, bumped when a successful mutation returns or when `get_app_state` / `browser_snapshot` sees a different outline hash. It is returned on those reads and on migrated action results. A stale id remains `stale_element`. The version is a hint, not a lock.

### Phase 7 — Evals, then the workflow layer

**Deterministic suite**, `scripts/driver-eval.mjs`, run in CI where the platform allows:

- macOS: `edit_text` readback in a fixture or the existing TextEdit check; `policy_blocked`; `foreground_required` under `COMPUTER_USE_BACKGROUND_ONLY=1`; pointer position unchanged across a background element click, which the README already treats as the contract.
- Chrome, any OS CI already runs: fill readback, upload-consumed, `browser_select_option`, dialog accept/dismiss, `browser_page_errors` on a page that throws.

The command prints one line per case and exits non-zero on failure. It does not start a model.

**Manual checklist**, `docs/evals/host-checklist.md`, not CI: ten tasks (native edit, menu, form fill, combobox, file upload, dialog, background tab, strict-mode refusal, policy block, Zen via `browser_*`). The human records whether the task finished, whether focus or the pointer moved, and whether a retry was wasted. This is the host-model eval the parity note asked for. It is filled before Phase 8 starts, once, on a Mac.

**Phase 8 is blocked on that checklist existing, even if some rows failed.** The failures decide what Phase 8 builds. Until then, do not add:

- A bounded plan executor (`if visible`, `wait until`, `retry N`) on top of `run_steps`.
- Progress events.
- History search over `computer-history` segments.
- An Appshot resource.

Those four stay as named follow-ons in the plan. They are not designed in detail here, because the checklist is what would change the design.

### Phase 9 — One install path

After Phases 1–3 are on `main`. Later phases can ship in 0.11.x or 0.12.0; they do not block the first publish of what is already true.

Set `0.11.0` in all of:

- `macos/Sources/ServerIdentity.swift` (`serverVersion`)
- `windows-linux/Cargo.toml`
- `npm/package.json`
- `server.json` (the workflow rewrites this at publish time; the committed file matches anyway)

`npm/bin/deskhand.js` already downloads `deskhand-macos-universal.zip`, `deskhand-windows-x64.zip`, and `deskhand-linux-<arch>.tar.gz`. Release assets use those names. Upstream's `munim-computer-use-*` names are not used.

The README's "nothing is published" sentences change in the same commit as the first successful `npm view deskhand-mcp version`, not before. The owner runs the existing `publish-mcp.yml` and `release-assets.yml` flows. The agent does not tag, sign, or publish.

A Mozilla-signed Zen add-on is owner work. The PR can pack `firefox-extension/` the way the Chrome zip is packed. It does not claim the add-on survives a Zen restart until a signed build is attached to the release.

`gh` in this clone defaults to `munimtechnologies/munim-computer-use`. Release and issue commands for this work pass `all3n2601/deskhand-mcp` explicitly.

## Constraints

- Test first. Watch the new regression fail on Deskhand, then make it pass.
- Tool schemas change only through `scripts/tool-defs.mjs`. `node scripts/check-tool-parity.mjs` and `node scripts/tool-defs.mjs --check` pass.
- Instructions text in `macos/Sources/ServerIdentity.swift` and `windows-linux/src/tools.rs` `SERVER_INSTRUCTIONS` stay identical.
- After a Chrome page-reader change, `node scripts/build-zen-page-scripts.mjs` and its test.
- Background-only mode still refuses focus, the real pointer, and popups.
- Secrets stay out of tool output, logs, and fixtures. Dialog and page-error fixtures use fake messages.
- No new dependency for the protocol or the eval script.
- Clippy `-D warnings` is the CI bar on Linux and Windows. Do not weaken it to go green on a Mac.

## Docs each phase updates

The README known-problems and roadmap lines that the phase makes false. `skills/deskhand/SKILL.md` when the agent would choose a different tool. `docs/deep-tools.md` when a code or an `edit_text` route changes. `docs/browser-tools.md` for dialog, hover, select, screenshot, and page errors.

## Left to the builder

- How much of upstream's `background.js` diff applies cleanly versus a rewrite against Deskhand's current functions. The test is the spec.
- Exact `recovery_hint` sentences, within "one sentence, only on failure".
- The outline hash used for `state_version`.
- Whether the TextEdit flake is a race in the test harness or a real close failure, after one reproduction.

## Open points for the owner

- Approve the 15-minute session lease, or name another default.
- Approve 0.11.0 as the first `deskhand-mcp` version.
- Signing the macOS binary, uploading Windows and macOS zips, and `workflow_dispatch` of the publish workflows stay with you.
- Mozilla signing for Zen stays with you.
- Phase 8 does not start from this document alone. It starts from a filled `docs/evals/host-checklist.md`.
