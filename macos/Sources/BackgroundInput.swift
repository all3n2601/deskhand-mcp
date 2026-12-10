import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import Foundation
import ScreenCaptureKit

/// A window that background mouse events can be addressed to.
struct WindowTarget {
    let pid: pid_t
    let wid: UInt32
    let frame: CGRect
    var origin: CGPoint { frame.origin }
}

func makeWindowTarget(pid: pid_t, window: AXUIElement) -> WindowTarget? {
    guard let wid = SkyLight.windowID(window) else { return nil }
    guard let origin = axPoint(window, kAXPositionAttribute as String) else { return nil }
    guard let size = axSize(window, kAXSizeAttribute as String),
          size.width > 0, size.height > 0
    else { return nil }
    return WindowTarget(pid: pid, wid: wid, frame: CGRect(origin: origin, size: size))
}

func windowTarget(for element: AXUIElement) -> WindowTarget? {
    guard let pid = pidOf(element) else { return nil }
    let window = axElement(element, kAXWindowAttribute as String)
        ?? (axCopy(AXUIElementCreateApplication(pid), kAXWindowsAttribute as String) as? [AXUIElement])?.first
    guard let window else { return nil }
    return makeWindowTarget(pid: pid, window: window)
}

/// The frontmost on-screen window containing `point`.
///
/// `CGWindowListCopyWindowInfo` returns windows front to back, so the first
/// hit is the one a person clicking there would reach.
func windowTarget(under point: CGPoint) -> WindowTarget? {
    let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    guard let windows = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
        return nil
    }
    for window in windows {
        // These arrive as NSNumber, which does not bridge straight to pid_t or
        // UInt32 — casting directly returns nil and the lookup silently fails.
        guard let bounds = window[kCGWindowBounds as String] as? [String: Any],
            let pidValue = window[kCGWindowOwnerPID as String] as? NSNumber,
            let numberValue = window[kCGWindowNumber as String] as? NSNumber,
            let x = (bounds["X"] as? NSNumber)?.doubleValue,
            let y = (bounds["Y"] as? NSNumber)?.doubleValue,
            let width = (bounds["Width"] as? NSNumber)?.doubleValue,
            let height = (bounds["Height"] as? NSNumber)?.doubleValue
        else { continue }
        let pid = pid_t(pidValue.int32Value)
        let number = numberValue.uint32Value
        // Skip this process and the separate agent-cursor overlay, which sits
        // above the click point by design and would steal hit-testing.
        if pid == getpid() { continue }
        let overlayName = Identity.current.agentCursorName
        if let owner = window[kCGWindowOwnerName as String] as? String,
           owner == overlayName || owner.hasPrefix(overlayName)
        {
            continue
        }
        if let app = NSRunningApplication(processIdentifier: pid),
           app.bundleIdentifier == Identity.current.agentCursorBundleId
        {
            continue
        }
        if CGRect(x: x, y: y, width: width, height: height).contains(point) {
            return WindowTarget(
                pid: pid,
                wid: number,
                frame: CGRect(x: x, y: y, width: width, height: height)
            )
        }
    }
    return nil
}

func windowTarget(forPid pid: pid_t, containing point: CGPoint? = nil) -> WindowTarget? {
    let windows = axApplicationWindows(AXUIElementCreateApplication(pid))
    if let point {
        for window in windows {
            guard let target = makeWindowTarget(pid: pid, window: window) else { continue }
            if target.frame.contains(point) {
                return target
            }
        }
    }
    guard let window = windows.first else { return nil }
    return makeWindowTarget(pid: pid, window: window)
}

/// Whether an element lives inside rendered web content.
///
/// Chromium exposes AXPress on web elements and returns success without doing
/// anything, so callers need to know when to bypass it and click for real.
func isInWebContent(_ element: AXUIElement) -> Bool {
    var node: AXUIElement? = element
    while let current = node {
        if let role = axString(current, kAXRoleAttribute as String),
           role == "AXWebArea" { return true }
        node = axElement(current, kAXParentAttribute as String)
    }
    return false
}

/// Centre of the part of an element that is actually on screen.
///
/// A scrollable element reports its *content* frame, which can be far taller
/// than the window showing it — the raw centre of a long document's text area
/// lands below the window entirely, and the click misses. Clipping to the
/// window keeps the point somewhere clickable.
func visibleCenter(of element: AXUIElement) -> CGPoint? {
    guard let position = axPoint(element, kAXPositionAttribute as String),
          let size = axSize(element, kAXSizeAttribute as String) else { return nil }
    let elementRect = CGRect(origin: position, size: size)
    guard let target = windowTarget(for: element), !target.frame.isEmpty else {
        return CGPoint(x: elementRect.midX, y: elementRect.midY)
    }
    let visible = elementRect.intersection(target.frame)
    // Entirely off-window (scrolled away / off-screen) — no clickable target.
    guard !visible.isNull, !visible.isEmpty else { return nil }
    return CGPoint(x: visible.midX, y: visible.midY)
}

