import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import Foundation
import ScreenCaptureKit

// Swift 6: Result's Failure must be Error. Keep stringly failures for MCP replies.
extension String: @retroactive Error {}

// deskhand — a macOS deskhand MCP server built on the Accessibility API.
//
// Design notes:
//  * Speaks newline-delimited JSON-RPC over stdio (MCP stdio transport).
//  * Uses AXUIElement directly, never AppleScript/System Events. AppleScript would
//    require a per-target-app kTCCServiceAppleEvents grant that macOS frequently
//    refuses to prompt for; AX needs only Accessibility.
//  * Ships as a bare executable so it runs as a child of the host app and inherits
//    the host's TCC grants. A separate .app bundle would get its own TCC identity
//    and require its own permissions. The agent-cursor overlay is the exception:
//    it is a minimal LSUIElement .app (no Accessibility needed) launched via
//    NSWorkspace — a bare Process child never gets a real window.

let cliArguments = Identity.bootstrap(CommandLine.arguments)
let cliMode = cliArguments.count > 1 ? cliArguments[1] : nil

if cliMode == "broker-adapter" { BrokerAdapter.run() }
if cliMode == "broker-daemon" { BrokerDaemon.run() }
if cliMode == "broker-worker" { BrokerWorker.attach() }

// Chrome launches this same binary as its native messaging host; in that mode
// it is a relay, not an MCP server.
if cliArguments.contains("native-host") { NativeHost.run() }
// Zen launches a separate relay so its Firefox extension never replaces the
// Chrome extension's bridge connection.
if cliArguments.contains("zen-native-host") { ZenCaptureNativeHost.run() }
// Register this binary with Chrome for the current identity.
if cliMode == "install-native-host" { NativeHostInstaller.run(Array(cliArguments.dropFirst(2))) }
// Print the resolved identity (paths, names) as JSON, for embedders to check.
if cliMode == "identity" {
    if let data = try? JSONSerialization.data(
        withJSONObject: Identity.current.describe(),
        options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]),
        let text = String(data: data, encoding: .utf8)
    {
        print(text)
    }
    exit(0)
}
// Computer History background recorder (Skysight-style interaction events).
if cliArguments.contains("computer-history") {
    let args = cliArguments
    if let flag = args.firstIndex(of: "--root"), args.index(after: flag) < args.endIndex {
        ComputerHistoryDaemon.run(root: args[args.index(after: flag)])
    }
    if let root = Identity.current.historyDirectory { ComputerHistoryDaemon.run(root: root) }
    fputs("deskhand: computer-history requires --root <dir> (or a historyDir in the profile)\n", stderr)
    exit(2)
}
// Ask macOS for the permissions Computer Use needs, from inside the app bundle
// so TCC records them against the app rather than whatever spawned us.
//
// This exists because a TCC row can outlive the signature it was granted to:
// after a re-sign, System Settings still shows the app enabled while tccd logs
// "Failed to match existing code requirement" and every AX call is refused.
// Prompting re-creates the row against the signature running now.
if cliArguments.contains("request-permissions") {
    _ = NSApplication.shared
    NSApp.setActivationPolicy(.accessory)
    let prompted = AXIsProcessTrustedWithOptions(
        [kAXTrustedCheckOptionPrompt.takeUnretainedValue(): true] as CFDictionary
    )
    // Screen Recording has no prompt API; macOS only lists an app once it has
    // actually attempted a capture, so attempt one.
    let screen = CGPreflightScreenCaptureAccess()
    if !screen { _ = CGRequestScreenCaptureAccess() }
    let payload: [String: Any] = [
        "accessibility": prompted,
        "screenRecording": CGPreflightScreenCaptureAccess(),
    ]
    if let data = try? JSONSerialization.data(withJSONObject: payload),
       let text = String(data: data, encoding: .utf8) {
        print(text)
    }
    exit(prompted ? 0 : 1)
}

// The agent pointer is a separate LSUIElement .app (see AgentCursor.swift)
// launched via NSWorkspace with `--socket <path>` for move/hide commands.
if cliArguments.contains("cursor-overlay") {
    let args = cliArguments
    if let flag = args.firstIndex(of: "--socket"), args.index(after: flag) < args.endIndex {
        AgentCursorOverlay.run(socketPath: args[args.index(after: flag)])
    }
    fputs("deskhand: cursor-overlay requires --socket <path>\n", stderr)
    exit(2)
}

