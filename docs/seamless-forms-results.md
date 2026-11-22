# Efficient form workflow: implementation results

November 11, 2026. Source implementation, scenario testing and independent Cursor Grok 4.7 review completed. Existing user changes were preserved. No commits, employer applications, live tracker changes, active browser-profile changes or running extension/broker replacement.

## Available in the updated source

- `browser_form_snapshot`: compact accessible names separate from ordinary values; required/checked/invalid/options/validation metadata; secret values omitted. Returns snapshot_id and form-specific field indices.
- `browser_fill`: prevalidate the whole independent-field plan, replace supported text/checkbox/radio/native-select values, dispatch normal events, yield to the next macrotask, then verify readback and structural changes. Stop partial batches without rollback/replay. Secrets, files, submit controls and custom widgets are refused. Arbitrary delayed network work is not implied settled by the bounded check.
- `browser_preserve_tab`: strictly persist and verify an independent release marker before transferring ownership. Keep the open tab across ordinary session/provider cleanup and stale-state restore; re-adopt explicitly to resume. Browser-session tab handle and redacted resume URL are not server-side draft saving or browser-crash recovery. Read/cleanup failures are disclosed rather than silently destroying the tab.
- `browser_frames` plus optional frame_id on form snapshot/fill: direct inspectable same-origin child forms, including srcdoc, with parent/child document, loader and element identity checks. Sibling/top-level snapshots cannot cross scopes. Nested, all sandboxed, cross-origin, opaque and closed-shadow frames remain unsupported. Frame uploads are unsupported.

## Independent review fixes

Reproduced both high-priority defects before fixing: compound autocomplete secret fields were exposed, and asynchronous dependent-field/value changes were missed. Secret autocomplete lists now protect current/new passwords, verification codes and card security codes in form snapshots, general snapshots and ordinary typing. Readback now awaits a page macrotask; microtask and zero-delay timer regressions stop correctly.

Other fixes: nested/sandboxed frames refuse before isolated-world creation; top-level frame-count text points to browser_frames; production debugger/cursor/indicator cleanup failures return warnings; provider and host cleanup formatting retains warnings; duplicated skills were deduplicated. Pending top-level form navigation is refused before reading field values.

## Validation

- 101 extension dispatch/lifecycle tests passed.
- 19 draft-preservation core tests passed.
- 59 Swift tests passed.
- 38 Rust browser tests and 3 Rust tool/schema tests passed.
- 3 extension packaging tests passed.
- Tool parity and emitter round-trip passed: 50 matching tools.
- Real isolated Chrome: full existing DOM/forms/frame suite, upload suite, compound-secret suite and asynchronous-listener suite passed. Covers eight independent field replacements, partial outcomes, cloned/stale nodes, no submit, exact upload metadata, input-clearing listeners, explicit frame refusals, child navigation/replacement and secret-field safeguards.
- Isolated broker lifecycle tests passed, including provider-scoped preserve forwarding, restart, cancellation and disconnect cleanup behavior. These use a test support directory rather than the running user broker.

## Running installation and remaining limits

November 11, 2026, later the same day: the release binary was rebuilt and the unpacked Chrome extension was reloaded. `browser_list_tabs` reached Chrome, and `browser_form_snapshot` was handled by the extension. Chrome and Zen cannot start the binary from the project folder on the Desktop; their native-host wrappers run a copy at `~/Library/Application Support/computer-use/deskhand`. A later rebuild of `macos/.build/release` does not update that copy until `install-native-host --binary` is pointed at a fresh copy in Application Support. The user's specific missing macOS picker remains unreproduced; native recovery still refuses inaccessible/unattributable panels or missing exact selected-file evidence. Custom widgets, nested/cross-origin frames and frame uploads require later work rather than coordinate fallbacks.