var clickGroupCounter: Int64 = 0x4000

/// Background click. Returns false if the SkyLight path is unavailable, so the
/// caller can fall back to the cursor-moving global tap.
func backgroundClick(_ target: WindowTarget, at point: CGPoint, clickCount: Int) -> Bool {
    guard SkyLight.available else { return false }
    CursorOverlay.shared.press(at: point)
    guard let loan = SkyLight.borrowFocus(pid: target.pid, wid: target.wid) else { return false }
    defer { loan.giveBack() }
    usleep(80_000)

    clickGroupCounter += 1
    let group = clickGroupCounter
    let src = agentEventSource()

    // A background window has stale cursor-tracking state, so a bare mouseDown
    // hit-tests "outside" the control and never fires.
    if let move = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left) {
        SkyLight.postMouse(move, pid: target.pid, wid: target.wid, windowOrigin: target.origin,
                           screen: point, clickState: 0, button: 0, subtype: 3, groupID: group)
    }
    usleep(12_000)
    var delivered = false
    guard clickCount > 0 else { return false }
    for i in 1...clickCount {
        if let down = CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: point, mouseButton: .left) {
            SkyLight.postMouse(down, pid: target.pid, wid: target.wid, windowOrigin: target.origin,
                               screen: point, clickState: Int64(i), button: 0, subtype: 3, groupID: group)
            delivered = true
        }
        usleep(28_000)
        if let up = CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: point, mouseButton: .left) {
            SkyLight.postMouse(up, pid: target.pid, wid: target.wid, windowOrigin: target.origin,
                               screen: point, clickState: Int64(i), button: 0, subtype: 3, groupID: group)
            delivered = true
        }
        if i < clickCount { usleep(80_000) }
    }
    return delivered
}

func backgroundScroll(_ target: WindowTarget, at point: CGPoint, dx: Int32, dy: Int32, steps: Int) -> Bool {
    guard SkyLight.available, let post = SkyLight.postToPid, let setField = SkyLight.setIntField,
          let setWindowLocation = SkyLight.setWindowLocation
    else { return false }
    CursorOverlay.shared.show(at: point)
    guard let loan = SkyLight.borrowFocus(pid: target.pid, wid: target.wid) else { return false }
    defer { loan.giveBack() }
    usleep(80_000)
    clickGroupCounter += 1
    let group = clickGroupCounter

    // Prime the window's hit-test location. A background window keeps a stale
    // one, and the wheel then lands on nothing even though it is delivered.
    if let move = CGEvent(mouseEventSource: agentEventSource(),
                          mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left) {
        SkyLight.postMouse(move, pid: target.pid, wid: target.wid, windowOrigin: target.origin,
                           screen: point, clickState: 0, button: 0, subtype: 3, groupID: group)
    }
    usleep(12_000)

    let local = CGPoint(x: point.x - target.origin.x, y: point.y - target.origin.y)
    var delivered = 0
    for _ in 0..<max(1, steps) {
        guard let wheel = CGEvent(scrollWheelEvent2Source: agentEventSource(),
                                  units: .line, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0)
        else { continue }
        // Scroll events are created at (0, 0) and the receiver hit-tests the
        // wheel against the event location, so it must be anchored at the
        // target. Missing this is why a delivered scroll appears to do nothing.
        wheel.location = point

        let ptr = Unmanaged.passUnretained(wheel).toOpaque()
        setWindowLocation(ptr, local)
        let w = Int64(target.wid)
        setField(ptr, 51, w)
        setField(ptr, 91, w)
        setField(ptr, 92, w)
        setField(ptr, 40, Int64(target.pid))
        post(target.pid, ptr)
        wheel.postToPid(target.pid)
        delivered += 1
        usleep(30_000)
    }
    return delivered > 0
}

