# Deep tools: shared behaviour

Eight tools added after the Zen + Safari background test, plus machine-readable
results on every call. The schemas live in `macos/Sources/ToolSchemas.swift`
(`toolDefs`) and `windows-linux/src/tools.rs`; `scripts/check-tool-parity.mjs`
keeps them identical. This file is the contract for what each server does
behind them, so the two implementations agree.

| Tool | macOS | Windows / Linux |
|---|---|---|
| `observe_app` | outline + window capture | same |
| `wait_for_state` | polls the outline | same |
| `edit_text` | AX write or select-and-type, read back | set_value / type_text, then read back |
| `open_resource` | Launch Services, no activation | ShellExecute / xdg-open |
| `list_windows` | AX windows | capture window list |
| `manage_window` | AX minimize/restore/move/resize/close | not advertised; a direct call returns `unsupported` |
| `get_media_state` | parsed from the outline | same parser |
| `media_control` | presses the parsed control, re-reads | same |
| `menu_action` | lists or presses menu items by path | not advertised; a direct call returns `unsupported` |

## Structured results

Every text result carries `structuredContent`:

```json
{
  "ok": false,
  "error_code": "stale_element",
  "retryable": true,
  "operation": "click",
  "session_id": "research",
  "text": "error: stale_element: e4 no longer exists — …"
}
```

`text` repeats the content text, so a client that reads only one of the two
loses nothing. `error_code` and `retryable` are present only when `ok` is false.
`state_version` is a hint on `get_app_state`, `browser_snapshot`, and a
successful mutation of that app or tab. The same outline keeps the number. A
changed outline, or a mutation, moves it. It is not a lock: a stale element id
is still `stale_element`.
`operation` and `session_id` identify the failed call when they are available;
typed internal failures may also include `underlying`.

A migrated failure is built with its code at the return (`DeskhandFailure` on
macOS, `Failure` on Windows and Linux). The sentence stays
`error: <code>: <message>`. When the action already knows them, the structured
result also carries `target` (element id, tab id, or app), `route`
(`accessibility`, `keystrokes`, `cursor`, `cdp`, or `unsupported`),
`background` (true when the action needed the user's pointer or focus),
`changed` (`true` or `false` after a mutation), `failure_kind` (the same string
as `error_code`), and `recovery_hint` (one sentence, only on failure). Unknown
keys are omitted. Image results carry `structuredContent` too: `ok`, `text`,
and `error_code` when `ok` is false. The image stays in `content`.

A string that has not been migrated is still classified by scanning. A text
that names its own code right after `error: ` (`error: not_found: …`,
`error: invalid_arguments: …`) gets that code. Otherwise `error_code` is the
first rule that matches the text, in this order:

| Code | Text contains |
|---|---|
| `foreground_required` | `foreground_required` |
| `verification_failed` | `verification_failed` |
| `timeout` | `error: timeout` |
| `permission_denied` | `permission is not granted` |
| `policy_blocked` | `Computer Use policy`, or `declined to let the agent` |
| `stale_element` | `unknown element_id`, `no longer exists`, or `changed since get_app_state` |
| `not_found` | `no running app matching`, `not_found`, or `no installed app matching` |
| `unsupported` | `unsupported` |
| `invalid_arguments` | `missing required argument`, `invalid_arguments`, or ` must be ` |
| `failed` | anything else |

`timeout`, `stale_element`, `browser_disconnected`, `conflict`, and generic
`failed` errors are retryable after re-observing state. Permission, policy,
invalid-argument, unsupported, cancellation, shutdown, foreground-required,
not-found, and verification failures are not blindly retryable.

## open_app

- No new tool. `launch_app` is not added.
- The text stays the sentence the model reads. `structuredContent.outcome` is one of `opened`, `already_running`, `foreground_required`, `policy_blocked`, or `not_found`. A launch that fails for another reason has no `outcome`.
- A name that matches several different apps is `not_found` and lists each name and pid. Several processes of one app count as that app. macOS still launches without activating unless `activate` is true.
- `wait_for_window_ms` (0…30000) adds `window_ready` and a line, `a window appeared` or `no window appeared within {ms} ms`. Omit it and that field is absent.

## wait_for_state

- `timeout_ms` defaults to 5000 and is clamped to 100…30000; `interval_ms`
  defaults to 250 and is clamped to 50…5000. `condition` must be `appears` or
  `disappears` (else `invalid_arguments`). A blank `query` is
  `invalid_arguments`.
- Reads at least once, even when the timeout is shorter than one read.
- A match is the filtered outline reporting one or more matching elements.
- Success: `condition met after {ms} ms ({n} read[s]): "{query}" appeared|disappeared`
  then a blank line and the last filtered read.
- Timeout: `error: timeout: "{query}" did not appear|disappear in {app} within {timeout} ms ({n} reads); last read:`
  then the last filtered read.
- A read that errors (the app quit, policy) ends the wait with that error.

## edit_text

- `mode` is `replace` (default), `append` or `clear`. `text` is required unless
  `clear`; `clear` ignores it. `verify` defaults to true.
- Target text: replace → `text`; append → current value + `text`; clear → `""`.
- macOS routes: inside web content, keystrokes only; elsewhere the AX value is
  written first, read back, and keystrokes are used if the read-back differs.
  Keystrokes: select the whole value (AX selected range, falling back to cmd+a),
  then type the text, or press delete to clear. Append puts the caret at the end
  instead of selecting.
- Success: `{replaced|appended to|cleared} {id} via accessibility|keystrokes; verified: value is now "{value}"`
  (truncated to 80). If the field exposes no value: `…; not verified: the field does not expose its value`.
  With `verify: false`: `…; not verified (verify was false)`.
- Mismatch: `error: verification_failed: {id} holds "{actual}" after writing via {route}, expected "{expected}"`.
- macOS: a password field, written only with `COMPUTER_USE_ALLOW_SECURE_FIELD_INPUT=1`, never has
  its value echoed: each `"{value}"` above reads `hidden (a password field)`.
- Windows / Linux: replace and clear use set_value, append uses type_text on
  the element, then the same read-back. Windows reads UI Automation's value;
  Linux reads the AT-SPI text. A control with no readable value ends
  `; not verified: the field does not expose its value`. An append whose
  previous value was not exposed ends `; not verified: the previous value was
  not exposed, so the append could not be checked`.

## get_app_state query

- `query` matches an element's whole label and value, not the printed line:
  printed text is cut at 120 characters (80 for a value shown next to a
  label), so a document's text past that point could never be found before.
- Matching ignores case and reads a line break in the text as a space, so a
  query can span one. On macOS the range is found with a case-insensitive
  search of the original string; on Windows and Linux each character is
  lowercased on its own and keeps its position. Case folding that changes
  length ("İ", "ß") cannot shift what is shown. Because each platform folds case its own
  way, a few matches can differ slightly between them: macOS may match "ß"
  with "ss", for example, where Windows and Linux do not.
- With a query, long text is printed as an excerpt of about the same length,
  centred on the match, with `…` on each cut end. With no query, or no match
  in that text, the line is what it was.
- The filter keeps a line when the printed line matches, so `wait_for_state`
  and `state_query` behave the same way.
- Linux prints names only; with a query it also reads the text of entries,
  text views and paragraphs (at most 200,000 characters each) while walking.
  Each read is a D-Bus round trip, so one walk reads the text of at most 500
  elements, skips an element whose name already matches, and never reads
  anything inside a password field. Text past that cap is not searched; narrow
  the read (a smaller window, or `max_elements`) to search the rest.
- A password field's value is never printed or matched (macOS: role
  `AXSecureTextField`, or `AXTextField` with that subrole, which is what an
  `NSSecureTextField` reports; Windows: `IsPassword`; Linux: `PasswordText`).

