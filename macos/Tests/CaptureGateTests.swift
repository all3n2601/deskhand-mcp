import CoreGraphics
import Foundation
import Testing

@testable import deskhand

// A ScreenCaptureKit request that never answers cannot be cancelled. The gate
// keeps later captures from piling more requests on top of it (each one
// holding the serial tool queue for the full timeout) until it answers.

@Test func captureGateRefusesWhileAnAbandonedRequestIsOutstanding() {
    let gate = CaptureGate()
    let stuck = gate.enter()
    #expect(stuck != nil)
    gate.abandon(stuck!)
    #expect(gate.enter() == nil)
    #expect(gate.enter() == nil)
    // ScreenCaptureKit finally answers: the slot is free again.
    gate.finish(stuck!)
    #expect(gate.enter() != nil)
}

@Test func captureGateReopensAfterAnOrdinaryCapture() {
    let gate = CaptureGate()
    let ticket = gate.enter()!
    gate.finish(ticket)
    #expect(gate.enter() != nil)
}

@Test func captureGateAllowsOverlappingCapturesThatHaveNotTimedOut() {
    let gate = CaptureGate()
    let first = gate.enter()
    let second = gate.enter()
    #expect(first != nil && second != nil && first != second)
    gate.finish(first!)
    gate.finish(second!)
    #expect(gate.enter() != nil)
}

@Test func captureGateIgnoresAnAbandonThatLostTheRaceToFinish() {
    // The request answers just after the waiter timed out: the late abandon
    // must not hold the slot forever.
    let gate = CaptureGate()
    let ticket = gate.enter()!
    gate.finish(ticket)
    gate.abandon(ticket)
    #expect(gate.enter() != nil)
}

@Test func captureGateStaysBusyUntilEveryAbandonedRequestAnswers() {
    let gate = CaptureGate()
    let a = gate.enter()!
    let b = gate.enter()!
    gate.abandon(a)
    gate.abandon(b)
    gate.finish(a)
    #expect(gate.enter() == nil)
    gate.finish(b)
    #expect(gate.enter() != nil)
}

// MARK: - probing a stuck ScreenCaptureKit

/// A clock the test moves by hand.
private final class TestClock: @unchecked Sendable {
    var now = Date(timeIntervalSinceReferenceDate: 1_000_000)
    func advance(_ seconds: TimeInterval) { now += seconds }
}

@Test func captureGateLetsOneProbeThroughAfterSixtySeconds() {
    let clock = TestClock()
    let gate = CaptureGate(probeAfter: 60, now: { clock.now })
    let stuck = gate.enter()!
    gate.abandon(stuck)
    clock.advance(59)
    #expect(gate.enter() == nil)
    clock.advance(1)
    let probe = gate.enter()
    #expect(probe != nil)
    // Exactly one probe at a time.
    #expect(gate.enter() == nil)
    // It answered: ScreenCaptureKit works again, so the gate opens, though
    // the first stuck request never answered.
    gate.finish(probe!)
    #expect(gate.state == .open)
    #expect(gate.enter() != nil)
}

@Test func captureGateRestartsTheClockWhenTheProbeTimesOut() {
    let clock = TestClock()
    let gate = CaptureGate(probeAfter: 60, now: { clock.now })
    gate.abandon(gate.enter()!)
    clock.advance(60)
    let probe = gate.enter()!
    clock.advance(15)
    gate.abandon(probe)
    let restarted = clock.now
    #expect(gate.state == .waiting(since: restarted, probing: false))
    clock.advance(59)
    #expect(gate.enter() == nil)
    clock.advance(1)
    #expect(gate.enter() != nil)
}

@Test func captureGateReportsWhatItIsWaitingOn() {
    let clock = TestClock()
    let gate = CaptureGate(probeAfter: 60, now: { clock.now })
    #expect(gate.state == .open)
    let start = clock.now
    gate.abandon(gate.enter()!)
    #expect(gate.state == .waiting(since: start, probing: false))
    clock.advance(12)
    #expect(gate.busyReason().hasPrefix(captureBusyReason))
    #expect(gate.busyReason().contains("for 12 s"))
    clock.advance(48)
    _ = gate.enter()
    #expect(gate.state == .waiting(since: start, probing: true))
}