func backgroundRightClick(_ target: WindowTarget, at point: CGPoint) -> Bool {
    guard SkyLight.available else { return false }
    CursorOverlay.shared.press(at: point)
    guard let loan = SkyLight.borrowFocus(pid: target.pid, wid: target.wid) else { return false }
    defer { loan.giveBack() }
    usleep(80_000)
    clickGroupCounter += 1
    let group = clickGroupCounter
    let src = agentEventSource()
    // Prime hit-testing the same way left-click and scroll do; a bare
    // rightMouseDown against a background window often lands outside the control.
    if let moved = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left) {
        SkyLight.postMouse(moved, pid: target.pid, wid: target.wid, windowOrigin: target.origin,
                           screen: point, clickState: 0, button: 0, subtype: 3, groupID: group)
    }
    usleep(12_000)
    var delivered = false
    if let down = CGEvent(mouseEventSource: src, mouseType: .rightMouseDown, mouseCursorPosition: point, mouseButton: .right) {
        SkyLight.postMouse(down, pid: target.pid, wid: target.wid, windowOrigin: target.origin,
                           screen: point, clickState: 1, button: 1, subtype: 3, groupID: group)
        delivered = true
    }
    usleep(28_000)
    if let up = CGEvent(mouseEventSource: src, mouseType: .rightMouseUp, mouseCursorPosition: point, mouseButton: .right) {
        SkyLight.postMouse(up, pid: target.pid, wid: target.wid, windowOrigin: target.origin,
                           screen: point, clickState: 1, button: 1, subtype: 3, groupID: group)
        delivered = true
    }
    return delivered
}

func backgroundDrag(_ target: WindowTarget, from start: CGPoint, to end: CGPoint) -> Bool {
    guard SkyLight.available else { return false }
    // SkyLight posts are addressed to one window. A mouseUp aimed at another
    // window (or the desktop) would still be delivered to `target`, so refuse
    // cross-window background drags instead of mis-routing the release.
    if !target.frame.contains(end) {
        guard let dest = windowTarget(under: end), dest.wid == target.wid, dest.pid == target.pid else {
            return false
        }
    }
    CursorOverlay.shared.press(at: start)
    guard let loan = SkyLight.borrowFocus(pid: target.pid, wid: target.wid) else { return false }
    defer { loan.giveBack() }
    usleep(80_000)
    clickGroupCounter += 1
    let group = clickGroupCounter
    let src = agentEventSource()
    var delivered = false

    func send(_ type: CGEventType, _ point: CGPoint, _ clickState: Int64, _ subtype: Int64) {
        guard let e = CGEvent(mouseEventSource: src, mouseType: type, mouseCursorPosition: point, mouseButton: .left)
        else { return }
        SkyLight.postMouse(e, pid: target.pid, wid: target.wid, windowOrigin: target.origin,
                           screen: point, clickState: clickState, button: 0, subtype: subtype, groupID: group)
        delivered = true
    }

    send(.mouseMoved, start, 0, 3)
    usleep(12_000)
    send(.leftMouseDown, start, 1, 3)
    usleep(28_000)
    // Drags carry the normal subtype rather than touch.
    let steps = 24
    for i in 1...steps {
        let t = Double(i) / Double(steps)
        let step = CGPoint(x: start.x + (end.x - start.x) * t, y: start.y + (end.y - start.y) * t)
        send(.leftMouseDragged, step, 1, 0)
        if i % 4 == 0 { CursorOverlay.shared.glide(at: step) }
        usleep(15_000)
    }
    usleep(40_000)
    send(.leftMouseUp, end, 1, 3)
    CursorOverlay.shared.press(at: end)
    return delivered
}

/// Plain per-process click, for when SkyLight window routing is unavailable.
/// The app hit-tests the event's screen location itself; the cursor stays put.
func postClick(at point: CGPoint, clickCount: Int = 1, pid: pid_t) {
    CursorOverlay.shared.press(at: point)
    let src = agentEventSource()
    for i in 1...clickCount {
        let down = CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: point, mouseButton: .left)
        let up = CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: point, mouseButton: .left)
        down?.setIntegerValueField(.mouseEventClickState, value: Int64(i))
        up?.setIntegerValueField(.mouseEventClickState, value: Int64(i))
        post(down, to: pid)
        post(up, to: pid)
        if i < clickCount { usleep(80_000) }
    }
}

/// The most UTF-16 units one unicode key event carries:
/// CGEventKeyboardSetUnicodeString documents a limit of 20.
let typingEventUnits = 20

/// A Unicode control (Cc) or format (Cf) character: "\n", "\r", "\t", ESC,
/// backspace, DEL, form feed, zero-width space and the like.
func isTypingControl(_ character: Character) -> Bool {
    guard let first = character.unicodeScalars.first else { return false }
    switch first.properties.generalCategory {
    case .control, .format: return true
    default: return false
    }
}

