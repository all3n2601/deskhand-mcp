# Stable snapshot numbers and change-only snapshots

Date: 9 December 2026. Status: design, for approval.

This is the first of four planned features, in this order: change-only snapshots (this
one), review before submit, page watchers, and teach once and replay.

## Why

`browser_snapshot` is the call agents make most, before and after almost every action.
Each one lists every interactive element on the page, up to 250 a page of results. On
a long page an agent pays for the whole list again after every click, even when the
click changed one thing.

Each snapshot also renumbers everything. The snapshot code clears every `data-cu-idx`
and numbers the elements again in document order. So a button that was `[12]` becomes
`[14]` when two links appear above it. An agent that clicks by an index from an older
snapshot can press the wrong element. That is the reason for the rule "snapshot again
before every click", and the rule costs tokens.

This is for everyone using Deskhand, not one workflow: any site, Chrome and Zen,
macOS, Windows and Linux, and any MCP client.

## Goals

1. **Stable numbers.** While an element stays on the page, it keeps its number across
   snapshots. A new element gets a number that has never been used in that document.
   An element that leaves is reported as gone, and its number is never given to
   another element.
2. **Change-only snapshots, on request.** `browser_snapshot` with `changes_only: true`
   returns only what was added, changed or removed since the last snapshot this caller
   took of the same document. Actions with `return_state: true` accept the same option.
3. The same behaviour in Chrome and Zen, on macOS, Windows and Linux, from one shared
   implementation.

## Non-goals

- Desktop apps (`get_app_state` ids). That may follow, separately.
- Text diffs of `browser_read`.
- Change-only `browser_form_snapshot`. Form snapshots are separate and have their own
  identity rules.

## Anti-goals: a failure even if it technically works

- **A number pointing at the wrong element.** Clicking `[12]` must press either the
  element that was `[12]` or nothing. Today's guarantee, where a stale number fails
  rather than lands elsewhere, must not get weaker.
- **A change list the agent trusts but that is wrong.** If the extension can't tell
  what changed (new document, no earlier snapshot, its record of the page lost), it
  sends the full snapshot and says why. It never sends an empty "nothing changed"
  that is a guess.
- **Breaking agents that don't ask for it.** Without `changes_only`, the output looks as
  it does today. The one visible difference is that numbers no longer run 0..n-1 with
  no gaps.
- **Leaking more than today.** No secret values, and nothing new in the change list
  that the full snapshot would not show.

## Constraints from the current code

- The snapshot expression `SNAPSHOT_JS` lives in `chrome-extension/background.js`.
  `scripts/build-zen-page-scripts.mjs` copies it into `firefox-extension/page-scripts.js`,
  and `scripts/build-zen-page-scripts.test.mjs` fails CI if the copy is stale.
- In Chrome it runs in the page's main world (`Runtime.evaluate`). In Zen it runs in
  the extension's content-script world (`tabs.executeScript`), which keeps document
  expandos between calls. Upload identity already lives in
  `document.__deskhandUploadSnapshot`; the new state follows the same pattern.
- Everything that acts by number finds the element through `[data-cu-idx="N"]`
  (`pageDomInPage().byIndex`): click, hover, select_option, upload, press-Tab naming,
  and request_credentials. Keeping that attribute as the only lookup means no action
  code changes.
- Paging today: `offset` and `limit` are positions in the in-scope list, and position
  equals index. After this change they stay positions; `nextOffset` stays a position.
- The tool list is checked for parity between Swift (`ToolSchemas.swift`) and Rust
  (`windows-linux/src/tools.rs`). A new argument must be added to both, and both
  servers must format the change list (`describeSnapshot` in Swift, `describe_snapshot`
  in Rust).
- Chrome runs a snapshot after actions with `return_state` (`withState`); Zen runs it
  in `withZenState`.

## Approaches considered

- **A. Compare on the server.** The MCP server keeps the last snapshot and diffs it.
  Rejected: numbers are reassigned, so unchanged elements can still change number and
  must be resent; it saves little on exactly the long pages that matter.
- **B. Stable numbers in the page, then send only changes. Chosen by the user.** The
  page keeps element→number, so numbers survive and a change list is meaningful. One
  shared implementation covers both browsers, and stable numbers make clicks safer for
  everyone.
- **C. Diff the formatted text.** Rejected for the same renumbering reason as A.

## Design (B)

### State kept in the page

One object per document, created on first use:
`document.__deskhandSnapshot = { ids: WeakMap<Element, number>, next: number,
baselines: Map<string, Map<number, string>> }`.

- `ids` maps an element to its number. A WeakMap, so removed nodes are freed.
- `next` is the next unused number. It only grows, so a number is never reused within
  the document.
- `baselines` maps a caller key to that caller's last snapshot: number → a short
  fingerprint of what the agent was shown for it.

A new document (navigation, reload) starts with no state, so numbering restarts at 0
there. The page URL is already in every snapshot, and the change list is refused across
documents (see Fallbacks).

### Numbering

