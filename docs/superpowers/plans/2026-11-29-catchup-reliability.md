# Catch-up and reliability implementation plan

> **For agentic workers:** Use this plan task by task. The design, including choices you must not reopen, is `docs/superpowers/specs/2026-11-29-catchup-reliability-design.md`. Read that spec before Task 1.

**Goal:** Port the browser behavior Deskhand lost when it diverged from `munimtechnologies/munim-computer-use` at `70a184e`, then make results, Zen, sessions, and the install path match the spec.

**Architecture:** One phase, one pull request, branched from `main`. Tests from upstream are the spec. Schemas change only through `scripts/tool-defs.mjs`. Zen does not grow a fake Chrome-only tool. Nothing here merges `upstream/main` or edits `feat/pages-site`.

**Tech stack:** Swift macOS server, Rust Windows/Linux server, `chrome-extension/background.js`, generated `firefox-extension/page-scripts.js`, Node tests.

## Global constraints

- Branch prefix `feat/catchup-`. Base is `main`, not `feat/pages-site`.
- Do not copy `upstream`'s `macos/Sources/main.swift` into this tree.
- Do not add `launch_app`. Extend `open_app`.
- Do not change `browser_release_tab` into a handoff for agent-opened tabs. That remains `browser_preserve_tab`.
- Chrome-only tools return `unsupported` on Zen, with a reason.
- A new browser regression must fail on the current tree before the fix, unless Task 0 recorded `already passed`.
- `node scripts/check-tool-parity.mjs` and `node scripts/tool-defs.mjs --check` pass whenever a tool definition changes.
- After a shared page-reader change: `node scripts/build-zen-page-scripts.mjs` and `node scripts/build-zen-page-scripts.test.mjs`.
- Do not tag, sign, publish, or push to `main`.

## Port log

Create this in Task 0 and append one row per finished phase.

`docs/superpowers/ports/2026-11-29-upstream.md`

Columns: `phase`, `upstream SHA`, `subject`, `result` (`already passed` | `ported` | `skipped`), `test`.

---

### Task 0: Port log and a failing-test rule

**Files:**
- Create: `docs/superpowers/ports/2026-11-29-upstream.md`

- [x] Write the log with a one-line rule: a row is `ported` only if the donor test failed on Deskhand before the change and passed after.
- [x] List every SHA from the spec's Phase 1 and Phase 2 tables, result blank.
- [ ] Commit: `docs: port log for the upstream catch-up`

### Task 1: Inline-editor fill readback

**Files:**
- Modify: `chrome-extension/background.js`
- Modify: `chrome-extension/background.test.mjs`
- Modify: `scripts/snapshot-dom.test.mjs`
- Donor: `git show f47fcb3`

- [x] Copy the donor's real-Chrome fixture into `scripts/snapshot-dom.test.mjs` (`--suite fill`): a title control that stops being editable once it receives input. On this tree the old failure is `unsupported custom control` and `field node changed during fill`, not `element N is not a text field`.
- [x] Port the readback onto the form engine. Success means the text is in the element that was typed into. If the page replaced that element after the text arrived, succeed with a note to take a fresh `browser_form_snapshot`. An element that was never editable still fails before mutation.
- [x] Cover the locked editor, the replaced editor, and a contenteditable that stays editable.
- [x] Run `--suite fill` and `--suite forms` against Chrome. Both passed.
- [ ] Commit: `fix(browser): report a fill that landed in an inline editor`

### Task 2: Upload the page already took

**Files:**
- Modify: `chrome-extension/background.js`
- Modify: `macos/Sources/BrowserActions.swift` (or the file that formats upload results; follow the current `attachment_unverified` wording)
- Modify: `windows-linux/src/browser.rs`
- Modify: `scripts/snapshot-dom.test.mjs`
- Donor: `git show 76674cc`

- [x] Add a fixture that clears the file input inside the `change` handler. Expected on current code: a reply that zero files remain and that the site has not received them. Already present: `inputCleared` and the tool text "page cleared input after receiving it; do not attach again". Logged `already passed`. Do not reimplement.
- [x] Listen in the capture phase, ahead of the page, and remember the files held when `input` and `change` fired, and whether the input is still in the document.
- [x] When the page took them, both servers name the files, say the input was emptied or replaced, say the upload has most likely started, and say to inspect the page before attaching again. Do not say the site received nothing after a change event.
- [x] `selected` and `attachment_unverified` keep their current meanings when the page did not take the files.
- [ ] Append the port-log row. Commit: `fix(browser): say when the page took an upload`

### Task 3: Hover-before-moved, background capture, logo-only choices

**Files:**
- Modify: `chrome-extension/background.js`
- Modify: `chrome-extension/background.test.mjs`
- Modify: `scripts/snapshot-dom.test.mjs`
- Donors: `16551ea`, `86428bd`

