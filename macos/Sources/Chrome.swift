import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import Foundation
import ScreenCaptureKit

// MARK: - Chrome agent window
//
// The agent gets its own Chrome window and only ever drives tabs inside it, so
// the user can keep browsing their own tabs undisturbed. Tab management goes
// through Chrome's scripting interface (the same surface a browser extension
// would use); page interaction stays on the AX + SkyLight path, addressed to the
// agent window's id, so it never touches the user's window.

/// A script result. `Result` is not used because its failure type must conform
/// to `Error`, and these are human-readable messages headed straight into a
/// tool response.
enum ScriptOutcome {
    case success(String)
    case failure(String)
}

enum WindowOutcome {
    case success(Int)
    case failure(String)
}

enum Chrome {
    /// Persisted so a restarted server reattaches to the same window instead of
    /// stranding it and opening another. MCP servers are spawned per session;
    /// the browser window outlives them.
    static let stateURL: URL = {
        let dir = Identity.current.supportDirectory
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir.appendingPathComponent("agent-window")
    }()

    private static var cachedWindowID: Int?
    private static var cachedChromePid: pid_t?
    /// Process start time for `cachedChromePid` — PIDs alone are reusable after relaunch.
    private static var cachedChromeLaunch: TimeInterval?
    /// CGWindowID from `_AXUIElementGetWindow`. Scripting ids and AX elements share
    /// no handle; frame matching alone fails when Chrome stacks maximized windows
    /// on the same display (identical origins and sizes → tied). This id is how
    /// the agent window is reattached unambiguously after create.
    private static var cachedAXWindowID: UInt32?
    private static var didLoadState = false

    private static func chromePid() -> pid_t? {
        NSWorkspace.shared.runningApplications
            .first(where: { $0.bundleIdentifier == "com.google.Chrome" })?
            .processIdentifier
    }

    private static func chromeApp(pid: pid_t) -> NSRunningApplication? {
        NSWorkspace.shared.runningApplications.first {
            $0.processIdentifier == pid && $0.bundleIdentifier == "com.google.Chrome"
        }
    }

    private static func launchInterval(for app: NSRunningApplication) -> TimeInterval? {
        app.launchDate?.timeIntervalSince1970
    }

    private static func loadState() {
        guard !didLoadState else { return }
        didLoadState = true
        guard
            let data = try? Data(contentsOf: stateURL),
            let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            let windowId = object["windowId"] as? Int,
            let chromePid = object["chromePid"] as? Int,
            chromePid >= Int(pid_t.min), chromePid <= Int(pid_t.max)
        else {
            // Legacy plain-integer files from older builds are intentionally
            // discarded: a reused window id after Chrome restart is unsafe.
            // Out-of-range chromePid would trap on pid_t conversion.
            try? FileManager.default.removeItem(at: stateURL)
            cachedWindowID = nil
            cachedChromePid = nil
            cachedChromeLaunch = nil
            cachedAXWindowID = nil
            return
        }
        cachedWindowID = windowId
        cachedChromePid = pid_t(chromePid)
        cachedChromeLaunch = object["chromeLaunch"] as? TimeInterval
        if let axId = object["axWindowId"] as? Int, axId > 0, axId <= Int(UInt32.max) {
            cachedAXWindowID = UInt32(axId)
        } else {
            cachedAXWindowID = nil
        }
    }

    private static func persistState() {
        guard let windowId = cachedWindowID, let chromePid = cachedChromePid else {
            try? FileManager.default.removeItem(at: stateURL)
            return
        }
        var payload: [String: Any] = ["windowId": windowId, "chromePid": Int(chromePid)]
        if let launch = cachedChromeLaunch {
            payload["chromeLaunch"] = launch
        }
        if let axWindowId = cachedAXWindowID {
            payload["axWindowId"] = Int(axWindowId)
        }
        guard let data = try? JSONSerialization.data(withJSONObject: payload) else { return }
        try? data.write(to: stateURL, options: .atomic)
    }

    static var agentWindowID: Int? {
        get {
            withStateLock {
                loadState()
                return cachedWindowID
            }
        }
        set {
            withStateLock {
                didLoadState = true
                cachedWindowID = newValue
                if let id = newValue {
                    // Prefer the Chrome process that owns this window, not the first
                    // com.google.Chrome in the process list (multi-instance safe).
                    if let match = resolveAXWindow(scriptingID: id) {
                        cachedChromePid = match.pid
                        cachedAXWindowID = match.cgWindowID
                        if let app = chromeApp(pid: match.pid) {
                            cachedChromeLaunch = launchInterval(for: app)
                        } else {
                            cachedChromeLaunch = nil
                        }
                    } else {
                        cachedChromePid = nil
                        cachedChromeLaunch = nil
                        cachedAXWindowID = nil
                    }
                } else {
                    cachedChromePid = nil
                    cachedChromeLaunch = nil
                    cachedAXWindowID = nil
                }
                persistState()
            }
        }
    }

