import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import Foundation
import ScreenCaptureKit

// MARK: - Additional input synthesis

func postRightClick(at point: CGPoint, pid: pid_t) {
    CursorOverlay.shared.press(at: point)
    let src = agentEventSource()
    post(CGEvent(mouseEventSource: src, mouseType: .rightMouseDown, mouseCursorPosition: point, mouseButton: .right), to: pid)
    post(CGEvent(mouseEventSource: src, mouseType: .rightMouseUp, mouseCursorPosition: point, mouseButton: .right), to: pid)
}

func postDrag(from start: CGPoint, to end: CGPoint, pid: pid_t) {
    let src = agentEventSource()
    // Deliver a move to the press location first: many views only begin drag
    // tracking when the press arrives where the pointer already is, and without
    // it the gesture degrades into a plain click. It is a synthetic move sent
    // to that app only, so the user's real cursor stays put.
    post(CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: start, mouseButton: .left), to: pid)
    usleep(80_000)
    post(CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: start, mouseButton: .left), to: pid)
    usleep(80_000)
    // Interpolate: a single jump often reads as a click, since many views need
    // intermediate drag events to start tracking.
    let steps = 24
    for i in 1...steps {
        let t = Double(i) / Double(steps)
        let point = CGPoint(x: start.x + (end.x - start.x) * t, y: start.y + (end.y - start.y) * t)
        post(CGEvent(mouseEventSource: src, mouseType: .leftMouseDragged, mouseCursorPosition: point, mouseButton: .left), to: pid)
        usleep(15_000)
    }
    usleep(80_000)
    post(CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: end, mouseButton: .left), to: pid)
}

// MARK: - Additional tools

func resolvePoint(_ args: [String: Any], xKey: String, yKey: String, idKey: String) -> Result<CGPoint, String> {
    if let id = args[idKey] as? String {
        return Registry.point(id)
    }
    if let x = args[xKey] as? Double, let y = args[yKey] as? Double {
        guard x.isFinite, y.isFinite,
              Int(exactly: x.rounded(.towardZero)) != nil,
              Int(exactly: y.rounded(.towardZero)) != nil else {
            return .failure("error: coordinates must be finite and representable as integers")
        }
        return .success(CGPoint(x: x, y: y))
    }
    return .failure("error: provide either \(idKey), or both \(xKey) and \(yKey)")
}

func toolRightClick(_ args: [String: Any]) -> String {
    let point: CGPoint
    switch resolvePoint(args, xKey: "x", yKey: "y", idKey: "element_id") {
    case .failure(let message):
        return message
    case .success(let resolved):
        point = resolved
    }
    if RemoteControl.isEnabled {
        RemoteControl.click(at: point, button: .right)
        return "right-clicked at (\(Int(point.x)), \(Int(point.y)))"
    }
    let element = (args["element_id"] as? String).flatMap { Registry.get($0) }
    let target: WindowTarget?
    if let element {
        target = windowTarget(for: element)
    } else {
        switch resolveTargetPid(args) {
        case .failure(let message):
            return message
        case .success(let pid):
            target = pid.flatMap { windowTarget(forPid: $0, containing: point) }
        }
    }
    if let target, backgroundRightClick(target, at: point) {
        return "right-clicked at (\(Int(point.x)), \(Int(point.y))) in background"
    }
    // The accessibility way to open a context menu, with no pointer at all.
    if let element, axActions(element).contains(kAXShowMenuAction as String),
       AXUIElementPerformAction(element, kAXShowMenuAction as CFString) == .success
    {
        return "opened the context menu of \(args["element_id"] as? String ?? "the element") via AXShowMenu"
    }
    guard let pid = target?.pid ?? element.flatMap({ pidOf($0) }) else {
        return refuseGlobalInput(
            "right-click (\(Int(point.x)), \(Int(point.y)))",
            "No app window was found there. Pass `app`, or use an element_id from get_app_state.")
    }
    postRightClick(at: point, pid: pid)
    return "right-clicked at (\(Int(point.x)), \(Int(point.y))) by posting to pid \(pid)"
}