- [ ] Bring each donor fixture. Run it. If it passes, log `already passed` and do not edit that path.
- [ ] For each failure: wait until the hover is observed before a click is `moved`; capture the background tab rather than the screen; list choices in a modal whose options are images.
- [ ] Commit only the paths that failed: `fix(browser): hover timing, background capture, logo-only choices`

### Task 4: Fresh bridge owner

**Files:**
- Modify: the bridge wait path in `macos/Sources/BrowserBridge.swift` and `windows-linux/src/browser.rs` (and `bridge_diag.rs` if the advice string lives there)
- Test: the existing bridge tests, plus a case that a call in the first 75 seconds waits and, on a still-missing link, says to retry in 30 seconds
- Donor: `430d63c`

- [ ] Write the failing test from the donor's wording: no "end the owner" and no "reload the extension" while the owner is fresh.
- [ ] Wait up to 10 seconds for the link during the first 75 seconds. After that, the reply names the retry and how to find tabs from before the restart (`browser_list_tabs` with `all`, then `browser_use_tab`).
- [ ] Run `node scripts/bridge-peers.test.mjs` and `node scripts/zen-bridge.test.mjs` against a release macOS binary. Run the Rust bridge tests.
- [ ] Append the port-log row. Commit: `fix(bridge): wait out a fresh owner's reconnect`

### Task 5: JavaScript dialogs and page errors

**Files:**
- Modify: `scripts/tool-defs.mjs` consumer, or a one-off edit via `rewriteToolDefs`, writing `macos/Sources/ToolSchemas.swift` and `windows-linux/src/tools.rs`
- Modify: `macos/Sources/Dispatch.swift`, the browser action file the dispatch calls, `windows-linux/src/browser.rs`, `chrome-extension/background.js`
- Modify: `skills/deskhand/SKILL.md`, `docs/browser-tools.md`, `SERVER_INSTRUCTIONS` in both servers
- Donor: `daefb8d`

- [ ] Add `browser_handle_dialog` and `browser_page_errors` with the contracts in the spec. Parity check passes. Zen dispatch returns `unsupported`.
- [ ] Snapshot of a tab with an open dialog returns type, message, and `dialog_id` and does not return the page controls. Another browser command on that tab says a dialog is open.
- [ ] Accept and dismiss. A prompt without `prompt_text` uses the default. A stale `dialog_id` is refused with no answer sent. A dialog from before attach is absent.
- [ ] Page errors: exceptions, console errors, failed requests since attach, 50 max, URLs stripped, no headers or bodies.
- [ ] Fixture pages in `scripts/snapshot-dom.test.mjs` or `scripts/e2e-browser.mjs`. Secret-looking strings are fake.
- [ ] Skill: read the dialog message; ask the user before an irreversible accept; call `browser_page_errors` when a page is empty or ignores an action.
- [ ] Commit: `feat(browser): answer JavaScript dialogs and report page errors`

### Task 6: Native select, hover, and tab screenshot

**Files:** same servers, extension, tool-defs, skill, `docs/browser-tools.md`
- Donor: `ba1ca18` for select and hover; `a4fd7e2` and `86428bd` for the tab image

- [ ] Add `browser_select_option`, `browser_hover`, and `browser_screenshot` per the spec. Zen: `unsupported`.
- [ ] Select: value or whole label, case-insensitive only as fallback, events only when the choice changed, missing or disabled option changes nothing and lists options, snapshot text shows the current choice.
- [ ] Hover: nothing pressed, covered target names what is in front, `return_state` and `wait_for_selector` match click.
- [ ] Screenshot: that tab's rendered page, background, CSS size and the pixel-to-click mapping in the text. Not a display capture.
- [ ] Real Chrome fixtures for all three.
- [ ] Commit: `feat(browser): select, hover, and background-tab screenshot`

### Task 7: Who closed a tab

**Files:**
- Modify: `chrome-extension/background.js`, both servers' list-tabs and not-found paths
- Donor behavior: `4422a10`, adapted. Do not change `browser_release_tab`'s contract.

- [ ] Record pid, `session_id`, and reason for each agent-tab close: `browser_close_tab`, `browser_close_all_tabs`, exit cleanup, or user/page/Chrome.
- [ ] A call that names a closed tab includes that record. `browser_list_tabs` lists agent tabs closed in the last hour.
- [ ] `browser_preserve_tab` still leaves the tab open and unowned. A preserved tab does not show up as closed.
- [ ] Tests for each reason. Commit: `feat(browser): say who closed an agent tab`

### Task 8: `open_app` outcomes and protocol 2026-07-28

Split into two commits if the protocol work makes review hard. Same PR is fine.