    private static func clearAgentWindowState() {
        cachedWindowID = nil
        cachedChromePid = nil
        cachedChromeLaunch = nil
        cachedAXWindowID = nil
        try? FileManager.default.removeItem(at: stateURL)
    }

    /// The stored id, or nil if that window (or this Chrome instance) is gone.
    /// Caller must hold the agent-window state lock.
    private static func liveAgentWindowIDLocked() -> Int? {
        loadState()
        guard let id = cachedWindowID else { return nil }
        guard let expectedPid = cachedChromePid, let app = chromeApp(pid: expectedPid) else {
            clearAgentWindowState()
            return nil
        }
        guard let expectedLaunch = cachedChromeLaunch,
              let liveLaunch = launchInterval(for: app),
              abs(expectedLaunch - liveLaunch) <= 0.5
        else {
            clearAgentWindowState()
            return nil
        }
        guard windowExists(id) else {
            clearAgentWindowState()
            return nil
        }
        if let match = resolveAXWindow(scriptingID: id, pid: expectedPid) {
            cachedChromePid = match.pid
            cachedAXWindowID = match.cgWindowID
            cachedChromeLaunch = launchInterval(for: app)
            return id
        }
        // AX can miss briefly while AppleScript still sees the window — keep it
        // so Computer Use does not drop ownership and spawn orphans on retry.
        return id
    }

    /// The stored id, or nil if that window (or this Chrome instance) is gone.
    static func liveAgentWindowID() -> Int? {
        withStateLock { liveAgentWindowIDLocked() }
    }

    /// NSAppleScript is not thread-safe and the JSON-RPC loop runs off-main.
    static func run(_ source: String) -> ScriptOutcome {
        var result: ScriptOutcome = .failure("script did not run")
        let work = {
            guard let script = NSAppleScript(source: source) else {
                result = .failure("could not compile script")
                return
            }
            var error: NSDictionary?
            let value = script.executeAndReturnError(&error)
            if let error {
                result = .failure((error[NSAppleScript.errorMessage] as? String) ?? "\(error)")
            } else {
                result = .success(value.stringValue ?? "")
            }
        }
        if Thread.isMainThread { work() } else { DispatchQueue.main.sync(execute: work) }
        return result
    }

    /// Run browser work without leaving Chrome in front. Chrome raises itself on
    /// window creation and on tab changes, so every browser tool restores the
    /// app the user was in and pushes the agent window back down the stack.
    static func preservingFocus<T>(_ body: () -> T) -> T {
        let previous = NSWorkspace.shared.frontmostApplication
        let previousWindow = frontWindowID()
        let result = body()
        if let previousWindow, previousWindow != agentWindowID {
            raiseWindow(previousWindow)
        }
        if let previous,
           previous.processIdentifier != NSWorkspace.shared.frontmostApplication?.processIdentifier {
            DispatchQueue.main.sync { previous.activate(options: []) }
            usleep(220_000)
        }
        return result
    }

    /// Chrome's scripting `index` property does not actually reorder windows, so
    /// the user's window is brought back to the front with the accessibility
    /// raise action instead. That reorders within Chrome without activating it.
    static func raiseWindow(_ id: Int) {
        guard let match = resolveAXWindow(scriptingID: id) else { return }
        AXUIElementPerformAction(match.element, kAXRaiseAction as CFString)
    }

    static func frontWindowID() -> Int? {
        guard case .success(let s) = run("""
        tell application "Google Chrome"
            if (count windows) is 0 then return ""
            return (id of window 1) as string
        end tell
        """) else { return nil }
        return Int(s.trimmingCharacters(in: CharacterSet.whitespacesAndNewlines))
    }

    static func windowExists(_ id: Int) -> Bool {
        if case .success(let s) = run("""
        tell application "Google Chrome" to return (exists window id \(id)) as string
        """) { return s == "true" }
        return false
    }

    /// Cross-process lock around agent-window state so concurrent MCP servers
    /// cannot each create a window after both observing a missing one.
    private static func withStateLock<T>(_ body: () -> T) -> T {
        let lockPath = stateURL.path + ".lock"
        let lockFd = open(lockPath, O_CREAT | O_RDWR, 0o600)
        guard lockFd >= 0 else { return body() }
        _ = flock(lockFd, LOCK_EX)
        defer {
            flock(lockFd, LOCK_UN)
            close(lockFd)
        }
        return body()
    }

