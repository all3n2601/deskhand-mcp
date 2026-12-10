# Stable Snapshot Numbers and Change-Only Snapshots Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Elements keep their `browser_snapshot` number while they stay on the page. Agents can ask for only what changed (`changes_only`), and can guard an action with `expect_label`. Chrome and Zen, macOS and Windows/Linux.

**Architecture:** The shared in-page snapshot expression (`SNAPSHOT_JS` in `chrome-extension/background.js`, copied into Zen) keeps a per-document element→number map and a per-caller record of what each caller has been shown. It returns a full list or a change list. The browser extensions pass a hashed caller key and the new options. Both MCP servers (Swift, Rust) add the arguments and render the change list with identical text.

**Tech Stack:** JavaScript (Chrome MV3 + Firefox MV2 extensions), Swift (macOS server), Rust (Windows/Linux server), Node test scripts, real Chrome for Testing (`scripts/snapshot-dom.test.mjs`), headless Zen (`scripts/zen-e2e.mjs`).

**Spec:** `docs/superpowers/specs/2026-12-09-stable-snapshot-changes-design.md`

## Global Constraints

- Without `changes_only` the output keeps today's format; only the numbers may have gaps.
- A number is never given to a different element within a document; out-of-scope elements carry no `data-cu-idx`.
- `byIndex` / `[data-cu-idx="N"]` stays the only lookup by number; action code does not change how it finds elements.
- `changes_only` with `offset`/`limit` → refused: `changes_only cannot be combined with offset or limit`.
- `changes_only` on an action without `return_state: true` → refused before acting: `changes_only requires return_state=true on actions`.
- Change-list fallback threshold: added + changed > 60% of in-scope rows (removed not counted), or added + changed > 250.
- Removed list prints at most 40 numbers, then `and N more`.
- Swift and Rust tool schemas and output strings are identical (`node scripts/check-tool-parity.mjs` passes).
- `firefox-extension/page-scripts.js` is regenerated with `node scripts/build-zen-page-scripts.mjs`, never hand-edited.
- No secret values in any row; labels are computed exactly as today.

Exact strings (both servers and both extensions):

- Change header: `changes since your last snapshot of this page (scope: {scope}; {a} added, {c} changed, {r} removed, {u} unchanged)`
- Rows: `  + [{i}] {tag} "{label}"`, returning rows append ` (back)`; changed: `  ~ [{i}] {tag} "{label}"`; removed: `  − gone: [31], [32], [40]` (then `, and {n} more`). Label quoting and the file-input and off-screen suffixes are the same as for full rows.
- Nothing changed: `no changes since your last snapshot of this page ({total} elements)`
- Never-shown rows (change mode, only when `unlisted` > 0): `  {n} more elements you have not listed yet — page through them with browser_snapshot offset and limit`
- Fallback line, after the header line of a full snapshot: `full snapshot: {reason}`. The reasons are `first snapshot of this page for this caller`, `most of the page changed` and `too many changes`.
- After actions, `page after the action (earlier indices are no longer valid):` becomes `page after the action (a number stays valid until it is reported gone):`
- Truncation hint: `(same tab_id/session_id; unchanged UI keeps indices)` becomes `(same tab_id/session_id; numbers stay valid until reported gone)`
- `expect_label` refusal: `element [{i}] now reads "{current}", not "{expected}" — read the change list or snapshot again`

## Review Focus

- **Long virtualised lists** (rows recycled while scrolling): the same node gets new text, and a change list must show it as `~ changed`, never as unchanged. Test in Task 2.
- **A page that replaces `document.body`** (an SPA re-render) without navigating: every old number is removed and new ones are never reused. Test in Task 1.
- **Two sessions on one tab:** one caller's snapshot must not empty the other caller's change list. Test in Task 2.
- **A tab reloaded between snapshots:** the first change-only request after the reload falls back to a full list with the reason given. Test in Task 2.
- **`expect_label` on a password field** (its label is empty because the value is secret): only an empty `expect_label` matches, and nothing leaks into the refusal. Test in Task 3.

---

### Task 1: Stable numbering in the shared snapshot

**Files:**
- Modify: `chrome-extension/background.js` (`SNAPSHOT_JS`, lines ~1104–1276)
- Regenerate: `firefox-extension/page-scripts.js`
- Test: `scripts/snapshot-dom.test.mjs` (new suite `stable`; add `"stable"` to the allowed suite list at line 20)

**Interfaces:**
- Produces: in-page state `document.__deskhandSnapshot = { ids: WeakMap<Element, number>, next: number, baselines: Map<string, { rows: Map<number, string>, seen: Set<number> }> }`. Created lazily, and recreated if it is missing or isn't an object with those three fields.
- Produces: rows whose `i` is the stable number; `total`, `offset`, `nextOffset` stay positions.

