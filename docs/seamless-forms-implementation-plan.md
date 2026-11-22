# Efficient application form execution

November 11, 2026. Continue from the upload implementation and Grok workflow review. Preserve the heavily dirty shared tree. No real employer forms, submissions, tracker mutations or live extension/broker replacement.

## Phase 1: form inspection and fill

Add browser_form_snapshot and browser_fill, with identical host schemas and matching Swift/Rust routes. Return compact field metadata: accessible name (labels and aria-labelledby), separate non-secret value, type, required/checked/invalid, options, validation messages and a snapshot identity. Exclude unrelated navigation and coordinates. Never disclose passwords/codes or hidden personal data. Explicitly report unsupported frames/custom widgets rather than silently pretending completeness.

Fill requires the observed snapshot identity and exact node references; refuse stale documents, duplicate indices, navigation, wrong session/tab and policy violations before mutation. Replace independent ordinary values using native setters and normal framework events; support safe native selects and boolean controls where verifiable. Refuse password/code/file/submit controls. Read back values, report only mismatches/errors/new dependent fields, and stop on changed structure or unknown partial outcomes. Never submit. Browser_type remains focus-based legacy; use the new fill contract for normal forms.

Acceptance: eight independent fields in one snapshot/fill with retained values; wrong prefilled name corrected; label/value separation; required and invalid metadata; dependent question stops the batch; secure/file/submit refused; same-name radios/select options validated; stale/cloned targets fail closed; wrong session and iframe explicitly refused. Run actual page scripts in isolated Chrome in addition to mocked dispatch tests. Keep upload tests passing.

## Phase 2: preserve drafts

Add an explicit preserve disposition for an owned tab: remove it from automatic closure, leave it open without navigating/activating, return a durable URL plus disposition, and release ownership so it can be explicitly re-adopted later. Preserve no credentials in checkpoints. Recheck tab/session ownership before transfer. Disconnect cleanup must close ordinary agent tabs, release adopted tabs and leave preserved tabs. Test multiple sessions, wrong-owner preservation, cleanup, reconnect/re-adoption and native broker forwarding. A preserved tab does not promise server-side application-draft persistence.

## Phase 3: frames

Design and implement document/frame-scoped form access with explicit frame identity, fresh document generation, ownership and site policy for both parent and frame. Keep top-level defaults intact. Start with inspectable same-origin frames; report cross-origin/closed-shadow limitations honestly unless the protocol route is implemented and tested. Never substitute coordinate clicks for unsupported frame forms. Cover frame navigation/replacement and denied child origins with isolated fixtures. Upload support must remain explicit per frame, never claim it works based only on form inspection.

## Phase 1 status

Implemented in source only. `browser_form_snapshot` and `browser_fill` are registered (50 tools after all three phases, Swift/Rust schema parity, emitter round-trip). The extension stores a document snapshot id and the original field nodes; fill checks that identity, the committed URL, ownership, and the whole plan before writing. Ordinary text, checkbox, radio, and native select values use the native setter plus input and change events. Password, code, file, submit, and custom controls are refused with no mutation. A new dependent control stops the batch; earlier values stay. Top-level snapshots count frames without reading them and direct the agent to browser_frames; same-origin direct children can be inspected explicitly. The running broker and extension were not reloaded.

Checks recorded with this change: 89 extension dispatch tests; real isolated Chrome form scenarios (eight fields, label/value split, validation, dependent stop, secure/file/submit/custom refusal, radio/select/multiple, disabled, stale/clone/replace, navigation) and the existing upload Chrome suite; 58 Swift tests; 40 Rust browser and tool-schema tests, including form description, fill-shape rejection, the 48-tool count, and readiness forwarding. Tool parity and the emitter round-trip also passed. Startup did not need a retry on the passing runs.

## Completion

Run extension dispatch and real DOM scenarios, Swift tests/build, Rust targeted checks, schema/emitter parity and packaging checks. Obtain independent Cursor Grok review after implementation, apply useful feedback, and rerun affected checks. Update workflow instructions only to match implemented/tested capabilities. Report source versus running deployment and remaining native picker limits separately.

## Integrated review fixes

Cursor Grok completed independent integration review. Parent reproduced the secret autocomplete and asynchronous listener defects in isolated Chrome before fixing them. Autocomplete token lists now protect passwords, codes and card security codes. Fill readback yields a macrotask and awaits its result; microtask/zero-delay timer value reversions and dependent fields stop the batch. This bounded check does not imply arbitrary network work has settled. Nested and all sandboxed frames are refused before creating a child world. Frame-count text points to browser_frames. Real cleanup helper failures and storage warnings propagate through preserve/provider cleanup and host text. Duplicate skill sections were removed. Source remains separate from running deployment.

## Completion checkpoint

All three bounded phases and independent review are complete in source. Final results and runtime limitations: [seamless-forms-results.md](seamless-forms-results.md). 101 extension tests, 19 preservation tests, 59 Swift tests, 38 Rust browser tests, 3 Rust schema tests, packaging/parity checks and real isolated Chrome regression suites passed. Existing live broker and extension were not replaced.
