# Reliable application attachments

Created November 11, 2026. Scope: exact-file browser uploads and macOS native file-picker recovery. No job applications, submissions, account changes, deployments, or live browser restarts are part of implementation.

## Existing state and ownership

Preserve the existing dirty working tree. Implement in the shared checkout because current functionality includes unpublished changes. Agents must not reset, overwrite unrelated changes, commit the whole tree, or start further agents.

- Cursor Composer 2.5: direct browser upload, extension tests, browser MCP contracts and platform routing.
- Codex: native picker implementation in new Swift files and focused tests; report integration contract to parent.
- Parent: integrate native tool registration, documentation, build/checks, and final review. Agents own disjoint files where possible; parent waits for browser agent before modifying shared tool definitions.

## 1. Direct browser upload

Add `browser_upload_file` with tab/session, observed file-input reference, and absolute local file path(s). Verify files exist, are readable regular files, and satisfy cardinality before any mutation. Enforce existing site policy and tab ownership. Reject non-file inputs, stale targets, navigation races, unsupported frame targets, and disconnected bridges explicitly.

Use the browser debugging protocol's file-input attachment mechanism, not fabricated File objects or clipboard data. Hidden file inputs need a deliberate discoverable reference; add file-input metadata to snapshots without generally making hidden controls actionable. Recheck the input immediately before attachment. Avoid returning file contents or full local paths unnecessarily.

Verify selected file metadata after attachment and distinguish `selected` from website-level upload completion. Do not claim server acceptance or submission without visible evidence. Support normal change/input behavior and framework-controlled inputs. Return compact structured status/errors with a recoverable next action.

Maintain Swift/Rust tool schema parity and implement both platform routes, or return explicit unsupported behavior where an actual platform constraint applies. Check Chrome and generated Firefox packaging compatibility rather than assuming protocol equivalence.

Tests: valid attachment, missing/unreadable/non-regular files, multiple files on a single-file input, wrong input type, stale reference, wrong session/tab, disconnect, filename verification failure, and no automatic submission. Add a local HTML fixture and optional live smoke test; no real employer forms needed.

## 2. macOS native picker

First establish an observable fixture/reproduction for picker discovery. A generic dialog implementation exists, but this user's missing-picker symptom has not yet been reproduced. Do not claim a root cause or a live fix from static inspection alone.

Add focused discovery for native Open panels, including sheets and separately hosted accessibility processes when observable. Match panels to the requested application/window with defensible evidence; ambiguity must stop action rather than choose an arbitrary system dialog. Return panel identity, owning process, available controls and discovery limits.

Add an explicit choose-file operation for absolute local paths. Validate file readability before touching UI; use observed controls and supported accessibility operations. Where needed, use the picker's Go to Folder flow with bounded waits and fresh references. Preserve foreground work and return `foreground_required` when the route cannot operate safely in the background. Never use global blind keystrokes.

Verify path/selection before Open, then verify the panel closed. Panel closure proves only picker completion; browser-side attachment still needs independent verification. Support cancellation and clear errors for no picker, ambiguous picker, inaccessible view-service content, stale controls, invalid path and timeout.

Tests: pure validation/ownership rules, ambiguous candidates, stale/disappearing panels, cancel/timeout behavior and background restrictions. Add an opt-in native fixture smoke test if feasible. Keep untested live behavior explicitly documented.

## 3. Integration and verification

Expose concise tool descriptions: direct upload first, native picker recovery second. Preserve existing policy and session boundaries. Document supported browser routes, native foreground limits, selection-versus-upload verification and recovery.

Run targeted Node tests, Swift tests/build, schema parity and tool-definition checks; compile Rust where available. Validate generated extension packaging. Diagnose only failures affected by this change; distinguish pre-existing failures. Review changes for wrong-target uploads, path leakage and accidental form submission.

Completion requires implemented routes, meaningful passing automated checks, exact commands/results recorded, and a clear distinction between fixture-tested behavior and real-browser/native validation. Do not replace running binaries, reload extensions, kill broker processes or claim live activation as part of a source-only build.

## Implementation checkpoint

Both routes are implemented and registered (46 tools, schema parity and emitter round-trip passing). Parent review removed duplicate browser change/input event dispatch and tightened macOS browser-upload validation to reject special files. Current checks: 77 extension tests, 3 packaging tests, 51 Swift tests, 5 targeted Rust upload tests passed. Real Chrome attachment and native picker interaction remain unverified; fixtures are provided. Independent Cursor review and any resulting fixes follow this checkpoint.

## Scenario testing follow-up

An isolated Chrome for Testing run reproduced a real CDP failure missed by mocks: DOM.requestNode returned no usable node ID. Attachment now uses the captured remote object ID directly. Real CDP verifies filename, byte size, exactly one input/change event and no submit; hidden upload inputs are now discoverable. The full existing DOM scenario suite passed on retry after one transient Chrome startup failure. Swift suite: 54 tests passed. Live MCP registration and invalid-path refusal passed without app interaction. Added filename-mismatch and duplicate-basename regression cases. Native completion now distinguishes confirmed panel disappearance from inaccessible/unknown state.

Independent Cursor Opus 5.5 review could not start: model excluded from weekly allowance. Awaiting user's model choice before another provider/model run. Live user's native picker remains unverified. No running broker/extension replaced.

## Independent reviews applied

Cursor Grok 4.7 completed both focused upload/picker review and full workflow review. Useful findings were implemented: original-node/snapshot identity, pending-navigation refusal, committed-site policy, host byte metadata, event-time evidence for cleared inputs, uncertainty after attempted attachment, preservation of success across post-state failure, object release, flat-tree hidden-input labeling, native token ambiguity/window scope, inaccessible owner wording and inspectable site policy. Browser ordinary typing also refuses password/code focus. The broader review and remaining form-fill/session projects are in `docs/workflow-review-2026-11-11.md`.

## Final validation checkpoint

After review fixes: 84 extension tests, 55 Swift tests, 5 Rust upload tests, 3 Rust tool/schema tests and 3 extension packaging tests passed. Tool parity (46 tools), emitter round-trip and targeted whitespace checks passed. Real isolated Chrome upload scenarios cover exact filename/size, cleared input, cloned/stale targets, hidden/modal controls, no automatic submit and password/code focus refusal. Existing full DOM suite passed after adapting its test storage stub to snapshot identity persistence. Intermittent Chromium startup failures were followed by successful runs; real user's native picker and running deployment remain unverified. Source was not installed into the running broker or extension.