/// Split `text` into the unicode key events that type it. Everything is sent
/// as literal text: a line break or tab is inserted as a character, never
/// pressed as Return or Tab, which would send a chat message, submit a form
/// or move focus into the next (possibly password) field.
///
/// AppKit turns an event that BEGINS with a control character into a command
/// (insertNewline:, insertTab:) and drops the rest of its characters, while a
/// control character inside an event is inserted as is. So no event starts
/// with one: a control character that would start a chunk ends the previous
/// chunk instead, which may then run past `size` characters but never past
/// `maxUnits` UTF-16 units; when it would, the chunk is cut before its last
/// ordinary character, which carries the controls into the next one. Only
/// control characters with no ordinary character before them (at the very
/// start of the text, or a run too long to carry) go one per event, where a
/// leading newline may act like Return in some apps.
///
/// Chunks hold at most `size` ordinary characters and `maxUnits` UTF-16
/// units and never split a Character; a single Character longer than
/// `maxUnits` goes alone.
func typingChunks(_ text: String, size: Int = 16, maxUnits: Int = typingEventUnits) -> [String] {
    let size = max(1, size)
    var chunks: [String] = []
    var current: [Character] = []
    var units = 0
    func flush() {
        if !current.isEmpty { chunks.append(String(current)) }
        current.removeAll()
        units = 0
    }
    for character in text {
        let length = character.utf16.count
        if isTypingControl(character) {
            if !current.isEmpty, units + length <= maxUnits {
                current.append(character)
                units += length
                continue
            }
            // Cut before the last ordinary character, which carries the
            // controls after it and this one into a chunk of their own.
            if let cut = current.lastIndex(where: { !isTypingControl($0) }), cut > 0 {
                let tail = Array(current[cut...])
                let tailUnits = tail.reduce(0) { $0 + $1.utf16.count }
                if tailUnits + length <= maxUnits {
                    current.removeSubrange(cut...)
                    flush()
                    current = tail + [character]
                    units = tailUnits + length
                    continue
                }
            }
            flush()
            chunks.append(String(character))
            continue
        }
        if !current.isEmpty, current.count >= size || units + length > maxUnits { flush() }
        current.append(character)
        units += length
    }
    flush()
    return chunks
}

/// Build the keystrokes for `text` and hand each one to `deliver`, which
/// decides where it goes: a single process (the agent) or the global HID tap
/// (remote control).
func synthesizeTypedText(_ text: String, deliver: (CGEvent?) -> Void) {
    let src = agentEventSource()
    for chunk in typingChunks(text) {
        var utf16 = Array(chunk.utf16)
        guard let down = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true),
              let up = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false) else { continue }
        down.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: &utf16)
        up.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: &utf16)
        deliver(down)
        deliver(up)
        usleep(8_000)
    }
}

/// A warning for `type_text` when a field that was readable before and after
/// typing does not show what was typed: its value did not change, or it lacks
/// the typed text up to the first line break or tab (a single-line field may
/// drop or convert what follows one). Nil when nothing can be said. The
/// warning says to read the field first: the keys may have arrived in part,
/// and typing the same text again could duplicate it.
func typedTextWarning(typed: String, before: String?, after: String?) -> String? {
    guard !typed.isEmpty, let before, let after else { return nil }
    let readFirst = "read it with read_text or get_app_state before typing again, "
        + "since retyping the same text could duplicate whatever did arrive"
    if after == before {
        return "warning: the field's value did not change after typing, so the keys may not have reached it; " + readFirst
    }
    let firstLine = String(typed.prefix { !["\n", "\r", "\r\n", "\t"].contains($0) })
    if !firstLine.isEmpty, !after.contains(firstLine) {
        return "warning: the field's text doesn't contain what was typed (autocorrect, a formatter or a dropped "
            + "key can cause this); " + readFirst
    }
    return nil
}

/// Keys posted to a process reach its key window, which it only has while it
/// is focused. Lend it focus for the keystrokes and hand it back after, so the
/// user's own typing keeps going to their window. Without the private focus
/// calls the keys are posted as before.
func withKeyboardFocus(pid: pid_t, window: AXUIElement?, keys: Int, _ body: () -> Void) {
    let app = AXUIElementCreateApplication(pid)
    let target = window ?? axElement(app, kAXFocusedWindowAttribute as String)
        ?? axApplicationWindows(app).first
    guard SkyLight.available, let target, let wid = SkyLight.windowID(target),
          let loan = SkyLight.borrowFocus(pid: pid, wid: wid)
    else {
        body()
        return
    }
    usleep(40_000)
    body()
    loan.giveBack(afterKeys: keys)
}

func typeText(_ text: String, pid: pid_t) {
    synthesizeTypedText(text) { post($0, to: pid) }
}
