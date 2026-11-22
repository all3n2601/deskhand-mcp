import Foundation

/// Thread-safe state for one JSON-RPC tool request.
///
/// Stdio keeps reading while tools execute on a serial queue. This ticket is
/// the small seam between those threads: cancellation can answer immediately,
/// a queued request can be skipped, and a running request can perform a final
/// ownership reconciliation after its work returns.
final class MCPCallTicket {
    private enum State {
        case queued
        case running
        case cancelledBeforeStart
        case cancelledWhileRunning
        case completed
    }

    private let lock = NSLock()
    private var state: State = .queued

    /// Returns true only for the first cancellation accepted before completion.
    func requestCancellation() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        switch state {
        case .queued:
            state = .cancelledBeforeStart
            return true
        case .running:
            state = .cancelledWhileRunning
            return true
        case .cancelledBeforeStart, .cancelledWhileRunning, .completed:
            return false
        }
    }

    /// Claims the queued request for execution. A cancelled queued request is skipped.
    func begin() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard case .queued = state else { return false }
        state = .running
        return true
    }

    /// Marks a running request complete and says whether cancellation raced it.
    func complete() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        let wasCancelled: Bool
        switch state {
        case .cancelledWhileRunning:
            wasCancelled = true
        case .running:
            wasCancelled = false
        case .queued, .cancelledBeforeStart, .completed:
            return false
        }
        state = .completed
        return wasCancelled
    }

    var isCancellationRequested: Bool {
        lock.lock()
        defer { lock.unlock() }
        switch state {
        case .cancelledBeforeStart, .cancelledWhileRunning: return true
        case .queued, .running, .completed: return false
        }
    }
}
