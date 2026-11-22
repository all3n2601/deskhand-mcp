import Foundation
import Testing

@testable import deskhand

private final class TestSettleClock: SettleClock {
    var instant: TimeInterval = 0
    func now() -> TimeInterval { instant }
    func sleep(for interval: TimeInterval) { instant += interval }
}

@Test func settlingReturnsAsSoonAsAnUnchangedAppMissesTheReactionWindow() {
    let clock = TestSettleClock()
    let result = waitForQuiet(
        before: 0,
        timing: SettleTiming(reaction: 0.06, quiet: 0.04, timeout: 1, poll: 0.02, lookEvery: 0.1),
        probe: { 0 },
        clock: clock)

    #expect(result == Settled(reacted: false, timedOut: false, elapsed: 0.06))
}

@Test func settlingReturnsAfterAReactionGoesQuiet() {
    let clock = TestSettleClock()
    let result = waitForQuiet(
        before: 0,
        timing: SettleTiming(reaction: 0.2, quiet: 0.06, timeout: 1, poll: 0.02, lookEvery: 0.1),
        probe: { clock.instant >= 0.04 ? 1 : 0 },
        clock: clock)

    #expect(result.reacted)
    #expect(!result.timedOut)
    #expect(abs(result.elapsed - 0.10) < 0.0001)
}

@Test func settlingTimesOutWhenTheAppNeverGoesQuiet() {
    let clock = TestSettleClock()
    var value = 0
    let result = waitForQuiet(
        before: value,
        timing: SettleTiming(reaction: 0.2, quiet: 0.06, timeout: 0.12, poll: 0.02, lookEvery: 0.1),
        probe: { value += 1; return value },
        clock: clock)

    #expect(result.reacted)
    #expect(result.timedOut)
    #expect(abs(result.elapsed - 0.12) < 0.0001)
}