- [ ] **Step 1: Write the failing tests** in suite `stable`, using the file's `set()`/`snapshot()` helpers:
  - `insert above keeps numbers`: `set('<button>A</button><button>B</button>')`; snapshot; insert `<button>N</button>` before A by evaluating DOM code; snapshot; assert A and B keep their numbers and N's number is ≥ 2.
  - `removed number is never reused`: remove B, add `<button>C</button>`; assert C's number ≠ B's old number.
  - `hidden element loses its attribute, then gets its number back`: set `A.hidden = true`; snapshot; assert `document.querySelectorAll('[data-cu-idx]')` excludes A; unhide; snapshot; assert A has its old number.
  - `body replaced`: `document.body.innerHTML = '<button>A</button>'`; snapshot; assert the new A's number is not one used before.
  - `new document restarts`: `delete document.__deskhandSnapshot`; snapshot; assert numbers start at 0.
  - `paging positions`: 300 buttons, snapshot `{offset: 250, limit: 50}`; assert `nextOffset === null`, `elements[0].i` equals the stable number of the 251st button.
- [ ] **Step 2: Run them to see them fail**: `node scripts/snapshot-dom.test.mjs --chrome "$CHROME" --suite stable` (CHROME = the Chrome for Testing binary used in CI) → fails on the first assertion.
- [ ] **Step 3: Implement.** In `SNAPSHOT_JS`, replace `const index = i++` with a stable lookup. `ids.get(el)`, or else `next++` and `ids.set(el, n)`. Keep a separate position counter for `offset`/`limit`/`total`/`nextOffset`. Keep the existing clear-all-then-retag of `data-cu-idx`. Key upload nodes by the stable number.
- [ ] **Step 4: Run** the `stable` suite and the existing `snapshot`, `upload` and `audit-r*` suites → PASS.
- [ ] **Step 5: Regenerate Zen** with `node scripts/build-zen-page-scripts.mjs && node scripts/build-zen-page-scripts.test.mjs` → `Zen page scripts are current`.
- [ ] **Step 6: Commit** `feat(snapshot): keep element numbers stable across snapshots`

### Task 2: Change lists in the shared snapshot

**Files:**
- Modify: `chrome-extension/background.js` (`SNAPSHOT_JS`)
- Regenerate: `firefox-extension/page-scripts.js`
- Test: `scripts/snapshot-dom.test.mjs` (suite `stable`)

**Interfaces:**
- Consumes: Task 1 state.
- Produces: `SNAPSHOT_JS` options `{ offset, limit, changesOnly: boolean, caller: string }`. Without `caller`, nothing is recorded and `changesOnly` returns a full list with the first-snapshot reason.
- Produces, change mode: `{ title, url, scope, mode: "changes", added: Row[], changed: Row[], removed: number[], unchanged: number, unlisted: number, total, frames }`. `added` holds only rows new since the caller's last snapshot (number ≥ the caller's recorded `next`) or coming back (`back`); rows that existed but were never shown to the caller count in `unlisted` and not toward the thresholds. An added row has `back: true` when its number is in the caller's `seen` set.
- Produces, a fallback in change mode: today's full payload (offset 0, limit 250) plus `fullReason: string` (one of the three reasons in Global Constraints).

- [ ] **Step 1: Write the failing tests.** Caller `"k1"` unless stated:
  - `first changes_only is full`: `fullReason === "first snapshot of this page for this caller"`.
  - `nothing changed`: a second call has `mode === "changes"`, and `added`, `changed` and `removed` are all empty, with `unchanged === total`.
  - `label change is changed`: change one button's text; assert `changed.map(r => r.i)` equals that number. Repeat by swapping a recycled row's text (virtualised-list review focus).
  - `scroll is not a change`: `scrollTo(0, 500)` on a tall page; assert `changed` is empty.
  - `modal hides page then returns`: open an `aria-modal` dialog; the page controls are in `removed`. Close it; the controls are in `added` with `back: true` and their old numbers.
  - `two callers`: caller `"k2"` takes a snapshot in between; `"k1"` still sees its own change.
  - `60% fallback`: replace most buttons; `fullReason === "most of the page changed"`.
  - `250 fallback`: add 300 buttons to a 1000-button page; `fullReason === "too many changes"`.
  - `paged baseline accumulates`: 400 buttons; a full snapshot of offset 0 and then of 250; then `changesOnly` → `mode === "changes"`, `added` is empty.
  - `reload falls back`: `delete document.__deskhandSnapshot`; `changesOnly` → first-snapshot reason.
- [ ] **Step 2: Run** the `stable` suite → FAIL.
- [ ] **Step 3: Implement.** The fingerprint is `JSON.stringify([tag, label, fileInput, multiple, accept, selectedCount])`. Every snapshot with a caller merges the rows it returned into `baselines.get(caller).rows` and adds their numbers to `seen`. A change-mode snapshot also:
  - deletes the numbers it reports removed;
  - builds the rows for all in-scope elements (no paging);
  - applies the fallbacks above, in that order.
