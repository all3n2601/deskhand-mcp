# browser_fill for ARIA comboboxes (design)

Short design for the second slice of workflow-review item 3. Approved choices are marked **chosen**; the rest are my calls.

## Why

`browser_fill` refuses custom dropdowns ("custom control"): `role=combobox` elements such as a School picker or a React-Select. Those are the controls that still force an agent back to fragile click-and-type sequences on application forms. Goal: fill them by option text, verified, without submitting and without guessing.

## Goals

- `browser_fill` accepts `{index, value: "<option text>"}` for an ARIA combobox and reports it retained or not.
- Both shapes: select-only (a `div`/`button` with `role=combobox` that opens a listbox) and editable (an `input` with `role=combobox` that filters as you type). **chosen**
- Refuse before changing the page when the option is missing or ambiguous, and return the visible option texts so the agent can retry.

## Non-goals and anti-goals

- No new tool; no schema change. **chosen** (`browser_form_options` rejected: extra tool in both servers and one more call per field.)
- Not `listbox` alone, `spinbutton`, `contenteditable` or date pickers.
- Never pick "whatever the page highlights" (type-then-Enter rejected: wrong silently).
- No fuzzy matching. A wrong option is worse than a refusal.

## Approaches considered

1. **Fill by option text (chosen).** Open the popup with real input, match the option's text exactly, click it, read back.
2. New `browser_form_options` tool, then fill by option id. More surface, better for huge async lists. Can come later.
3. Type then Enter. Simple, unverifiable.

## Design

**Snapshot.** An element with `role=combobox` that is not disabled or read-only becomes `type: "combobox"`, with `value` (shown text, at most 200 characters) and `editable` (true for input/textarea). It no longer says "custom control". Everything else with a custom role stays unsupported.

**Plan check (before anything changes).** The value must be a non-empty string. In a browser without real-input support the combobox is refused as before.

**Apply** (Chrome extension, using the CDP transport):

1. Scroll the combobox into view and take its centre.
2. Select-only: real click to open. Editable: real click to focus, select the existing text, insert the wanted text so the list filters.
3. Wait up to 2 seconds for visible options. The popup is found through `aria-controls`/`aria-owns`, else a newly visible `role=listbox` (portals render at the end of `body`). Options are `role=option`, not `aria-disabled`.
4. Match the option whose whitespace-normalized text equals the wanted text, ignoring case. Zero or several matches: press Escape, return `stopped` with the option texts (first 40) and the field's original value, and for an editable combobox say that the typed filter text may remain.
5. Real click on the option's centre. Wait up to 1 second for the popup to close.
6. Read back: the shown value must equal the option text (normalized) or the option must report `aria-selected=true`. Otherwise `value not retained`, with expected and observed.

Dispatching nothing but trusted mouse and key events (plus `Input.insertText` for filtering) keeps React-style widgets working and never presses Enter or submits.

**Zen.** `transport.trustedInput` is true only for the Chrome transport. Without it the snapshot marks comboboxes unsupported ("needs real browser input") and the plan check refuses them. **chosen** (Chrome first.) The Zen page scripts are regenerated from the Chrome source as usual.

**Text.** Swift and Rust snapshot text prints `combobox` fields like others, with `editable` noted. No tool description change; the SKILL.md line is updated.

## Tests

Real Chrome (`snapshot-dom.test.mjs --suite forms`) against fixture widgets: a select-only combobox whose listbox is a portal, and an editable one that filters after a delay. Cases: snapshot shape; fill by text retained with exactly one change per control and no submit; missing and ambiguous option refuse with the option list and unchanged value; disabled option is not matched; readback mismatch is reported; Zen transport refuses.

## Left to the builder

Exact popup-discovery heuristics beyond `aria-controls`/`aria-owns` and visible-new-listbox; wait granularity; the field name used for the 200-character cap.