    /// Return the agent's window id, creating the window if needed.
    static func ensureAgentWindow() -> WindowOutcome {
        withStateLock {
            // Another MCP process may have created and persisted a window while
            // this process held a stale in-memory cache — reload under the lock.
            didLoadState = false
            if let id = liveAgentWindowIDLocked() { return .success(id) }

            // Snapshot CGWindowIDs before create so the new AX window can be
            // identified even when it shares a frame with an existing maximized
            // window (frame matching alone returns a tie and used to fail here).
            let beforeIDs = Set(chromeAXWindows().map(\.cgWindowID))

            let created = run("""
            tell application "Google Chrome"
                set w to make new window
                return id of w as string
            end tell
            """)
            switch created {
            case .failure(let e): return .failure(e)
            case .success(let s):
                guard let id = Int(s.trimmingCharacters(in: CharacterSet.whitespacesAndNewlines)) else {
                    return .failure("unexpected window id: \(s)")
                }
                didLoadState = true
                cachedWindowID = id
                if let match = pairCreatedWindow(scriptingID: id, beforeIDs: beforeIDs) {
                    cachedChromePid = match.pid
                    cachedAXWindowID = match.cgWindowID
                    if let app = chromeApp(pid: match.pid) {
                        cachedChromeLaunch = launchInterval(for: app)
                    } else {
                        cachedChromeLaunch = nil
                    }
                } else {
                    // Close the orphan so the next retry does not create another window.
                    _ = run("tell application \"Google Chrome\" to close window id \(id)")
                    clearAgentWindowState()
                    return .failure(
                        "created agent window \(id) but could not pair it with accessibility — retry ensureAgentWindow"
                    )
                }
                persistState()
                return .success(id)
            }
        }
    }

    /// Screen frame of the agent window, used to pair it with its AX window.
    static func agentWindowFrame() -> CGRect? {
        guard let id = liveAgentWindowID() else { return nil }
        return boundsOf(id)
    }

    static func boundsOf(_ id: Int) -> CGRect? {
        guard case .success(let s) = run("""
        tell application "Google Chrome"
            set b to bounds of window id \(id)
            return ((item 1 of b) as string) & "," & ((item 2 of b) as string) & "," ¬
                & ((item 3 of b) as string) & "," & ((item 4 of b) as string)
        end tell
        """) else { return nil }
        let parts = s.split(separator: ",").compactMap { Double($0.trimmingCharacters(in: CharacterSet.whitespaces)) }
        guard parts.count == 4 else { return nil }
        return CGRect(x: parts[0], y: parts[1], width: parts[2] - parts[0], height: parts[3] - parts[1])
    }

    /// The AX window for the agent's Chrome window.
    ///
    /// Prefer the persisted CGWindowID — scripting ids and accessibility elements
    /// are separate worlds, and frame matching is ambiguous when Chrome stacks
    /// maximized windows on the same display.
    static func agentAXWindow() -> (element: AXUIElement, pid: pid_t)? {
        loadState()
        if let axID = cachedAXWindowID,
           let match = axWindow(cgWindowID: axID, pid: cachedChromePid)
        {
            return (match.element, match.pid)
        }
        guard let id = liveAgentWindowID() ?? cachedWindowID else { return nil }
        guard let match = resolveAXWindow(scriptingID: id, pid: cachedChromePid) else { return nil }
        cachedAXWindowID = match.cgWindowID
        cachedChromePid = match.pid
        return (match.element, match.pid)
    }

    /// Every on-screen Chrome AX window with its CGWindowID (when resolvable).
    static func chromeAXWindows(pid: pid_t? = nil) -> [(
        element: AXUIElement, pid: pid_t, cgWindowID: UInt32
    )] {
        var result: [(AXUIElement, pid_t, UInt32)] = []
        for app in NSWorkspace.shared.runningApplications
        where app.bundleIdentifier == "com.google.Chrome" {
            if let pid, app.processIdentifier != pid { continue }
            let ax = AXUIElementCreateApplication(app.processIdentifier)
            for window in (axCopy(ax, kAXWindowsAttribute as String) as? [AXUIElement]) ?? [] {
                guard let wid = SkyLight.windowID(window) else { continue }
                result.append((window, app.processIdentifier, wid))
            }
        }
        return result
    }

