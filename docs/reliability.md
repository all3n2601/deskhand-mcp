# Reliability and recovery

This document describes the failure boundaries used by the macOS T3 runtime
and the quickest way to diagnose them.

## Ownership model

One T3 provider connection is an **adapter**. All adapters for the signed-in
user multiplex through an owner-only Unix-domain **broker**, which supervises
one native **worker**. JSON-RPC ids are remapped at the broker boundary and
browser session ids are scoped to the adapter, so two providers may use the
same request and session ids without sharing ownership.

Each tool call receives a lifecycle lease from `SessionCoordinator`. Activity
starts when the first call begins and ends when the last overlapping call
finishes. EOF, SIGINT, SIGTERM, cancellation, and provider disconnect all use
the same idempotent cleanup path: restore parked windows, close that owner's
browser sessions, hide the pointer and border, stop the overlay helper, and
release the worker when the broker becomes idle.

The stdio reader remains live while tools execute on a serial worker queue, so
an MCP cancellation is acknowledged immediately without allowing concurrent
desktop mutations. A queued call is skipped; a running call receives a
cancellation token, and its browser ownership is reconciled again after any
non-interruptible OS operation returns. The broker remaps cancellation ids
along with ordinary request ids. An unmapped cancellation is dropped instead
of being allowed to collide with another adapter's internal id, duplicate
active ids from one adapter are rejected, and worker replacement is serialized
when several adapters discover a crash together. Disconnecting an adapter also
cancels all of its queued and running worker requests before ownership cleanup,
so an abandoned call cannot leave the cursor active or block another provider.
Pending requests are tagged with their worker generation, preventing a late EOF
from a crashed worker from clearing calls already assigned to its replacement.

Chrome tabs use renewable ownership leases. Expired agent-created tabs close;
tabs adopted from the user are released in place. Zen's capture border is also
a lease and is removed after capture, on native-host disconnect, on expiry, or
when the extension reconciles state at startup. Both extensions also run a
DOM-level indicator sweep every minute. Chrome removes cursors inactive for 30
seconds and removes glows or favicon badges only from unowned tabs; Zen removes
glows that have no live capture lease. Their extension Options pages expose the
same cleanup on demand, and Chrome also offers an immediate remove-all-cursors
control that deliberately leaves live ownership glows visible.

After a computer sleep or suspended browser interval, Chrome grants one minute
of lease grace before cleanup. This lets the native heartbeat arrive after
wake without mistaking a healthy task for a crashed owner; an owner that does
not renew is swept on the next alarm.

## Health check

Build once, then run:

```sh
cd macos
swift build -c release
./.build/release/deskhand doctor
```

The JSON report covers:

- Accessibility and Screen Recording permissions;
- Chrome bridge connectivity, version, and capabilities;
- Zen bridge connectivity and capabilities;
- native-host manifests and their target commands;
- active Deskhand processes and overlay windows;
- Codex and Claude configuration references; and
- actionable recommendations.

Chrome and Zen health are read through the elected bridge owner, so running
`doctor` as a short-lived peer cannot displace either native-host listener or
produce a false Zen disconnect while the broker worker owns the connection.

An extension/server version mismatch means the unpacked Chrome extension or
the Zen add-on needs to be reloaded or updated. A stale direct worker process means
a provider is still invoking the binary instead of
`scripts/t3-only-deskhand-mcp.sh`.

## Recovery order

1. Run `doctor` and act on its recommendations.
2. Reload the unpacked Chrome extension in `chrome://extensions`.
3. Reload the Zen add-on. The signed add-on survives restarts and updates from a new `.xpi`; a temporary one loaded from `about:debugging#/runtime/this-firefox` has to be loaded again.
4. Confirm every T3 provider MCP entry invokes the guarded wrapper and that no
   ordinary Codex/Claude registration invokes Deskhand directly.
5. Restart T3 only when a permission grant or stale provider process requires
   it. Normal worker crashes and provider reconnects recover without restarting
   T3.

## Qualification commands

```sh
cd macos && swift test && swift build -c release
node scripts/lifecycle-process.test.mjs macos/.build/release/deskhand
node scripts/broker.test.mjs macos/.build/release/deskhand
node scripts/t3-only-wrapper.test.mjs
node scripts/zen-bridge.test.mjs macos/.build/release/deskhand
node --test chrome-extension/background.test.mjs
node --test firefox-extension/background.test.mjs
node scripts/snapshot-cleanup.test.mjs
node scripts/build-extension.test.mjs
node scripts/check-tool-parity.mjs
node scripts/tool-defs.mjs --check
cd windows-linux && cargo test --locked
```

The lifecycle harness covers stdin EOF, SIGINT, SIGTERM, and cancellation of an
active request. The broker harness covers concurrent adapters, colliding
numeric and string ids, cancellation-id routing, cross-adapter cancellation
isolation, duplicate-id rejection, isolated browser sessions, native-worker
crash/restart, cancellation of work abandoned by a disconnected provider, and
idle broker shutdown.
The Zen bridge harness verifies that peer diagnostics route through the elected
owner and that repeated native-host replacement leaves the newest connection
alive.
The wrapper harness proves outside-T3 rejection plus environment and ancestor
acceptance. Swift unit tests cover overlapping calls, queued/running
cancellation, disconnect, terminal shutdown, no-reaction settling, delayed
reaction, and settle timeout. Chrome tests cover crash expiry, renewal, startup
reconciliation, sleep/wake grace, stale-indicator cleanup, live-lease
preservation, manual remove-all-cursors, and rejection of cleanup requests from
ordinary web pages. Zen tests cover periodic/manual stale cleanup and live
capture-lease preservation.
