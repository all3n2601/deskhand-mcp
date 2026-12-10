import CoreGraphics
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
