import Foundation

/// Stable ownership scope shared by desktop activity and browser cleanup.
struct SessionContext: Hashable, Sendable {
    let clientID: String
    let sessionID: String?
}

/// Opaque proof that one Computer Use call is still active.
struct SessionLease: Hashable, Sendable {
    fileprivate let id: UUID
    let context: SessionContext
}

enum SessionOutcome: Sendable {
    case success
    case failure
}

enum SessionShutdownReason: Sendable {
    case normal
    case stdinEOF
    case signal
}

enum SessionStartError: Error, Equatable, Sendable {
    case shutDown
}

/// Side effects live behind this internal seam so lifecycle behavior can be
/// verified without launching AppKit, Chrome, or the cursor helper.
protocol SessionLifecycleEffects: AnyObject {
    func activityStarted()
    func activityFinished()
    func cleanupBrowserSession(_ context: SessionContext)
    func cleanupBrowserClient(_ clientID: String)
    func hideIndicators()
    func shutdownIndicators()
}

/// Owns all call leases for one Deskhand runtime.
///
/// The interface deliberately says nothing about cursor processes, browser
/// transports, timers, or tab groups. Callers only declare lifecycle events;
/// cleanup ordering and idempotence remain local to this module.
final class SessionCoordinator {
    private let effects: SessionLifecycleEffects
    private let lock = NSLock()
    private var active: [UUID: SessionContext] = [:]
    private var knownClients = Set<String>()
    private var disconnectedClients = Set<String>()
    private var isShutDown = false

    init(effects: SessionLifecycleEffects) {
        self.effects = effects
    }

    func startCall(_ context: SessionContext) -> Result<SessionLease, SessionStartError> {
        lock.lock()
        guard !isShutDown else {
            lock.unlock()
            return .failure(.shutDown)
        }
        let wasIdle = active.isEmpty
        let lease = SessionLease(id: UUID(), context: context)
        active[lease.id] = context
        knownClients.insert(context.clientID)
        disconnectedClients.remove(context.clientID)
        lock.unlock()

        if wasIdle { effects.activityStarted() }
        return .success(lease)
    }

    func finishCall(_ lease: SessionLease, outcome _: SessionOutcome) {
        lock.lock()
        let existed = active.removeValue(forKey: lease.id) != nil
        let becameIdle = existed && active.isEmpty
        lock.unlock()

        if becameIdle { effects.activityFinished() }
    }

    func cancel(_ lease: SessionLease) {
        lock.lock()
        guard let context = active.removeValue(forKey: lease.id) else {
            lock.unlock()
            return
        }
        let becameIdle = active.isEmpty
        let sessionBecameIdle = !active.values.contains(context)
        lock.unlock()

        if becameIdle { effects.activityFinished() }
        if sessionBecameIdle { effects.cleanupBrowserSession(context) }
        if becameIdle { effects.hideIndicators() }
    }

    /// A call may finish a non-interruptible OS operation after its cancellation
    /// was acknowledged. Reconcile browser ownership once more so a late tab can
    /// never survive the cancelled request.
    func reconcileCancelledCall(_ lease: SessionLease) {
        effects.cleanupBrowserSession(lease.context)
    }

    func disconnect(clientID: String) {
        lock.lock()
        guard !isShutDown, !disconnectedClients.contains(clientID) else {
            lock.unlock()
            return
        }
        let wasActive = !active.isEmpty
        active = active.filter { $0.value.clientID != clientID }
        let becameIdle = wasActive && active.isEmpty
        let isIdle = active.isEmpty
        disconnectedClients.insert(clientID)
        knownClients.remove(clientID)
        lock.unlock()

        if becameIdle { effects.activityFinished() }
        effects.cleanupBrowserClient(clientID)
        if isIdle { effects.hideIndicators() }
    }

    func shutdown(reason _: SessionShutdownReason) {
        lock.lock()
        guard !isShutDown else {
            lock.unlock()
            return
        }
        isShutDown = true
        let hadActivity = !active.isEmpty
        active.removeAll()
        let clients = knownClients.sorted()
        knownClients.removeAll()
        lock.unlock()

        if hadActivity { effects.activityFinished() }
        for client in clients { effects.cleanupBrowserClient(client) }
        effects.hideIndicators()
        effects.shutdownIndicators()
    }
}

/// Production adapter for the macOS MCP process. Browser cleanup remains
/// best-effort: a disconnected browser must never prevent cursor cleanup or
/// process shutdown.
final class DeskhandSessionLifecycleEffects: SessionLifecycleEffects {
    func activityStarted() {
        AgentCursor.shared.noteDesktopToolStarted()
    }

    func activityFinished() {
        AgentCursor.shared.noteDesktopToolFinished()
    }

    func cleanupBrowserSession(_ context: SessionContext) {
        guard browserControlEnabled, BrowserBridge.shared.isConnected else { return }
        var params: [String: Any] = ["clientId": context.clientID]
        if let sessionID = context.sessionID { params["sessionId"] = sessionID }
        _ = BrowserBridge.shared.call("close_all_tabs", params, timeout: 2)
    }

    func cleanupBrowserClient(_ clientID: String) {
        WindowParking.shared.restore()
        guard browserControlEnabled, BrowserBridge.shared.isConnected else { return }
        _ = BrowserBridge.shared.call("close_client_tabs", ["clientId": clientID], timeout: 2)
    }

    func hideIndicators() {
        WindowParking.shared.restore()
        AgentCursor.shared.hide()
    }

    func shutdownIndicators() {
        AgentCursor.shared.shutdown()
    }
}
