# Browser tools: readiness, snapshots and recovery

How the `browser_*` tools wait for page UI, scope snapshots, and recover safely. See the [README](../README.md#browser-control-chrome-and-zen) for setup.

## Tab screenshot

`browser_screenshot` returns an image of one agent tab as Chrome renders that tab, including its frames, while the tab stays in the background. It does not select the tab, raise the window, or capture the screen. The text gives the page size in CSS pixels. `browser_click` x and y use that same space. In Zen (`browser: "zen"`) it captures any tab, background ones included, through `tabs.captureTab`; Zen clicks still take a snapshot index, not coordinates.

## JavaScript dialogs and page errors

`browser_handle_dialog` answers an `alert`, `confirm`, `prompt`, or leave-page dialog in an agent tab. While one is open, `browser_snapshot` returns the dialog's type, message, and `dialog_id` instead of the page, and other commands on that tab refuse. `accept` presses OK and `dismiss` presses Cancel. A prompt without `prompt_text` accepts its default. A stale `dialog_id` is refused. `browser_page_errors` lists uncaught exceptions, console errors, and failed requests since the agent attached. URLs lose query, fragment, and credentials. Zen returns `unsupported` for both.

## Hover

`browser_hover` rests on a `browser_snapshot` index and presses nothing. A visible tab gets a real mouse move, so CSS `:hover` applies. A background tab gets page events, so hover listeners run and CSS `:hover` does not. A covered target is refused. Zen has no real mouse input, so there it is always page events.

## Native selects

`browser_select_option` chooses a native `<select>` by its `browser_snapshot` index and an option value or visible label. Chrome draws that popup outside the page, so clicking it does not reach the option. The page receives `input` and `change` only when the choice actually changes. A missing or disabled option changes nothing. Several values require `multiple`. Custom dropdowns stay on `browser_click`. Zen supports it too.

A snapshot names a control that is only a picture from the image `alt`, an SVG `<title>`, or a label inside it. A dialog whose own box is empty is scoped by the first descendant that has a size.

## Stable numbers, change lists and `expect_label`

A `browser_snapshot` index keeps its number for as long as the element stays on the page, so a number from an earlier snapshot is still good until a change list reports it gone or the tab navigates to a different page. `browser_snapshot` accepts `changes_only: true`, and so do `browser_click`, `browser_type`, `browser_fill`, `browser_upload_file`, `browser_press_key` and `browser_navigate` together with `return_state: true`. The result starts with:

```
changes since your last snapshot of this page (scope: page; 0 added, 1 changed, 0 removed, 5 unchanged)
  ~ [3] button "New label"
```

`+ [n] …` rows are added elements (with a `(back)` suffix when a removed element returned under its old number), `~ [n] …` rows changed, and `  − gone: [..]` lists numbers that left the page. `  {n} more elements you have not listed yet — page through them with browser_snapshot offset and limit` counts elements that were never listed to you.

When a change list would not be shorter than the page, a full snapshot is printed instead, with `full snapshot: <reason>` after the first line. The reasons are `first snapshot of this page for this caller`, `most of the page changed` and `too many changes`.

`browser_click`, `browser_hover` and `browser_select_option` take `expect_label`, the label you saw for that number; pass it whenever you reuse a number from an earlier snapshot. It needs an index (a click at x/y refuses it: `expect_label needs an index from browser_snapshot`). The label must equal the expectation, ignoring case and spacing, so `Delete` does not match `Delete account`; only an expectation of 90 or more characters, the length a snapshot cuts labels at, is compared by prefix. If the element now reads something else the action is refused before anything happens: `element [3] now reads "Submit order", not "Save draft" — read the change list or snapshot again`. A text field with no other name is labelled by its value, so filling it changes its label.

## Readiness and safe re-observation

`browser_click`, `browser_type`, `browser_press_key`, and `browser_navigate` accept
`wait_for_selector` together with `return_state: true`. `browser_snapshot` accepts
the same wait **without performing an action**:

```json
{"tab_id": 42, "index": 0, "return_state": true,
 "wait_for_selector": "[role=dialog] button", "wait_timeout_ms": 3000}
```

The extension polls for any matching visible element in the page, open shadow
roots included (each root is matched on its own, so one selector cannot span a
host and its shadow tree), independently of resource loading, including
same-document rendering. It shares
the snapshot's visibility rules: at least 2×2 CSS pixels; no hidden, aria-hidden,
inert or fully transparent ancestor. Self-transparent native form controls remain
available for styled upload/checkbox hit targets; transparent containers do not.
This is not a guarantee of clickability or
lack of occlusion. Child frames and closed shadow roots are not searched; a
timeout says how many visible frames the page had. Choose a selector specific to the **new expected UI**;
an element already present can satisfy it immediately. No arbitrary page script
is accepted, and a selector may not test the `value` attribute: React mirrors a
controlled input's value there, password fields included, so a wait could
otherwise confirm a password one guessed character at a time.

- `wait_timeout_ms`: defaults to `8000`, accepts integers `0`–`10000`; `0` checks
  once. Requires `wait_for_selector`. The budget covers polling, not browser/API
  latency or user site-approval prompts. Site rules are rechecked before every
  observation and before the final snapshot.
- `readiness: met (visible_selector, … ms)`: the specified condition was observed,
  not a guarantee that all network requests, animations, or application work ended.
- `readiness: timeout`: the condition was not observed within the budget. The
  action's success remains separate, and the current snapshot is still returned.
- `readiness: error`: the condition could not be evaluated (for example invalid
  CSS); the action can still have succeeded. Correct the wait and re-observe.
- Without a selector, `return_state` retains the short pause and bounded
  navigation-load wait, but reports `not_requested (document_load, … ms)` rather
  than claiming SPA readiness. A navigation-load budget expiry reports `timeout`.
  A plain `browser_snapshot` without a wait remains an immediate observation.

If a returned snapshot looks unchanged, **do not repeat a non-idempotent click**
just because expected UI is absent. Wait/re-observe first:

```json
{"tab_id": 42, "wait_for_selector": "[role=dialog] button", "wait_timeout_ms": 3000}
```

Send this to `browser_snapshot`, inspect its readiness and fresh indices, then
choose the next action. A timeout or tool error does not roll back a click,
submission, typing, or navigation. Use current state to decide whether a retry is
safe. Invalid wait types/bounds or an action wait without `return_state: true` are
rejected before acting. `null` for an optional argument means the same as leaving
it out. These options require an updated extension as well as the native server;
when an older extension ignores them, the result says so and asks for a reload.

Regression checks: `node --test chrome-extension/background.test.mjs` covers the
wait contract and site-policy guards. The real-browser CI harness
`scripts/e2e-browser.mjs` tests a dialog delayed by 1100 ms without navigation,
one click only, plus timeout and read-only recovery. The dependency-free CDP
regressions cover both snapshot scoping/pagination and SPA readiness. Run against
an isolated Chrome/Chromium profile; no Playwright module is required:

```bash
node scripts/snapshot-dom.test.mjs --chrome /path/to/chrome
# Extract the pre-fix source; each suite must fail independently:
git show deb4c7a:chrome-extension/background.js > original-background.js
node scripts/snapshot-dom.test.mjs --chrome /path/to/chrome --source original-background.js --suite snapshot
node scripts/snapshot-dom.test.mjs --chrome /path/to/chrome --source original-background.js --suite readiness
```

`browser_snapshot` automatically scopes to the topmost visible dialog when one is
open, so covered background controls cannot consume the dialog's budget. A
dialog's portalled popups stay in scope: elements its controls point at through
`aria-controls`/`aria-owns`, open popovers, and controls painted on top of the
dialog, such as a select's options rendered at the end of `<body>`. Hidden
and inert subtrees are excluded; reachable offscreen controls remain available.
Native modeless dialogs and explicit `aria-modal="false"` do not scope the page.
Native modal dialogs and explicit `aria-modal="true"` are definitive candidates.
Implicit ARIA dialogs are heuristically scoped only when they cover the viewport
centre and are topmost there, rather than merely at their own centre. With no
hit-test stack, centre coverage is the fallback. Corner chat widgets and bottom
cookie banners therefore retain the page's indexed controls.
It returns up to `limit` controls (default and maximum `250`), reports `scope`,
`offset`, `limit`, and `total`, and explicitly says when it is truncated and which
`offset` to request next. Continue on the same `tab_id` and `session_id`. Indices
are global within the selected scope and stay actionable across pages of an
unchanged UI; after a UI change or navigation, take a fresh snapshot from
`offset=0`. An action's `return_state` also starts at `offset=0` and uses the same
scope and truncation reporting.

## Chrome native-messaging troubleshooting

If the extension still gets `Specified native messaging host not found.`, or the browser tools say the extension is not connected, run `deskhand check-native-host` in an ordinary terminal. It looks the host up the way Chrome does (on Windows: registry views and policies; everywhere: the manifest's encoding, name, type and allowed origins), starts it with Chrome's command line, and names the step that would fail. Two Windows causes look fine from the inside. An installer run by an MSIX-packaged app (some agent desktop apps are packaged) writes to a private, virtualised copy of HKCU and `%LOCALAPPDATA%` that Chrome never reads. One run by a sandbox with its own Windows account writes to that account's HKCU. The check detects both; run `install-native-host` again from your own terminal. `install-native-host` reports the same findings under `problems`.

The standalone server's host is `dev.deskhand.desktop`; an app that bundles this server registers `dev.deskhand.embedded`. The extension connects to every host it knows at once and answers each on its own connection, so an embedding app and a standalone server (npx, Claude Code, Cursor, a checkout) can both drive Chrome at the same time, each in its own tab groups.

## Indicator failsafe

Open the extension's **Details → Extension options** page to run the manual
indicator failsafe. **Clean up now** removes expired cursors plus orphaned glows
and favicon badges; **Remove cursors** removes every page cursor immediately.
Neither action hides the ownership glow of a tab with a live lease. The same
conservative cleanup runs automatically once per minute and when the extension
starts.

Zen's capture glow follows the same rules:

The capture glow is a short ownership lease rather than a permanent page
decoration. It is removed immediately after capture, on native-host disconnect,
on timeout, during extension startup reconciliation, and by a one-minute stale
indicator sweep. Zen's add-on **Options** page exposes the same cleanup as a
manual failsafe and preserves any glow protected by a live capture lease. Reload
the temporary add-on after changing files in `firefox-extension/`.