- On each snapshot, every element that is in scope and visible (today's rules, unchanged)
  gets `ids.get(el)` if it has one, or else `next++`. That number goes in `data-cu-idx`.
- Every element that carries a `data-cu-idx` but is not in this snapshot has the
  attribute removed, as today. An element that becomes hidden can't be acted on by
  number, which keeps the stale-number guarantee.
- An element that comes back keeps the number it had, because the WeakMap remembers the
  node. It is the same element, so that's safe.
- Rows are listed in document order, as today; numbers may now have gaps and are not in
  increasing order after insertions.

### The fingerprint, and what counts as changed

A row is "changed" when what the agent would see for it changes: `tag` (including input
type), `label`, `fileInput`, `multiple`, `accept` and `selectedCount`. Coordinates and
`inView` are left out, or every scroll would report every element as changed. A changed
row is sent in full, coordinates included.

Leaving and entering scope is not a change (*builder-check call*). An element that
becomes hidden, or leaves scope because a modal opened, is `removed`. One that comes back
is `added` again with its old number, marked as returning (`+ [12] … (back)`). So a modal
closing over a long page lists those controls as back, which the agent can skip.

### Caller key

The baseline belongs to the caller, so two agents on one tab don't consume each other's
changes. The key is the session the extension already resolves (Chrome: client id plus
session id; Zen: the same `sessionOf` the Zen add-on uses for tab ownership).

### Requests

- `browser_snapshot` gains `changes_only` (boolean, default false).
- Every action that accepts `return_state` gains `changes_only` too. It applies only
  with `return_state: true`; without it the call is refused before acting, as
  `wait_for_selector` without `return_state` is today.
- `offset`/`limit` with `changes_only` are refused (one change list per call), so the
  change list is never cut in the middle.

The baseline is everything this caller has been shown in this document, accumulated
(*builder-check call*). Each snapshot, full or change-only, updates the rows it sent and
drops the numbers it reported removed. Rows the agent was never shown (pages it didn't
fetch) aren't in the baseline, so they appear as added the first time a change list
covers them. Paging through a long page once is enough for later change lists to be
short. A new document clears it.

### Response

Full snapshots keep today's shape. Change-only:

```
{ title, url, scope, mode: "changes",
  added:   [row, ...],          // new numbers, document order
  changed: [row, ...],          // same number, different fingerprint
  removed: [number, ...],       // numbers the agent saw that are gone or now out of scope
  unchanged: <count>, total: <in-scope count>, frames }
```

Formatted text, which both servers render the same way:

```
Example  [https://example.test/]
changes since your last snapshot of this page (scope: page; 2 added, 1 changed, 3 removed, 41 unchanged)
  + [57] button "Save draft"
  + [58] div "Saved just now"
  ~ [12] button "Submit (2)"
  − gone: [31], [32], [40]
```

When nothing changed: `no changes since your last snapshot of this page (44 elements)`.
That is safe only because of the fallbacks below.

### What agents are told about reusing numbers (decided by the user: option A)

A number stays valid until a change list reports it gone, or the page navigates. After
each action the agent reads the change list (`return_state` with `changes_only`) instead
of a full snapshot. Tool descriptions, the skill text, and both servers' "earlier indices
are no longer valid" lines change to say so. The two servers' strings stay identical.

Because a number follows the element and not its text, a reused node can change meaning
("Delete draft" → "Delete account"). To make that safe rather than merely advised:

- `browser_click`, `browser_hover` and `browser_select_option` gain an optional
  `expect_label`. Before acting, the extension computes the element's label the same way
  the snapshot does. If it doesn't match, the call is refused without acting:
  `element [12] now reads "Delete account", not "Delete draft" — read the change list or
  snapshot again`.
- Match rule: whitespace collapsed, case ignored. The current label must equal
  `expect_label` or start with it, because snapshot labels are cut at 90 characters.
  An empty current label matches only an empty `expect_label`.
- Tool descriptions recommend passing `expect_label` whenever reusing a number from an
  earlier snapshot. It is not required, so existing agents keep working.
- It works the same in Chrome (`CLICK_TARGET_JS` and the hover and select lookups) and
  Zen, through the shared page code.

### Fallbacks: a full snapshot instead, with the reason

A full snapshot (today's format) plus one line `full snapshot: <reason>` when:

- there is no baseline for this caller in this document (first snapshot, new document,
  reload, extension reloaded);
- the page's record was lost (`document.__deskhandSnapshot` missing or malformed);
- the added plus changed rows would be more than about 60% of the in-scope rows, so a
  change list saves nothing. Removed numbers are not counted, because they print as a
  compact list (*builder-check call*); or
- a JavaScript dialog is open, which is reported as today.

### Paging limits

A change list can't be paged. If it has more than 250 added plus changed rows, the call
falls back to a full first page with `full snapshot: too many changes`, and paging works
as today. Each page fetched adds to the baseline as above.

## Tests (where and what)

- `scripts/snapshot-dom.test.mjs` (real Chrome, new suite `stable`), with the same
  expressions copied for Zen:
  - inserting elements above keeps old numbers;
  - a removed element's number is never reused;
  - a hidden-then-shown node gets its own number back;
  - a hidden node has no `data-cu-idx`;
  - two caller keys keep separate baselines;
  - a new document restarts;
  - the 60% fallback;
  - modal open and close.
- `expect_label`: match, a prefix match, a mismatch refused with nothing pressed (no
  click event reaches the page), and an empty label. In the real-Chrome suite and Zen.
- `chrome-extension/background.test.mjs` and `firefox-extension/background.test.mjs`:
  argument validation (`changes_only` with offset, without `return_state` on actions)
  and the caller key.
- Swift and Rust describer tests for the change-list text, and the tool-parity check.
- `scripts/zen-e2e.mjs`: one change-only round trip in a real Zen.

## Left to the builder

- Exact field names inside the page state, and where the fingerprint function lives.
- Whether `removed` lists every number or is capped with a count, as long as the text
  stays short (suggested cap: 40 listed, then "and N more").
- The wording of tool descriptions, kept identical in Swift and Rust.
