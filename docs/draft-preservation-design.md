# Explicit draft-tab preservation

Design only, November 11, 2026. Based on the current extension ownership/lease code, broker session rewriting and cleanup tests. No UI or tests were run for this design; no code files changed.

## Minimal contract

Add `browser_preserve_tab` (extension command `preserve_tab`) with `tab_id` and the existing optional `session_id`. It accepts only a tab owned by that exact client/session. It releases control of either an agent-created or adopted tab while keeping the page open, without reload, navigation, activation, form submission or server-side draft-save claims.

Success returns a compact record:

```json
{
  "status": "preserved",
  "tabId": 123,
  "disposition": "released_to_user",
  "resumeUrl": "https://careers.example/apply/456",
  "windowId": 7,
  "adoptedBeforePreserve": false,
  "ownershipReleased": true,
  "cleanupWarnings": [],
  "pageDraftSaved": "unverified"
}
```

`resumeUrl` strips query and fragment to avoid saving credential-bearing URLs in checkpoint records. The live tab is untouched and still has its original full URL. Return explicit `resumeUrlRedacted: true` when stripping occurs; reopening the stripped URL is not claimed to restore the form. `tabId` is a browser-session handle, not a durable cross-restart identifier. A checkpoint must identify the requisition/stage independently.

Preservation is a terminal ownership transfer, not an extra state in the original session's owned set. Any later mutation by that session fails ownership checks. Resume by `browser_list_tabs(all=true)` followed by explicit `browser_use_tab` in the new session. Existing adoption then makes it a user-owned tab: later cleanup releases rather than closes it. Never automatically re-adopt from a URL match or recreate the form from `resumeUrl`.

Do not overload `browser_close_tab`, whose intent is destructive. Keep `browser_release_tab`'s adopted-only restriction for backward compatibility. A named preserve operation makes agent-created draft retention intentional.

## Existing implementation seams

- `chrome-extension/background.js`: add `preserveTab` next to `releaseTab` (currently around lines 573–590), register `handlers.preserve_tab` next to `release_tab`, and retain `assertOwned` at entry and after any async preflight.
- Reuse `hideCursor`, `detachTab`, `unmarkTab`, `forgetTab` and `persistOwnedState` where appropriate. `forgetTab` removes `state.tabs`, `state.adopted`, `tabOwner` and debugger bookkeeping.
- Delete `agentInputAt` for the released tab, so a later popup cannot be attributed to old agent input. `claimChildTab` already refuses an opener without a matching current owner, but clearing is clearer and limits stale state.
- For agent-created tabs only, ungroup only if `tab.groupId` still equals that client's recorded group. Adopted user tabs must keep the user's original grouping. Do not remove tabs from some other user-created group.
- Reset a client's empty group bookkeeping when no owned tabs remain. Preserve other sessions' groups/tabs.
- `macos/Sources/main.swift`: add `toolBrowserPreserveTab`, dispatch and schema. Forward through `browserSessionCall("preserve_tab",...)`; format the result truthfully. This operation does not need a screenshot or post-state full snapshot.
- `windows-linux/src/browser.rs`: normal `browser_` forwarding can carry the new command; add compact result formatting. Add identical schema in `windows-linux/src/tools.rs` using the existing schema rewrite helper.
- `macos/Sources/Broker.swift`: no special preservation list is required. `rewriteSessions` already scopes every `browser_` operation (including `run_steps`). `disconnect` and `cleanup(session:)` can keep sending `browser_close_all_tabs`: the preserved tab has already left the owned set. Add tests that prove this rather than adding exemptions by provider name.

## Persistence is correctness, not best effort

Current `persistOwnedState` catches storage errors. Merely calling `forgetTab` and then this helper is insufficient: a service-worker restart can restore stale `ownedState` and close the supposedly preserved draft. A truthful preserved result requires a durable ownership-release marker before returning.

Recommended small solution: per-tab session-storage tombstones, e.g. `preservedTab:<tabId>`, independent of `OWNED_STATE_KEY`.