BrowserBridge.shared.start()
if cliMode == "doctor" { DeskhandDoctor.printReport() }
let sessionCoordinator = SessionCoordinator(effects: DeskhandSessionLifecycleEffects())
private let toolCallQueue = DispatchQueue(
    label: "dev.deskhand.tool-calls",
    qos: .userInitiated)
private let pendingToolCallsLock = NSLock()
private var pendingToolCalls: [String: (ticket: MCPCallTicket, lease: SessionLease)] = [:]

private func requestKey(_ id: Any) -> String? {
    guard JSONSerialization.isValidJSONObject([id]),
          let data = try? JSONSerialization.data(withJSONObject: [id])
    else { return nil }
    return String(data: data, encoding: .utf8)
}

private func registerPendingToolCall(
    key: String,
    ticket: MCPCallTicket,
    lease: SessionLease
) -> Bool {
    pendingToolCallsLock.lock()
    defer { pendingToolCallsLock.unlock() }
    guard pendingToolCalls[key] == nil else { return false }
    pendingToolCalls[key] = (ticket, lease)
    return true
}

private func pendingToolCall(key: String) -> (ticket: MCPCallTicket, lease: SessionLease)? {
    pendingToolCallsLock.lock()
    defer { pendingToolCallsLock.unlock() }
    return pendingToolCalls[key]
}

private func removePendingToolCall(key: String, ticket: MCPCallTicket) {
    pendingToolCallsLock.lock()
    if pendingToolCalls[key]?.ticket === ticket { pendingToolCalls.removeValue(forKey: key) }
    pendingToolCallsLock.unlock()
}

/// Best-effort: drop the agent Chrome tab group when this MCP process is going
/// away so aborted / unfinished Computer Use turns do not leave an empty
/// "Deskhand" group in the user's tab strip.
func cleanupAgentBrowserTabsOnExit() {
    sessionCoordinator.disconnect(clientID: mcpBrowserClientId)
}

/// SIGTERM/SIGINT often arrive before stdin EOF when the host tears down the
/// MCP child. Handle them on a Dispatch queue (not a raw signal handler) so we
/// can still talk to the Chrome bridge.
var exitCleanupSignalSources: [DispatchSourceSignal] = []
func installExitCleanupSignals() {
    for sig in [SIGTERM, SIGINT] as [Int32] {
        signal(sig, SIG_IGN)
        let source = DispatchSource.makeSignalSource(signal: sig, queue: .global(qos: .userInitiated))
        source.setEventHandler {
            sessionCoordinator.shutdown(reason: .signal)
            exit(0)
        }
        source.resume()
        exitCleanupSignalSources.append(source)
    }
}
installExitCleanupSignals()

// ScreenCaptureKit talks to the window server, which asserts (did_initialize)
// unless the process has been initialised as a GUI app. `.accessory` keeps it
// out of the Dock and app switcher while still allowing the cursor overlay
// panel; `.prohibited` would forbid windows entirely.
_ = NSApplication.shared
NSApp.setActivationPolicy(.accessory)

setvbuf(stdout, nil, _IOLBF, 0)