## read_text

- Reads the full text of a text field, text area or document by `element_id`,
  a page at a time. `offset` (default 0) is how many characters to skip;
  `max_chars` defaults to 20000 and must be 1…200000. A negative or
  non-integer `offset`, or `max_chars` out of range, is `invalid_arguments`.
- Result: `{id} {Role}: {total} characters`, a blank line, then the page.
  When the page stops before the end it ends with a blank line and
  `… truncated: showing characters {offset}–{end} of {total}; continue with offset={end}`.
  An empty field is the header alone; an offset past the end says so.
- It reads only. The element registry is not reset, so every id from the
  latest `get_app_state` stays valid.
- Password fields are refused, always, as `error: unsupported: {id} is a
  password field, and read_text never reads one`, with none of their text.
  `COMPUTER_USE_ALLOW_SECURE_FIELD_INPUT=1` does not change this; it is about
  typing. A field the latest `get_app_state` listed as a password field is
  refused even if it reads otherwise now, and so is (Linux) anything listed
  inside one. An element whose role cannot be read is refused too, as
  `error: could not confirm that {id} is not a password field …; try again`
  (Windows: an unreadable `IsPassword` counts as a password field).
- macOS: `AXNumberOfCharacters` and `AXStringForRange` read just the page,
  falling back to slicing `AXValue`. When the app answers fewer units than
  asked for, the page ends where the answer does, so `offset={end}` skips
  nothing. Offsets count UTF-16 code units, the unit
  of accessibility text ranges and so of `select_text`. A page never ends
  inside a surrogate pair: it stops before it, or takes the whole pair when
  the page would otherwise be empty, and the note gives the right offset. An
  OCR id is `unsupported` and points to `zoom`; web content without a text
  value is `unsupported` and points to `browser_read`.