**`open_app`**
- Modify: `macos/Sources/AppTools.swift` (or wherever `open_app` returns), `windows-linux/src/main.rs`, both structured-result helpers

- [x] Structured result is one of `opened`, `already_running`, `foreground_required`, `policy_blocked`, `not_found`, plus window readiness when a wait was asked for.
- [x] Ambiguous names are listed. macOS still does not activate. Tests for each outcome. No `launch_app` entry in `tools/list`.

**Protocol**
- Donor: `ba1ca18` and upstream `scripts/mcp-protocol.test.mjs`
- Modify: `macos/Sources/ServerIdentity.swift`, `macos/Sources/main.swift` (handshake only), `windows-linux/src/main.rs`

- [x] Speak `2026-07-28` as the modern era per the spec. Old `initialize` responses stay byte-compatible for the fields clients already require.
- [x] Port `scripts/mcp-protocol.test.mjs`. Wire it into `.github/workflows/ci.yml` on macOS, Linux, and Windows next to the existing stdio tests.
- [ ] Commit: `feat: open_app outcomes and MCP 2026-07-28`

### Task 9: Zen's empty desktop tree

**Files:**
- Modify: the macOS outline path used by `get_app_state`, `wait_for_state`, `edit_text`, `get_media_state`, `media_control`
- Modify: `skills/deskhand/SKILL.md`, README known problems
- Test: `scripts/deep-tools.e2e.mjs` if a Zen window is available; otherwise a unit test with a one-title outline fixture

- [ ] A window with no content elements returns `error: unsupported:` and tells the agent to use the browser tools. It does not return a successful one-line tree.
- [ ] A normal TextEdit outline is unchanged.
- [ ] Strict mode is not relaxed to activate Zen.
- [ ] If a live Zen window does expose elements without activation, log that, keep the refusal for the empty case, and delete the README bullet that says the cause is unknown.
- [ ] Commit: `fix(macos): refuse an empty browser accessibility tree`

### Task 10: `edit_text` readback on Windows and Linux

**Files:**
- Modify: `windows-linux/src/main.rs`, `windows-linux/src/platform/windows.rs`, `windows-linux/src/platform/linux.rs`
- Modify: `docs/deep-tools.md`
- Donor for Windows: `4778cac`

- [x] Replace, append, and clear read the value back when the control exposes one. Mismatch is `verification_failed`. No value is `not verified: the field does not expose its value`.
- [x] Delete the success suffix `not verified on this platform`. Update the Rust tests that expect it.
- [x] Linux fractional-scale mapping: add a fixture or port `1ea65cc` only if screenshot pixels and click pixels disagree. Otherwise log `already passed`. Logged `already passed`.
- [ ] Commit: `fix: verify edit_text on Windows and Linux`

### Task 11: Chrome end-to-end and the TextEdit flake

**Files:**
- Modify: `scripts/e2e-browser.mjs` and, if the failure is in the server, the bridge files from Task 4
- Modify: `scripts/deep-tools.e2e.mjs` only after one reproduction of the TextEdit close flake

- [x] Run `scripts/e2e-browser.mjs` with Chrome for Testing the way CI does. If it still never connects, fix that cause. Do not skip the CI step. A local Chrome for Testing run passed 20 checks after the host manifest was installed where macOS Chrome looks and the server path was made absolute.
- [x] Reproduce the TextEdit "closing it takes it away again" flake once. Fix the product or the assertion. Do not wrap it in a retry. Close now waits until the window stays gone, and the 30 Nov run of that check passed.
- [x] Update the README known-problems rows that are now false. Leave rows that were not re-run.
- [ ] Commit: `test: chrome end-to-end connects, TextEdit close is stable`

### Task 12: Structured failures, stop scanning sentences

**Files:**
- Modify: `macos/Sources/DeepLogic.swift`, call sites that return `error: ...` strings, `windows-linux/src/deep.rs`, Rust error returns
- Modify: `docs/deep-tools.md`
- Test: `macos/Tests/DeepLogicTests.swift`, `windows-linux/src/deep.rs` tests

- [x] Add a test that a new `DeskhandFailure` keeps the code it was given even when the message contains another code's words (the scanner's order bugs in `deep.rs` are the examples).
- [x] Migrate call sites phase by phase inside this PR only as far as the browser and desktop actions touched above, plus `policy_blocked`, `foreground_required`, `stale_element`, and `verification_failed`. Leave untouched call sites on the scanner.
- [x] A test fails if a file changed in this PR builds an error by string-scanning. The fallback scanner may remain for unmigrated files.
- [x] Image results include `structuredContent` (`ok`, `text`, `error_code` on failure) and still include the image.
- [x] Where the action already knows them, set `target`, `route`, `background`, `changed`, `failure_kind`, `recovery_hint`. Omit keys you do not know. Do not add `state_version` yet.
- [ ] Commit: `fix: choose error codes at the failure site`