/// Move the pointer without pressing. Hover-revealed UI (menus, toolbars that
/// appear on mouse-over, tooltips) has no accessibility action to invoke, so a
/// model needs a way to park the pointer and then look again.
func backgroundHover(_ target: WindowTarget, at point: CGPoint) -> Bool {
    guard SkyLight.available else { return false }
    CursorOverlay.shared.show(at: point)
    guard let loan = SkyLight.borrowFocus(pid: target.pid, wid: target.wid) else { return false }
    defer { loan.giveBack() }
    usleep(60_000)
    clickGroupCounter += 1
    let src = agentEventSource()
    guard let move = CGEvent(mouseEventSource: src, mouseType: .mouseMoved,
                             mouseCursorPosition: point, mouseButton: .left)
    else { return false }
    SkyLight.postMouse(move, pid: target.pid, wid: target.wid, windowOrigin: target.origin,
                       screen: point, clickState: 0, button: 0, subtype: 3, groupID: clickGroupCounter)
    return true
}

func toolHover(_ args: [String: Any]) -> String {
    let point: CGPoint
    switch resolvePoint(args, xKey: "x", yKey: "y", idKey: "element_id") {
    case .failure(let message):
        return message
    case .success(let resolved):
        point = resolved
    }
    if RemoteControl.isEnabled {
        RemoteControl.move(to: point)
        return "moved the pointer to (\(Int(point.x)), \(Int(point.y)))"
    }
    let element = (args["element_id"] as? String).flatMap { Registry.get($0) }
    let target: WindowTarget?
    if let element {
        target = windowTarget(for: element)
    } else if let under = windowTarget(under: point) {
        target = under
    } else {
        switch resolveTargetPid(args) {
        case .failure(let message):
            return message
        case .success(let pid):
            target = pid.flatMap { windowTarget(forPid: $0, containing: point) }
        }
    }
    if let target, backgroundHover(target, at: point) {
        return "hovering at (\(Int(point.x)), \(Int(point.y))) in background — call get_app_state or screenshot to see what appeared"
    }
    guard let pid = target?.pid ?? element.flatMap({ pidOf($0) }) else {
        return refuseGlobalInput(
            "hover at (\(Int(point.x)), \(Int(point.y)))",
            "No app window was found there. Pass `app`, or use an element_id from get_app_state.")
    }
    CursorOverlay.shared.show(at: point)
    post(CGEvent(mouseEventSource: agentEventSource(), mouseType: .mouseMoved,
                 mouseCursorPosition: point, mouseButton: .left), to: pid)
    return "hovering at (\(Int(point.x)), \(Int(point.y))) by posting to pid \(pid) — call get_app_state or screenshot to see what appeared"
}

/// Blocks the request loop on purpose: the client is waiting on this call, and
/// a pause the model asked for is exactly the time nothing else should happen.
func toolWait(_ args: [String: Any], isCancelled: () -> Bool = { false }) -> String {
    let requested = (args["seconds"] as? Double) ?? 1
    guard requested.isFinite, requested > 0 else { return "error: seconds must be a positive number" }
    let seconds = min(requested, 30)
    let deadline = ProcessInfo.processInfo.systemUptime + seconds
    while ProcessInfo.processInfo.systemUptime < deadline {
        if isCancelled() { return "error: cancelled: wait was cancelled" }
        let remaining = deadline - ProcessInfo.processInfo.systemUptime
        usleep(useconds_t(min(0.05, max(0, remaining)) * 1_000_000))
    }
    return "waited \(String(format: "%.1f", seconds))s" + (seconds < requested ? " (capped at 30s)" : "")
}