    static func axWindow(cgWindowID: UInt32, pid: pid_t? = nil) -> (
        element: AXUIElement, pid: pid_t
    )? {
        for entry in chromeAXWindows(pid: pid) where entry.cgWindowID == cgWindowID {
            return (entry.element, entry.pid)
        }
        return nil
    }

    /// Pair a just-created scripting window with its AX element.
    ///
    /// The AX window that appeared after `beforeIDs` was snapshotted is preferred
    /// — frame matching alone fails when Chrome stacks maximized windows on the
    /// same display (identical origins and sizes → tied).
    static func pairCreatedWindow(scriptingID: Int, beforeIDs: Set<UInt32>) -> (
        element: AXUIElement, pid: pid_t, cgWindowID: UInt32
    )? {
        for _ in 0..<12 {
            let windows = chromeAXWindows()
            let newcomers = windows.filter { !beforeIDs.contains($0.cgWindowID) }
            if newcomers.count == 1 {
                let n = newcomers[0]
                return (n.element, n.pid, n.cgWindowID)
            }
            if newcomers.count > 1, let frame = boundsOf(scriptingID) {
                var best: (AXUIElement, pid_t, UInt32, CGFloat)?
                for n in newcomers {
                    guard let origin = axPoint(n.element, kAXPositionAttribute as String),
                          let size = axSize(n.element, kAXSizeAttribute as String)
                    else { continue }
                    let distance = hypot(origin.x - frame.origin.x, origin.y - frame.origin.y)
                        + hypot(size.width - frame.width, size.height - frame.height)
                    if best == nil || distance < best!.3 {
                        best = (n.element, n.pid, n.cgWindowID, distance)
                    }
                }
                if let best, best.3 < 12 {
                    return (best.0, best.1, best.2)
                }
            }
            // Unambiguous frame match (only one window at that rect) — covers
            // the case where CGWindowID was not yet published for the newcomer.
            if let frame = boundsOf(scriptingID),
               let match = axWindow(matching: frame),
               let wid = SkyLight.windowID(match.element)
            {
                return (match.element, match.pid, wid)
            }
            usleep(50_000)
        }
        return nil
    }

    /// Resolve a Chrome scripting window to its AX element.
    /// Prefers the persisted CGWindowID when this is the agent window.
    static func resolveAXWindow(scriptingID: Int, pid: pid_t? = nil) -> (
        element: AXUIElement, pid: pid_t, cgWindowID: UInt32
    )? {
        if scriptingID == cachedWindowID,
           let axID = cachedAXWindowID,
           let match = axWindow(cgWindowID: axID, pid: pid ?? cachedChromePid)
        {
            return (match.element, match.pid, axID)
        }
        guard let frame = boundsOf(scriptingID),
              let match = axWindow(matching: frame, pid: pid)
        else { return nil }
        guard let wid = SkyLight.windowID(match.element) else {
            return nil
        }
        return (match.element, match.pid, wid)
    }

    /// Pair a scripting window with its accessibility element by screen frame.
    /// Chrome cascades new windows only ~28px apart, so origin alone is not
    /// enough to tell them apart — size is folded into the distance and the
    /// tolerance is tight. When `pid` is set, only that Chrome process is searched.
    ///
    /// Returns nil when two windows sit at the same frame (maximized stack) —
    /// callers that just created a window should use `pairCreatedWindow` instead.
    static func axWindow(matching frame: CGRect, pid: pid_t? = nil) -> (element: AXUIElement, pid: pid_t)? {
        var best: (AXUIElement, pid_t, CGFloat)?
        var tied = false
        for app in NSWorkspace.shared.runningApplications
        where app.bundleIdentifier == "com.google.Chrome" {
            if let pid, app.processIdentifier != pid { continue }
            let ax = AXUIElementCreateApplication(app.processIdentifier)
            for window in (axCopy(ax, kAXWindowsAttribute as String) as? [AXUIElement]) ?? [] {
                guard let origin = axPoint(window, kAXPositionAttribute as String),
                      let size = axSize(window, kAXSizeAttribute as String) else { continue }
                let distance = hypot(origin.x - frame.origin.x, origin.y - frame.origin.y)
                    + hypot(size.width - frame.width, size.height - frame.height)
                if best == nil || distance + 0.5 < best!.2 {
                    best = (window, app.processIdentifier, distance)
                    tied = false
                } else if let current = best, abs(distance - current.2) <= 0.5 {
                    tied = true
                }
            }
        }
        // Equal-distance matches are ambiguous (stacked / identical frames).
        guard let best, !tied, best.2 < 12 else { return nil }
        return (best.0, best.1)
    }
}
