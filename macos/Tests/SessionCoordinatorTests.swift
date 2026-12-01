import Foundation
import Testing

@testable import deskhand

@Test func sessionLeaseDefaultsToFifteenMinutesAndClamps() {
    #expect(brokerSessionLeaseSeconds(nil) == 900)
    #expect(brokerSessionLeaseSeconds("0") == 0)
    #expect(brokerSessionLeaseSeconds("60") == 60)
    #expect(brokerSessionLeaseSeconds("30") == 60)
    #expect(brokerSessionLeaseSeconds("86401") == 86_400)
    #expect(brokerSessionLeaseSeconds("nope") == 900)
}

@Test func queuedCallTicketsCancelOnceAndNeverBegin() {
    let ticket = MCPCallTicket()
    #expect(ticket.requestCancellation())
    #expect(!ticket.requestCancellation())
    #expect(!ticket.begin())
    #expect(ticket.isCancellationRequested)
}

@Test func runningCallTicketsRememberACancellationRace() {
    let ticket = MCPCallTicket()
    #expect(ticket.begin())
    #expect(ticket.requestCancellation())
    #expect(ticket.isCancellationRequested)
    #expect(ticket.complete())
    #expect(!ticket.requestCancellation())
}

@Test func ordinaryCallTicketsCompleteWithoutCancellation() {
    let ticket = MCPCallTicket()
    #expect(ticket.begin())
    #expect(!ticket.complete())
    #expect(!ticket.requestCancellation())
}

private final class RecordingLifecycleEffects: SessionLifecycleEffects {
    private(set) var events: [String] = []

    func activityStarted() { events.append("activity:start") }
    func activityFinished() { events.append("activity:finish") }
    func cleanupBrowserSession(_ context: SessionContext) {
        events.append("session:\(context.clientID):\(context.sessionID ?? "default")")
    }
    func cleanupBrowserClient(_ clientID: String) { events.append("client:\(clientID)") }
    func hideIndicators() { events.append("indicators:hide") }
    func shutdownIndicators() { events.append("indicators:shutdown") }
}

@Test func overlappingCallsKeepActivityAliveUntilTheLastCallFinishes() throws {
    let effects = RecordingLifecycleEffects()
    let coordinator = SessionCoordinator(effects: effects)
    let context = SessionContext(clientID: "t3", sessionID: "thread-1")

    let first = try coordinator.startCall(context).get()
    let second = try coordinator.startCall(context).get()
    coordinator.finishCall(first, outcome: .success)
    #expect(effects.events == ["activity:start"])

    coordinator.finishCall(second, outcome: .failure)
    #expect(effects.events == ["activity:start", "activity:finish"])
}

@Test func cancellingACallCleansItsBrowserSessionExactlyOnce() throws {
    let effects = RecordingLifecycleEffects()
    let coordinator = SessionCoordinator(effects: effects)
    let context = SessionContext(clientID: "t3", sessionID: "thread-1")
    let lease = try coordinator.startCall(context).get()

    coordinator.cancel(lease)
    coordinator.cancel(lease)

    #expect(effects.events == [
        "activity:start", "activity:finish",
        "session:t3:thread-1", "indicators:hide",
    ])
}

@Test func aCancelledRunningCallReconcilesLateBrowserOwnership() throws {
    let effects = RecordingLifecycleEffects()
    let coordinator = SessionCoordinator(effects: effects)
    let context = SessionContext(clientID: "t3", sessionID: "thread-1")
    let lease = try coordinator.startCall(context).get()

    coordinator.cancel(lease)
    coordinator.reconcileCancelledCall(lease)

    #expect(effects.events == [
        "activity:start", "activity:finish",
        "session:t3:thread-1", "indicators:hide",
        "session:t3:thread-1",
    ])
}

@Test func disconnectOnlyEndsTheNamedClientsCalls() throws {
    let effects = RecordingLifecycleEffects()
    let coordinator = SessionCoordinator(effects: effects)
    let first = try coordinator.startCall(.init(clientID: "one", sessionID: "a")).get()
    let second = try coordinator.startCall(.init(clientID: "two", sessionID: "b")).get()

    coordinator.disconnect(clientID: "one")
    #expect(effects.events == ["activity:start", "client:one"])

    coordinator.finishCall(first, outcome: .success)
    coordinator.finishCall(second, outcome: .success)
    #expect(effects.events == ["activity:start", "client:one", "activity:finish"])
}

@Test func shutdownIsTerminalAndIdempotent() throws {
    let effects = RecordingLifecycleEffects()
    let coordinator = SessionCoordinator(effects: effects)
    _ = try coordinator.startCall(.init(clientID: "one", sessionID: "a")).get()
    _ = try coordinator.startCall(.init(clientID: "two", sessionID: "b")).get()

    coordinator.shutdown(reason: .stdinEOF)
    coordinator.shutdown(reason: .signal)

    #expect(effects.events == [
        "activity:start", "activity:finish", "client:one", "client:two",
        "indicators:hide", "indicators:shutdown",
    ])
    #expect(coordinator.startCall(.init(clientID: "three", sessionID: nil))
        == .failure(.shutDown))
}

@Test func staleFinishAfterShutdownHasNoEffect() throws {
    let effects = RecordingLifecycleEffects()
    let coordinator = SessionCoordinator(effects: effects)
    let lease = try coordinator.startCall(.init(clientID: "one", sessionID: nil)).get()

    coordinator.shutdown(reason: .normal)
    coordinator.finishCall(lease, outcome: .success)

    #expect(effects.events == [
        "activity:start", "activity:finish", "client:one",
        "indicators:hide", "indicators:shutdown",
    ])
}