- Windows: UI Automation's ValuePattern, then TextPattern. Linux: an AT-SPI
  text range. Both count characters (Unicode scalar values), as their
  `select_text` does.

## open_resource

- A string with a scheme (`^[A-Za-z][A-Za-z0-9+.-]*:`) must be `http`, `https`,
  `mailto` or `file`; otherwise `error: invalid_arguments: unsupported URL scheme '{scheme}' — open_resource opens http, https, mailto and file URLs`.
  `http(s)` needs a host, and is refused as `invalid_arguments` when a browser
  could read it as another host than the policy checked: a backslash anywhere,
  characters outside RFC 3986 in the authority (non-ASCII hosts too), or `%`
  in the host. A `file:` URL must point at something that exists.
- Otherwise it is a path: `~` expands; a relative path is
  `error: invalid_arguments: pass an absolute or ~ path, not a relative one`; a
  missing one is `error: not_found: no file or folder at {path}`.
- http(s) hosts are checked against the policy's `sites` rules (host and its
  subdomains, most specific pattern wins, `*` default): block refuses with
  `error: policy_blocked: {host} is blocked by the user's Computer Use policy — do not try to reach it another way`.
- The named app (or, when none is named, the default handler where it can be
  found) is checked against the app policy.
- `activate: true` in background-only mode is `foreground_required`.
- Success: `opened {resource} in {app}|with the default app in the background|and activated it`.

## list_windows

```
Safari pid=812 windows=2
window 0: "Google Forms" at (0, 25) size 1440×875 main focused
window 1: "Downloads" at (200, 200) size 800×600 minimized
```

## manage_window

- `window` defaults to 0; out of range is `error: not_found: window {n} is out of range — {app} has {count} windows`.
- `move` needs finite `x` and `y`; `resize` needs finite positive `width` and
  `height`; else `invalid_arguments`. A window whose position or size is not
  settable is `error: unsupported: …`.
- The result is the window's line, as list_windows prints it, after the action.
  If the system placed the window elsewhere than asked, a note says where.

## get_media_state / media_control

Parsed from the outline. An element line is `[eN] Role "label" value="v"`.

- Play/pause control: an element whose label, lowercased, matches
  `^(play|pause)\b`. The first one wins. `pause…` → playing, `play…` → paused.
- Mute control: label matches `^(mute|unmute)\b`. `mute…` → not muted,
  `unmute…` → muted.
- Time: the first label or value matching `H:MM[:SS] (/|of) H:MM[:SS]` gives
  time and duration; failing that, the first two lines whose label is just a
  time give time and duration.
- Volume: an element whose role contains `Slider` and whose label contains
  `volume`; its value.

State text: `media in {app}: playback=playing|paused|unknown muted=yes|no|unknown time={t|unknown} duration={d|unknown} volume={v|unknown}`
followed by `controls:` lines naming the ids found.

media_control actions: `play`, `pause`, `toggle_play`, `mute`, `unmute`,
`toggle_mute`. Already in the asked-for state: `already playing` (etc.) and
nothing is pressed. If the press does not change the state and the control
supports the accessibility press action, that is tried once more before
reporting failure (macOS). No control: `error: not_found: no play/pause control in {app} …`
(or mute). After pressing, the state is re-read up to three times over about
1.5 s; unchanged is `error: verification_failed: pressed {id} "{label}" but playback is still {state}`.
Success: `{paused|playing|muted|unmuted}: pressed {id} "{label}"; now ` + the state line.

## menu_action

- No `path`: `{app} menus: File, Edit, …` (the Apple menu is never listed or
  reachable; asking for it is `invalid_arguments`).
- A path to a menu or submenu lists its items, one per line:
  `  Title ▸  ⇧⌘W  (checked)  (disabled)`. Titles match ignoring case, runs of
  spaces and a trailing `…` / `...`; a prefix is not a match. An unknown step
  is `not_found` and lists what that level holds.
- A path to an item presses it through accessibility. AppKit updates a menu
  only when it opens, so a background app's enabled marks and shortcuts can be
  stale. The app's windows (titles, minimized, sheets, focus) are compared
  before and after: an item listed as disabled that changed nothing is
  `error: verification_failed: …`; an enabled one that changed nothing
  succeeds with a note (Copy changes nothing visible).
- If the command brought its app to the front and background-only mode is on,
  the previously frontmost app is activated again and the result says so.

press_key sends a background app's Command shortcuts through its menu (see
`Menus.swift`). When the matching item's menu holds another item of the same
title — the app swaps variants in when the menu opens, as Safari does with
Close Window / Close Tab — the shortcut is refused as `unsupported` and
pointed at menu_action, and the same no-op check applies to what it does press.

Known limit: Safari does not load media in a window the user cannot see, so a
background Safari player reports `playback=paused` and cannot be started;
Gecko browsers (Firefox, Zen) and native players can.