### Task 13: ARIA combobox fill

**Files:**
- Copy onto this branch: `docs/superpowers/specs/2026-11-23-aria-combobox-fill-design.md` from commit `8206eef`
- Modify: `chrome-extension/background.js`, form snapshot text in both servers, `skills/deskhand/SKILL.md`
- Test: `scripts/snapshot-dom.test.mjs --suite forms`

- [x] Follow that design file. Do not add a tool. Do not press Enter.
- [x] Fixtures: portal listbox, editable combobox that filters after a delay, missing option, ambiguous option, disabled option, readback mismatch. Zen transport refuses.
- [x] README roadmap checkbox for comboboxes becomes done only when the suite passes.
- [ ] Commit: `feat(browser): fill ARIA comboboxes by option text`

### Task 14: Broker lease

**Files:**
- Modify: `macos/Sources/Broker.swift`
- Modify: `scripts/broker.test.mjs`
- Modify: README roadmap bullet about the broker and tabs

- [x] Default: the broker does not exit 5 seconds after the last client. `COMPUTER_USE_SESSION_LEASE_SECS` defaults to 900, clamp 60…86400. `0` keeps today's exit for tests that need it.
- [x] Tests: a second client more than 5 seconds later sees the same broker pid; an agent tab survives the gap; after the lease, agent tabs are cleaned up the way disconnect cleanup works today; a preserved tab survives the lease.
- [x] Existing cancellation, id isolation, and crash tests still pass. Point the ones that require process exit at lease `0`.
- [x] No Windows or Linux broker.
- [x] `state_version`: monotonic per app or tab, on `get_app_state`, `browser_snapshot`, and migrated mutations. Document it as a hint in `docs/deep-tools.md`.
- [ ] Commit: `feat(macos): keep the broker and agent tabs across a quiet gap`

### Task 15: Deterministic evals and the manual checklist

**Files:**
- Create: `scripts/driver-eval.mjs`
- Create: `docs/evals/host-checklist.md`
- Modify: `.github/workflows/ci.yml` to run the Chrome cases beside `scripts/e2e-browser.mjs`, and the macOS cases on the macOS job when they do not need a logged-in GUI they cannot have

- [x] Chrome cases call the fixtures from Tasks 1, 2, 5, and 6. One line per case. Non-zero exit on failure. No model.
- [x] macOS cases: policy block, strict-mode `foreground_required`, and the background click pointer check, skipped with a clear line when Accessibility is missing rather than a false pass.
- [x] Checklist of the ten tasks in the spec, with columns for finished, focus or pointer moved, and wasted retry. It is empty of results. Do not invent results.
- [ ] Commit: `test: deterministic driver evals and a host checklist`

### Task 16: Version 0.11.0, assets, docs — no publish

**Files:**
- Modify: `macos/Sources/ServerIdentity.swift`, `windows-linux/Cargo.toml`, `npm/package.json`, `server.json`
- Modify: README install section only to describe the asset names. Leave "not published yet" in place until the owner has published.

- [x] All four version fields are `0.11.0`.
- [x] Confirm `npm/bin/deskhand.js` asset names match what `release-assets.yml` uploads, and that those names are `deskhand-*`.
- [x] Packing the Zen add-on is a zip of `firefox-extension/` in the release workflow, labeled unsigned. The README still says a temporary add-on disappears on restart.
- [x] Do not run `gh release`, `npm publish`, or the publish workflow.
- [ ] Commit: `chore: set 0.11.0 and align release asset names`

### Task 17: Phase 8, only after the checklist is filled

Do not start this task in the same effort as Tasks 0–16.

When `docs/evals/host-checklist.md` has real rows, open a new spec. Candidates, in the spec's order, and only for rows that failed:

- Bounded branches on `run_steps`
- Progress events
- History search over `computer-history`
- An Appshot-style resource

A passing checklist means this task is "do not build".

## Done when

- The port log has a result for every SHA in Tasks 1–8.
- `node scripts/check-tool-parity.mjs` passes and `tools/list` on macOS includes the new browser tools and does not include `launch_app`.
- The fill, upload, dialog, select, hover, and screenshot fixtures pass against Chrome for Testing.
- `edit_text` success on Windows and Linux no longer contains `not verified on this platform`.
- An empty Zen desktop tree is `unsupported`.
- Broker tests cover the lease.
- Version files say `0.11.0` and nothing has been published from this work.

## Verification the owner still does

- Live Zen, TextEdit, and a background click on a Mac with Accessibility and Screen Recording.
- Windows and Linux desktops for pointer behavior. CI unit tests are not that.
- `npm view deskhand-mcp version` after they publish.
- One pass of `docs/evals/host-checklist.md` before any Phase 8 work.
