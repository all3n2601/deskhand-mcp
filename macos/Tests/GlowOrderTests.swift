import CoreGraphics
import Foundation
import Testing

@testable import deskhand

@Test func highlightPayloadIncludesWindowIDWhenPresent() {
    let payload = AgentCursor.highlightPayload(
        frame: CGRect(x: 10, y: 20, width: 300, height: 400),
        label: "Deskhand is using Sideloadly!",
        windowID: 41859
    )
    #expect(payload["x"] as? Int == 10)
    #expect(payload["y"] as? Int == 20)
    #expect(payload["width"] as? Int == 300)
    #expect(payload["height"] as? Int == 400)
    #expect(payload["label"] as? String == "Deskhand is using Sideloadly!")
    #expect(payload["wid"] as? Int == 41859)
}

@Test func highlightPayloadOmitsWindowIDWhenNilOrZero() {
    let withoutID = AgentCursor.highlightPayload(
        frame: CGRect(x: 0, y: 0, width: 100, height: 100),
        label: "Deskhand is using this app",
        windowID: nil
    )
    #expect(withoutID["wid"] == nil)

    let zeroID = AgentCursor.highlightPayload(
        frame: CGRect(x: 0, y: 0, width: 100, height: 100),
        label: "Deskhand is using this app",
        windowID: 0
    )
    #expect(zeroID["wid"] == nil)
}

@Test func resolveGlowOrderUsesTargetWindowLayerWhenOnScreen() {
    let windows: [[String: Any]] = [
        [kCGWindowNumber as String: 29937, kCGWindowLayer as String: 0],
        [kCGWindowNumber as String: 41859, kCGWindowLayer as String: 0],
        [kCGWindowNumber as String: 55001, kCGWindowLayer as String: 3],
    ]
    #expect(
        AgentCursor.resolveGlowOrder(windowID: 41859, onScreenWindows: windows)
            == .relative(windowID: 41859, layer: 0)
    )
    #expect(
        AgentCursor.resolveGlowOrder(windowID: 55001, onScreenWindows: windows)
            == .relative(windowID: 55001, layer: 3)
    )
}

@Test func resolveGlowOrderHidesWhenTargetWindowIsOffScreen() {
    let windows: [[String: Any]] = [
        [kCGWindowNumber as String: 29937, kCGWindowLayer as String: 0],
    ]
    #expect(AgentCursor.resolveGlowOrder(windowID: 41859, onScreenWindows: windows) == .hidden)
}

@Test func resolveGlowOrderFallsBackToFrontmostWithoutWindowID() {
    let windows: [[String: Any]] = [
        [kCGWindowNumber as String: 29937, kCGWindowLayer as String: 0],
    ]
    #expect(AgentCursor.resolveGlowOrder(windowID: nil, onScreenWindows: windows) == .frontmost)
    #expect(AgentCursor.resolveGlowOrder(windowID: 0, onScreenWindows: windows) == .frontmost)
}
