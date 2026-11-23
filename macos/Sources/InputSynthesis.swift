import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import Foundation
import ScreenCaptureKit

// MARK: - Input synthesis

// MOUSE_TARGETING
//
// Coordinate mouse events reach a background window through SkyLight, so the
// agent can click in one app while the user works in another and the physical
// cursor never moves. Three things are all required — miss any one and the event
// is silently dropped:
//
//   1. Window addressing. The event carries the target window id in fields
//      51/91/92 plus window-local coordinates via CGEventSetWindowLocation.
//   2. SLEventSetIntegerValueField, NOT CGEvent.setIntegerValueField. The public
//      setter takes a CGEventField enum and CGEventField(rawValue:) returns nil
//      for the undocumented fields (51/58/91/92), so those stamps vanish.
//   3. activate_without_raise. A background window will not accept routed input
//      until its AppKit-active state is flipped, which is done without raising
//      the window or switching Spaces.
//
// Delivery goes through both SLEventPostToPid (reaches Chromium/Catalyst, which
// ignore the public path because it skips the activity-monitor tickle) and
// CGEvent.postToPid (lands on AppKit targets where the SkyLight path drops).
//
// Ported from trycua/cua's cua-driver, which in turn takes focus-without-raise
// from yabai. These are private SPIs resolved by dlsym: if any fail to resolve
// we fall back to the global HID tap, which works but moves the user's cursor.
//
// Summary:
//   * type_text / press_key      -> postToPid, background-safe
//   * click by element_id        -> AXPress, background-safe, no cursor movement
//   * click/drag by coordinates  -> SkyLight background path, cursor stays put
//   * any of the above, degraded -> global HID tap, takes over the pointer

/// Deliver an event to one process.
///
/// Every synthetic event this server makes is addressed to a specific pid.
/// Nothing is ever posted to the global HID or session event tap and the real
/// cursor is never warped, so the user keeps their own mouse and keyboard — and
/// can go on clicking and typing elsewhere — while the agent works. When no
/// target process is known, callers refuse instead of falling back to a global
/// takeover.
func post(_ event: CGEvent?, to pid: pid_t) {
    event?.postToPid(pid)
}

/// Source for every synthetic event. A private state keeps the user's own held
/// modifiers and buttons out of the agent's events (a combined-session source
/// would turn the agent's click into a cmd-click while the user holds cmd).
func agentEventSource() -> CGEventSource? {
    CGEventSource(stateID: .privateState)
}

/// Why an action was refused rather than taking over the user's pointer.
func refuseGlobalInput(_ action: String, _ hint: String) -> String {
    "error: cannot \(action) without taking over the user's mouse pointer, which this server never "
        + "does — the user may be working at the same time. \(hint)"
}

func pidOf(_ element: AXUIElement) -> pid_t? {
    var pid: pid_t = 0
    return AXUIElementGetPid(element, &pid) == .success ? pid : nil
}