// MARK: - captures that fail fast while the gate is busy

/// A gate with a request stuck in it.
private func busyGate() -> CaptureGate {
    let gate = CaptureGate()
    gate.abandon(gate.enter()!)
    return gate
}

@Test func displayCaptureFailsFastWhileTheGateIsBusy() {
    // No ScreenCaptureKit request is made: the busy gate answers first.
    let gate = busyGate()
    let started = Date()
    #expect(captureDisplay(index: 0, maxWidth: 100, encoding: .png, gate: gate) == nil)
    #expect(Date().timeIntervalSince(started) < 1)
    let failure = lastCaptureFailure()
    #expect(failure?.reason.hasPrefix(captureBusyReason) == true, "\(failure?.reason ?? "nil")")
    // Not a permission problem: no Screen Recording hint.
    #expect(failure?.system == false)
}

@Test func regionCaptureFailsFastWhileTheGateIsBusy() {
    let gate = busyGate()
    let started = Date()
    #expect(captureRegion(rect: CGRect(x: 0, y: 0, width: 50, height: 50), maxWidth: 100, encoding: .png, gate: gate) == nil)
    #expect(Date().timeIntervalSince(started) < 1)
    #expect(lastCaptureFailure()?.reason.hasPrefix(captureBusyReason) == true)
}

@Test func settleThumbnailsNeverFallBackToScreencapture() {
    // A pid with no windows: a fallback would fail with its own reason.
    let gate = busyGate()
    #expect(captureWindow(pid: 999_999, maxWidth: 96, encoding: .png, fallback: false, gate: gate) == nil)
    let reason = lastCaptureFailure()?.reason ?? ""
    #expect(reason.hasPrefix(captureBusyReason), "\(reason)")
    #expect(!reason.contains("screencapture"), "\(reason)")
}

// MARK: - screencapture fallback

@Test func screencaptureCapturesOneWindowSilentlyWithoutItsShadow() {
    #expect(screencaptureArguments(windowID: 4242, path: "/tmp/x.png") == ["-x", "-o", "-l4242", "/tmp/x.png"])
}

@Test func fallbackPicksTheSameWindowAsScreenCaptureKit() {
    let windows = [
        WindowCandidate(id: 1, pid: 10, frame: CGRect(x: 0, y: 0, width: 20, height: 20), title: "palette"),
        WindowCandidate(id: 2, pid: 11, frame: CGRect(x: 0, y: 0, width: 2000, height: 2000), title: "other app"),
        WindowCandidate(id: 3, pid: 10, frame: CGRect(x: 0, y: 0, width: 800, height: 600), title: "main"),
        WindowCandidate(id: 4, pid: 10, frame: CGRect(x: 0, y: 0, width: 300, height: 200), title: "sheet"),
    ]
    #expect(largestWindow(windows, pid: 10)?.id == 3)
    #expect(largestWindow(windows, pid: 99) == nil)
}

@Test func captureSizeMatchesTheScreenCaptureKitPath() {
    let frame = CGRect(x: 10, y: 20, width: 1600, height: 900)
    #expect(captureTargetSize(frame: frame, maxWidth: 800) == CGSize(width: 800, height: 450))
    // Never scaled up; 0 means the window's own size in points.
    #expect(captureTargetSize(frame: frame, maxWidth: 4000) == CGSize(width: 1600, height: 900))
    #expect(captureTargetSize(frame: frame, maxWidth: 0) == CGSize(width: 1600, height: 900))
}

// MARK: - which stage hung

@Test func captureTimeoutSaysWhichStageHung() {
    let listing = captureTimeoutReason(stage: .windowList, seconds: 15)
    #expect(listing.contains("window list"))
    #expect(listing.contains("15 s"))
    let imaging = captureTimeoutReason(stage: .imageCapture(windowID: 77), seconds: 15)
    #expect(imaging.contains("image capture"))
    #expect(imaging.contains("77"))
}

@Test func busyCaptureSaysToTryAgain() {
    #expect(captureBusyReason.contains("still waiting on macOS ScreenCaptureKit"))
    #expect(captureBusyReason.contains("try again shortly"))
}