func toolDrag(_ args: [String: Any]) -> String {
    let start: CGPoint
    switch resolvePoint(args, xKey: "from_x", yKey: "from_y", idKey: "from_element_id") {
    case .failure(let message):
        return message
    case .success(let resolved):
        start = resolved
    }
    let end: CGPoint
    switch resolvePoint(args, xKey: "to_x", yKey: "to_y", idKey: "to_element_id") {
    case .failure(let message):
        return message
    case .success(let resolved):
        end = resolved
    }
    if RemoteControl.isEnabled {
        RemoteControl.drag(from: start, to: end)
        return "dragged (\(Int(start.x)), \(Int(start.y))) → (\(Int(end.x)), \(Int(end.y)))"
    }
    let element = (args["from_element_id"] as? String).flatMap { Registry.get($0) }
    let underStart = windowTarget(under: start)
    let target: WindowTarget?
    if let element {
        target = windowTarget(for: element)
    } else if let query = args["app"] as? String {
        // Resolve the named app directly — never fall through to Registry.targetPid.
        guard let resolved = resolveApp(query) else {
            return "error: no running app matching \(query)"
        }
        let appPid = resolved.app.processIdentifier
        target = underStart.flatMap { $0.pid == appPid ? $0 : nil }
            ?? windowTarget(forPid: appPid, containing: start)
    } else {
        target = underStart
    }
    // Reject element→element drags across windows even when the destination
    // center still lies inside the source frame (overlapping windows).
    if let target,
       let toElementID = args["to_element_id"] as? String,
       let destinationElement = Registry.get(toElementID),
       let destination = windowTarget(for: destinationElement),
       destination.pid != target.pid || destination.wid != target.wid
    {
        return "error: cross-window drag is not supported — keep the drag inside one window"
    }
    // Only treat as cross-window when the endpoint is outside the source frame.
    // `windowTarget(under:)` is frontmost-first, so using it for every drag would
    // reject legitimate background drags under an occluding window.
    if let target, !target.frame.contains(end) {
        if let dest = windowTarget(under: end), dest.wid != target.wid || dest.pid != target.pid {
            return "error: cross-window drag is not supported — keep the drag inside one window"
        }
        if windowTarget(under: end) == nil {
            return "error: drag destination is outside the source window"
        }
    }
    if let target, backgroundDrag(target, from: start, to: end) {
        return "dragged from (\(Int(start.x)), \(Int(start.y))) to (\(Int(end.x)), \(Int(end.y))) in background"
    }
    guard let pid = target?.pid else {
        return refuseGlobalInput(
            "drag there",
            "Drags must start in a window of a known app and stay inside it; dragging between apps or "
                + "onto the desktop needs the real pointer. Use from_element_id, or pass `app`.")
    }
    postDrag(from: start, to: end, pid: pid)
    return "dragged from (\(Int(start.x)), \(Int(start.y))) to (\(Int(end.x)), \(Int(end.y))) by posting to pid \(pid)"
}

/// Refuse to write into a macOS password field unless explicitly allowed.
///
/// A password input reports the role `AXSecureTextField`, or (NSSecureTextField
/// itself, and web password inputs) `AXTextField` with that subrole. Driving one
/// from an agent means a credential is being produced by a model and typed
/// somewhere the user cannot see it echoed, and the transcript may keep it —
/// so the default is to stop and let the human type it. Operator-style agents
/// take the same line and hand control back at password prompts.
///
/// A field the last snapshot listed as a password field counts as one, and
/// a field whose role cannot be read is refused rather than assumed safe.
/// `id` is an element id, or a description such as "the field that has focus".
///
/// Set `COMPUTER_USE_ALLOW_SECURE_FIELD_INPUT=1` to opt out.
func refuseSecureFieldInput(_ element: AXUIElement, _ id: String) -> String? {
    switch secureInputDecision(
        role: axString(element, kAXRoleAttribute as String),
        subrole: axString(element, kAXSubroleAttribute as String),
        listedSecure: Registry.listedSecure(id),
        allowed: secureFieldInputAllowed())
    {
    case .allow: return nil
    case .refuseUnconfirmed: return unconfirmedSecureFieldRefusal(id)
    case .handBack: break
    }

    // Hand back rather than just refusing. Operator-class agents solve password
    // prompts by pausing and giving the human the keyboard — the credential is
    // never produced by the model and never lands in the transcript — and a
    // refusal the user cannot act on just strands the task. So put the caret in
    // the field and bring its app forward: the user can type immediately, and
    // the agent picks the task back up afterwards.
    if BackgroundOnly.isEnabled { return BackgroundOnly.refusal("hand \(id), a password field, to the user") }
    AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    var handedBackTo = "the app"
    if let pid = pidOf(element),
        let app = NSRunningApplication(processIdentifier: pid)
    {
        DispatchQueue.main.sync { app.activate(options: []) }
        handedBackTo = app.localizedName ?? handedBackTo
    }
    return "handed control to the user: \(id) is a password field, so it was focused in "
        + "\(handedBackTo) and brought to the front for them to type into. The credential is "
        + "deliberately not routed through the model. Tell the user it is ready, wait for them to "
        + "say they are done, then continue — do not retry this call. "
        + "(COMPUTER_USE_ALLOW_SECURE_FIELD_INPUT=1 lets the agent type throwaway credentials.)"
}