- [ ] **Step 4: Run** the full `stable` suite and the existing suites → PASS. Regenerate Zen and run its freshness test.
- [ ] **Step 5: Commit** `feat(snapshot): return only changes since the caller's last snapshot`

### Task 3: `expect_label` in the shared action lookups

**Files:**
- Modify: `chrome-extension/background.js`:
  - `CLICK_TARGET_JS(index)` becomes `CLICK_TARGET_JS(index, expectLabel = null)`;
  - `SELECT_OPTION_JS(index, wanted)` becomes `SELECT_OPTION_JS(index, wanted, expectLabel = null)`;
  - `hoverElement` uses `CLICK_TARGET_JS`.
- Regenerate: `firefox-extension/page-scripts.js`
- Test: `scripts/snapshot-dom.test.mjs` (suite `stable`)

**Interfaces:**
- Produces: when `expectLabel` is a string and the element's snapshot-style label (computed the same way as in `SNAPSHOT_JS`) does not match, the lookup returns `{ ok: false, reason: <refusal string> }` before any event is dispatched. Match: collapse whitespace, compare case-insensitively, and accept `current === expected || current.startsWith(expected)`. An empty current label matches only an empty `expectLabel`.
- Produces: `clickElement(tabId, index, expectLabel)`, `hoverElement(tabId, index, expectLabel)` and `selectOption(tabId, index, values, expectLabel)`. The last parameter is optional everywhere.

- [ ] **Step 1: Write the failing tests:**
  - an exact match and a prefix match → `ok`;
  - a mismatch → `ok: false` with the exact refusal string, and a `click` listener on the element records zero events;
  - a password input with `expectLabel: ""` → `ok`; with `"x"` → refused, and the refusal's current text is `""`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** a shared in-page `snapshotLabel(el)`, the same label expression as `SNAPSHOT_JS`. Use it in `SNAPSHOT_JS` and in both lookups, so the two can't drift.
- [ ] **Step 4: Run** the `stable` suite and the existing click/hover suites → PASS. Regenerate Zen.
- [ ] **Step 5: Commit** `feat(browser): refuse an action when the element's label changed`

### Task 4: Chrome extension plumbing

**Files:**
- Modify: `chrome-extension/background.js`:
  - `snapshot()` (line ~1278);
  - `withState()` (~2472);
  - the `snapshot`, `click`, `hover` and `select_option` handlers (~4030–4060);
  - a new `async function callerKey(id: string): Promise<string>`.
- Test: `chrome-extension/background.test.mjs`

**Interfaces:**
- Consumes: Tasks 2 and 3.
- Produces:
  - `snapshot(tabId, { offset, limit, changesOnly = false, caller = null })`;
  - `callerKey(id)` = the first 16 hex characters of the SHA-256 of `id` (`crypto.subtle`), so page scripts can't read the client id;
  - `withState(p, result)` passes `{ changesOnly: p.changesOnly === true, caller: await callerKey(requireClientId(p)) }`.

- [ ] **Step 1: Write the failing tests:**
  - `snapshot` with `changesOnly` + `offset` → error `changes_only cannot be combined with offset or limit`;
  - `click` with `changesOnly` and no `returnState` → error `changes_only requires return_state=true on actions`, and no input is sent;
  - the evaluated expression contains the hashed caller and not the raw client id;
  - `click` with `expectLabel` passes it into the target lookup.
- [ ] **Step 2: Run** `node --test chrome-extension/background.test.mjs` → FAIL.
- [ ] **Step 3: Implement.** Extend `validateReadiness(p, action)` with the two `changes_only` rules. Every snapshot call site passes the caller key.
- [ ] **Step 4: Run** `node --test chrome-extension/background.test.mjs` and `node scripts/build-zen-page-scripts.mjs` (adds `callerKey` to `FUNCTIONS` in `scripts/build-zen-page-scripts.mjs`) → PASS.
- [ ] **Step 5: Commit** `feat(chrome): changes_only and expect_label in the extension`

### Task 5: Zen add-on plumbing

**Files:**
- Modify: `firefox-extension/background.js`:
  - the `snapshot` handler;
  - `withZenState`;
  - the `form_snapshot` handler (its page snapshot passes the caller, full mode);
  - `clickZenElement`, `hoverZenElement` and `selectZenOption`.
- Modify: `macos/Sources/BrowserTabs.swift` (`zenBrowserTool`): send `clientId`/`sessionId` for every Zen command, not only the four owning ones.
- Test: `firefox-extension/background.test.mjs`, `scripts/zen-bridge.test.mjs` (its read-parameter assertion ignores `clientId`/`sessionId`).