1. Inspect the exact owned tab/session and capture metadata. Do not mutate page content.
2. Write a release tombstone containing browser tab ID, window ID, origin/path and a unique preservation ID. Read it back and verify that ID. Use a **strict** helper that propagates storage failures rather than `persistOwnedState`'s best-effort behavior. Per-tab keys avoid map-write races across sessions.
3. In the same per-client command queue, remove ownership in memory, remove stale input bookkeeping, and save normal owned state. Do not await decorative cleanup before the release marker is written.
4. Detach debugger and remove cursor/glow/favicon; ungroup an agent-created tab only from its known agent group. Collect truthful cleanup warnings rather than lose the successful preservation result if a cosmetic cleanup fails.
5. Re-read the tab to establish that it still exists and was not navigated/activated by the tool. If the tab disappeared, return `tab_gone` rather than `preserved`. If a post-read fails, preserve the durable marker and return `preservation_unverified` without inviting a destructive retry.

`restoreOwnedState` must skip any tab with a matching tombstone even if `OWNED_STATE_KEY` still lists it. `closeOwnedTabs` must check the marker before closing as well (including captured ID lists), remove stale ownership and leave the tab open. This covers a worker crash between steps 2 and 3. Tombstones must not be interpreted as retained agent ownership.

An explicit successful `adoptTab` may remove the tombstone only after the tab has been recorded durably as **adopted**, not agent-created. This permits safe re-adoption and avoids a crash window that restores an auto-close entry. Alternatively retain the marker permanently for that tab's lifetime and let it conservatively force release-on-cleanup; explicit `close_tab` after adoption already releases user tabs. `chrome.tabs.onRemoved` can remove the marker; IDs plus `storage.session` must never be assumed valid across a whole browser restart. Restricted storage/restore failures must fail closed on potential draft destruction, not promise persistence.

A broader alternative is a global, strict ownership transaction queue around all mutations/persist operations, but this touches `openTab`, `adoptTab`, `claimChildTab`, cleanup and restore. The independent per-tab release marker is smaller and less likely to disturb Phase 1.

## Policy, ownership and failure rules

- Wrong session, wrong owner or unknown tab: fail before mutation. No creation of a preservation marker for an unowned tab.
- A tab on a now-blocked origin may still be released safely. Releasing control should not require reading DOM or bypassing site policy; do not block handoff merely because content access is denied. Capture only the browser's tab metadata needed for handoff, with URL redaction.
- Pending navigation: preserving the handle is still safe, but report that the URL/checkpoint may change. Never claim a stable application state from a loading tab.
- A retained page is not evidence that the employer persisted a draft. Server session expiry, browser crashes and external user actions remain outside this contract.
- Preserve successful ownership transfer even if badge cleanup or post-state inspection fails. Return warnings with a resume action, not a generic failed command that encourages recreation or duplicate submissions.

## Required tests

Extension dispatch/lifecycle tests in `chrome-extension/background.test.mjs`:

1. Agent-created tab preserved, `close_all_tabs` closes a sibling ordinary tab and leaves the preserved one open.
2. Adopted tab preserved without regrouping, navigation or activation; debugger detach and indicator cleanup attempted.
3. Wrong session/peer owner cannot preserve, and writes no tombstone.
4. Old owner cannot snapshot/type/click after preserve. A new owner explicitly adopts it and sees `adopted: true`; cleanup releases it.
5. Provider process cleanup (`close_client_tabs`), lease expiry and startup reconciliation all leave a preserved tab open.
6. Restart simulation with stale ownedState **plus** release tombstone skips the stale auto-close entry.
7. Storage set/get failure does not return `preserved`; no path claims durable release merely because in-memory removal succeeded.
8. Crash checkpoints: marker persisted before in-memory removal; ordinary ownership persistence fails after marker success; explicit re-adoption crashes midway. Every outcome leaves the draft open.
9. Preserving one session's last tab clears only its agent-group bookkeeping; other sessions survive. An adopted user-group tab stays grouped.
10. Tab closes during cleanup/post-read: status is `tab_gone` or unverified, not preserved.
11. Query/fragment redaction in checkpoint metadata; no password/code/form field values are returned or stored.
12. Cosmetic cleanup failure preserves the transfer result with warnings. Detach helpers currently swallow failures, so expose a boolean/warning if the new contract reports whether detachment was verified.

Broker tests (`scripts/broker.test.mjs`): verify `browser_preserve_tab` passes a provider-scoped `session_id`, including inside `run_steps`; disconnect still calls cleanup for that scoped session. Existing tests currently validate session isolation and cleanup issuance, not a real Chrome tab, so do not describe them as a live preservation test.

Run schema/emitter parity, packaging tests, Swift build/tests and Rust targeted formatting/schema tests. An isolated Chrome extension fixture can establish open-tab survival, but no employer site or existing user tab should be used for acceptance testing.