/// COMPUTER_USE_ALLOW_SECURE_FIELD_INPUT=1: the user lets the agent type into password fields.
func secureFieldInputAllowed() -> Bool {
    Identity.current.tunable("ALLOW_SECURE_FIELD_INPUT") == "1"
}

/// Refuse to type when the element that has keyboard focus in `pid` is a
/// password field (or cannot be confirmed not to be one), whatever element_id
/// named: keys land where focus is.
func refuseFocusedSecureFieldInput(pid: pid_t) -> String? {
    let focused = axElement(AXUIElementCreateApplication(pid), kAXFocusedUIElementAttribute as String)
    let facts = focused.map {
        (role: axString($0, kAXRoleAttribute as String), subrole: axString($0, kAXSubroleAttribute as String))
    }
    guard let focused, focusedFieldDecision(focused: facts, allowed: secureFieldInputAllowed()) != .allow
    else { return nil }
    return refuseSecureFieldInput(focused, "the field that has focus")
}

func toolSetValue(_ args: [String: Any]) -> String {
    guard let id = args["element_id"] as? String else { return "error: missing required argument 'element_id'" }
    guard let value = args["value"] as? String else { return "error: missing required argument 'value'" }
    let el: AXUIElement
    switch Registry.fresh(id) {
    case .failure(let message):
        return message
    case .success(let fresh):
        el = fresh
    }
    if let refusal = refuseSecureFieldInput(el, id) { return refusal }
    // Setting AXValue replaces field contents atomically, which is far more
    // reliable than select-all-then-type for long strings.
    let err = AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, value as CFString)
    if err != .success {
        return "error: could not set value on \(id) (AX error \(err.rawValue)); try click + type_text instead"
    }
    return "set \(id) to \(value.count) characters"
}

func toolSelectText(_ args: [String: Any]) -> String {
    guard let id = args["element_id"] as? String else { return "error: missing required argument 'element_id'" }
    let el: AXUIElement
    switch Registry.fresh(id) {
    case .failure(let message):
        return message
    case .success(let fresh):
        el = fresh
    }

    let text = axString(el, kAXValueAttribute as String) ?? ""
    let start = (args["start"] as? Int) ?? 0
    // Accessibility text ranges count UTF-16 units, as read_text's offsets do.
    let length = (args["length"] as? Int) ?? max(0, text.utf16.count - start)
    var range = CFRange(location: start, length: length)
    guard let axRange = AXValueCreate(.cfRange, &range) else { return "error: could not build range" }

    let err = AXUIElementSetAttributeValue(el, kAXSelectedTextRangeAttribute as CFString, axRange)
    if err != .success { return "error: could not select text on \(id) (AX error \(err.rawValue))" }
    let selected = axString(el, kAXSelectedTextAttribute as String) ?? ""
    return "selected \(selected.count) characters in \(id)"
}