// The JSON-RPC loop blocks on readLine, so it cannot own the main thread: AppKit
// needs the main run loop to draw the overlay. Requests are handled on a
// background queue and UI work hops back to main.
func runJSONRPCLoop() {
while let line = readLine(strippingNewline: true) {
    if line.trimmingCharacters(in: CharacterSet.whitespaces).isEmpty { continue }
    let parsed: Any
    do {
        parsed = try JSONSerialization.jsonObject(with: Data(line.utf8))
    } catch {
        // Same reply as the Rust server: a client that sent garbage should
        // hear about it rather than wait forever on a request it thinks is live.
        fputs("deskhand: malformed JSON: \(error.localizedDescription)\n", stderr)
        respondError(id: NSNull(), code: -32700, message: "Parse error: \(error.localizedDescription)")
        continue
    }
    guard let msg = parsed as? [String: Any], let method = msg["method"] as? String else {
        // Valid JSON that is not a request. Answer only when there is an id to
        // answer to (or no way to tell), never a notification.
        let id = (parsed as? [String: Any])?["id"]
        if (parsed as? [String: Any]) == nil || id != nil {
            respondError(id: id ?? NSNull(), code: -32600, message: "Invalid Request: expected a JSON-RPC object with a method")
        }
        continue
    }

    let id = msg["id"]
    let params = msg["params"] as? [String: Any] ?? [:]
    let era: ProtocolEra
    switch classifyRequest(method, params) {
    case .failure(let refusal):
        if id != nil {
            respondError(id: id ?? NSNull(), code: refusal.code, message: refusal.message, data: refusal.data)
        }
        continue
    case .success(let classified):
        era = classified
    }
    let serverInfo: [String: Any] = [
        "name": "mt-desktop",
        "title": "Deskhand",
        "version": serverVersion,
        "websiteUrl": "https://github.com/all3n2601/deskhand-mcp",
    ]
    let modern = { if case .modern = era { return true }; return false }()
    func answer(_ result: [String: Any]) {
        respond(
            id: id ?? NSNull(),
            result: modern ? completeModernResult(result, serverInfo: serverInfo) : result)
    }

    switch method {
    case "initialize":
        answer([
            "protocolVersion": negotiatedProtocolVersion(params),
            "capabilities": ["tools": ["listChanged": false]],
            "serverInfo": serverInfo,
            "instructions": serverInstructions,
        ])

    case "server/discover":
        answer(cacheableResult([
            "supportedVersions": supportedProtocolVersions,
            "capabilities": ["tools": ["listChanged": false]],
            "instructions": serverInstructions,
        ]))

    case "tools/list":
        let listed: [String: Any] = ["tools": advertisedToolDefs()]
        answer(modern ? cacheableResult(listed) : listed)

    case "tools/call":
        // Pointer fade is keyed to Computer Use tool traffic: stay up while
        // tools are in flight / chained, fade once the task stops calling.
        do {
            guard let id else { break }
            guard let key = requestKey(id) else {
                respondError(id: id, code: -32600, message: "Invalid Request: unsupported request id")
                break
            }
            let params = msg["params"] as? [String: Any] ?? [:]
            guard let name = params["name"] as? String else {
                respondError(id: id, code: -32602, message: "missing tool name")
                break
            }
            let args = params["arguments"] as? [String: Any] ?? [:]
            let context = SessionContext(
                clientID: mcpBrowserClientId,
                sessionID: args["session_id"] as? String)
            guard case .success(let lease) = sessionCoordinator.startCall(context) else {
                respondError(id: id, code: -32603, message: "Deskhand is shutting down")
                break
            }
            let ticket = MCPCallTicket()
            guard registerPendingToolCall(key: key, ticket: ticket, lease: lease) else {
                sessionCoordinator.finishCall(lease, outcome: .failure)
                respondError(id: id, code: -32600, message: "Invalid Request: request id is already active")
                break
            }
            toolCallQueue.async {
                guard ticket.begin() else {
                    removePendingToolCall(key: key, ticket: ticket)
                    return
                }
                let cancelled = { ticket.isCancellationRequested }
                let result = name == "run_steps"
                    ? runSteps(args, isCancelled: cancelled)
                    : callTool(name, args, isCancelled: cancelled)
                let wasCancelled = ticket.complete()
                removePendingToolCall(key: key, ticket: ticket)
                if wasCancelled {
                    sessionCoordinator.reconcileCancelledCall(lease)
                    return
                }
                sessionCoordinator.finishCall(
                    lease,
                    outcome: result["isError"] as? Bool == true ? .failure : .success)
                respond(id: id, result: modern ? completeModernResult(result, serverInfo: serverInfo) : result)
            }
        }

    case "ping":
        answer([:])

    case "notifications/cancelled":
        let params = msg["params"] as? [String: Any] ?? [:]
        if let requestID = params["requestId"],
           let key = requestKey(requestID),
           let pending = pendingToolCall(key: key),
           pending.ticket.requestCancellation()
        {
            // Acknowledge promptly even when the underlying OS operation cannot
            // be interrupted. The serial worker reconciles late browser state.
            sessionCoordinator.cancel(pending.lease)
            respondError(id: requestID, code: -32800, message: "Request cancelled")
        }
        // Host aborted the turn — drop the pointer immediately.
        AgentCursor.shared.hide()

    default:
        // Notifications carry no id and require no reply.
        if let id { respondError(id: id, code: -32601, message: "method not found: \(method)") }
    }
}
    // stdin closed: the client is gone, so the process should follow.
    sessionCoordinator.shutdown(reason: .stdinEOF)
    exit(0)
}

// A dedicated thread: the loop blocks on stdin for the life of the process.
spawnBlockingThread("mcp.stdin") { runJSONRPCLoop() }
NSApp.run()