**Interfaces:**
- Consumes: Tasks 2–4 (`callerKey`, `snapshot(tabId, {..., changesOnly, caller})`, `expectLabel` lookups). Uses `sessionOf(params)` as the id to hash.

- [ ] **Step 1: Write the failing tests:**
  - the Zen snapshot passes the hashed `sessionOf` caller;
  - `changesOnly` validation, the same two errors as Chrome;
  - a click with `expectLabel` reaches `CLICK_TARGET_JS`.
- [ ] **Step 2: Run** `node --test firefox-extension/background.test.mjs` → FAIL.
- [ ] **Step 3: Implement**, then rebuild with `cd macos && swift build -c release`.
- [ ] **Step 4: Run** `node --test firefox-extension/background.test.mjs` and `node scripts/zen-bridge.test.mjs macos/.build/release/deskhand` → PASS.
- [ ] **Step 5: Commit** `feat(zen): changes_only and expect_label in the Zen add-on`

### Task 6: macOS server: arguments and change-list text

**Files:**
- Modify: `macos/Sources/ToolSchemas.swift`:
  - `changes_only` on `browser_snapshot` and on the 7 tools with `return_state` (form_snapshot, click, type, fill, upload_file, press_key, navigate);
  - `expect_label` on click, hover and select_option;
  - the `browser_snapshot` and `return_state` descriptions now state the stable-number rule.
- Modify: `macos/Sources/BrowserTabs.swift` (`withReturnState` maps `changes_only` → `changesOnly`; the `withPageAfter` string), `macos/Sources/BrowserTools.swift` (`describeSnapshot` renders change mode and `fullReason`; click/hover/select send `expectLabel`), `macos/Sources/BrowserForms.swift:217` (string).
- Test: create `macos/Tests/SnapshotDescribeTests.swift`

**Interfaces:**
- Produces: `describeSnapshot(_ payload: [String: Any]) -> String` handles `mode == "changes"` and `fullReason`, with the exact strings in Global Constraints.

- [ ] **Step 1: Write the failing Swift tests:**
  - a change payload renders the header, `+`, `~`, `(back)` and `− gone:` lines exactly;
  - 45 removed numbers render 40 and then `, and 5 more`;
  - an empty change list renders the no-changes line;
  - a full payload with `fullReason` has the `full snapshot:` line after the header.
- [ ] **Step 2: Run** `cd macos && swift test --filter SnapshotDescribe` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `swift test` and `node scripts/check-tool-parity.mjs`. Parity is expected to fail until Task 7; run it at the end of Task 7.
- [ ] **Step 5: Commit** `feat(macos): changes_only, expect_label and change-list output`

### Task 7: Windows/Linux server: same arguments and text

**Files:**
- Modify: `windows-linux/src/tools.rs` (schemas and descriptions identical to Task 6), `windows-linux/src/browser.rs`:
  - `normalise`: `changes_only` → `changesOnly`, `expect_label` → `expectLabel`;
  - `describe_snapshot`: change mode and `fullReason`;
  - the two "page after the action" strings and the truncation hint.
- Test: `windows-linux/src/browser.rs` `#[cfg(test)]` module (line ~2506)

- [ ] **Step 1: Write the failing Rust tests**, mirroring Task 6 Step 1 with the same payloads and the same expected strings.
- [ ] **Step 2: Run** `cd windows-linux && cargo test describe_snapshot` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `cargo test`, `cargo clippy -- -D warnings`, `cargo fmt --check` and `node scripts/check-tool-parity.mjs` → PASS.
- [ ] **Step 5: Commit** `feat(windows-linux): changes_only, expect_label and change-list output`

### Task 8: End-to-end, docs

**Files:**
- Modify: `scripts/zen-e2e.mjs` (one round trip: snapshot; change a label in the page through the helper add-on; `changes_only` shows `~ [n]`; click with a stale `expect_label` is refused).
- Modify: `skills/deskhand/SKILL.md`, `docs/browser-tools.md`, `CHANGELOG.md` (Unreleased → Added), `docs/verification.md` (the e2e count).

- [ ] **Step 1: Write the e2e steps.** Run `node scripts/zen-e2e.mjs macos/.build/release/deskhand` → FAIL first if run against the Task 6 build without Task 5, otherwise PASS.
- [ ] **Step 2: Update the docs.** The skill text says: numbers stay valid until reported gone; use `return_state` with `changes_only` after actions; pass `expect_label` when reusing a number from an earlier snapshot.
- [ ] **Step 3: Run the full matrix** (the same commands as the Zen reliability work): both extension unit suites, `snapshot-dom` all suites, page-script freshness, tool parity, site check, zen-bridge, mcp-protocol, run-steps, broker, `swift test`, `cargo test`, zen-e2e → all PASS.
- [ ] **Step 4: Commit** `docs: stable numbers, change lists and expect_label`
