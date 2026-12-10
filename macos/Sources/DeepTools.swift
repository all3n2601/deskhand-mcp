import AppKit
import ApplicationServices

// The deep tools: observe_app, wait_for_state, edit_text, open_resource,
// list_windows, manage_window, get_media_state and media_control. Behaviour is
// specified in docs/deep-tools.md and shared with the Rust server; the pure
// rules live in DeepLogic.swift.

// MARK: - observe_app

func observeAppResult(_ args: [String: Any]) -> [String: Any] {
    var stateArgs: [String: Any] = ["app": args["app"] as Any]
    if let query = args["query"] { stateArgs["query"] = query }
    if let max = args["max_elements"] { stateArgs["max_elements"] = max }
    guard args["app"] is String else { return textResult("error: missing required argument 'app'", isError: true) }
    let outline = toolGetAppState(stateArgs)
    if outline.hasPrefix("error:") { return textResult(outline, isError: true) }
    guard (args["screenshot"] as? Bool) ?? true else { return textResult(outline) }

    // get_app_state already resolved and policy-checked the app; reuse its pid.
    guard let raw = lastAppStateArgs?["app"] as? String, let pid = pid_t(raw) else {
        return textResult(outline + "\n\nnote: no capture: the app could not be identified")
    }
    if let refusal = WindowParking.shared.reach(pid: pid, window: nil) {
        return textResult(outline + "\n\nnote: no capture: \(refusal)")
    }
    guard let shot = captureWindow(pid: pid, maxWidth: clampedMaxWidth(args), encoding: .png) else {
        return textResult(outline + "\n\nnote: no capture: " + captureErrorText("the app's window"))
    }
    let caption = captureMappingText(shot, label: "window")
    return [
        "content": [
            ["type": "text", "text": outline],
            ["type": "image", "data": shot.data.base64EncodedString(), "mimeType": shot.mimeType],
            ["type": "text", "text": caption],
        ],
        "isError": false,
        "structuredContent": ["ok": true, "text": caption],
    ]
}

// MARK: - wait_for_state

func toolWaitForState(_ args: [String: Any]) -> String {
    let plan: WaitPlan
    switch planWait(args) {
    case .failure(let message): return message
    case .success(let p): plan = p
    }
    let app = args["app"] as! String
    let start = Date()
    var reads = 0
    var last = ""
    while true {
        last = toolGetAppState(["app": app, "query": plan.query])
        reads += 1
        if last.hasPrefix("error:") { return last }
        let matches = filteredMatchCount(last) ?? 0
        let elapsed = Int(Date().timeIntervalSince(start) * 1000)
        if (matches > 0) == plan.appears {
            return "condition met after \(elapsed) ms (\(reads) read\(reads == 1 ? "" : "s")): \"\(plan.query)\" "
                + (plan.appears ? "appeared" : "disappeared") + "\n\n" + last
        }
        if elapsed + plan.intervalMs > plan.timeoutMs { break }
        usleep(useconds_t(plan.intervalMs) * 1000)
    }
    return "error: timeout: \"\(plan.query)\" did not \(plan.appears ? "appear" : "disappear") in \(app) within "
        + "\(plan.timeoutMs) ms (\(reads) read\(reads == 1 ? "" : "s")); last read:\n" + last
}

// MARK: - read_text

/// One range of an element's text, by AXStringForRange.
private func axStringForRange(_ el: AXUIElement, location: Int, length: Int) -> String? {
    var range = CFRange(location: location, length: length)
    guard let axRange = AXValueCreate(.cfRange, &range) else { return nil }
    var value: AnyObject?
    let err = AXUIElementCopyParameterizedAttributeValue(
        el, kAXStringForRangeParameterizedAttribute as CFString, axRange, &value)
    return err == .success ? value as? String : nil
}

/// The full text of a field, text area or document, a page at a time. It
/// reads only: the element registry (and so every id) is left as it was.
func toolReadText(_ args: [String: Any]) -> String {
    let plan: ReadTextPlan
    switch planReadText(args) {
    case .failure(let message): return message
    case .success(let p): plan = p
    }
    let id = plan.id
    if Registry.text(id) != nil {
        return "error: unsupported: \(id) is text read by OCR, not an accessibility element; zoom into its area to read it"
    }
    let el: AXUIElement
    switch Registry.fresh(id) {
    case .failure(let message): return message
    case .success(let fresh): el = fresh
    }
    let readRole = axString(el, kAXRoleAttribute as String)
    if let refusal = readTextRefusal(
        id: id, role: readRole, subrole: axString(el, kAXSubroleAttribute as String),
        listedSecure: Registry.listedSecure(id))
    {
        return refusal
    }
    let role = readRole ?? "AXUnknown"

    // A page through AXStringForRange, so a long document is not copied whole.
    if let total = axCopy(el, kAXNumberOfCharactersAttribute as String) as? Int, total >= 0 {
        let start = min(plan.offset, total)
        let end = min(total, start + plan.maxChars)
        if start == end {
            return readTextReport(id: id, role: role, total: total, offset: plan.offset, page: "", end: end)
        }
        if let first = axStringForRange(el, location: start, length: end - start),
           let read = readTextRangePage(
               start: start, maxChars: plan.maxChars, total: total, returned: Array(first.utf16),
               refetch: { length in axStringForRange(el, location: start, length: length).map { Array($0.utf16) } })
        {
            return readTextReport(id: id, role: role, total: total, offset: plan.offset, page: read.page, end: read.end)
        }
    }
    if let value = fieldText(el) {
        return readTextFromValue(id: id, role: role, value: value, plan)
    }
    if role == "AXWebArea" || isInWebContent(el) {
        return "error: unsupported: \(id) is web content that exposes no text value; read the page with browser_read"
    }
    return "error: unsupported: \(id) (\(role.replacingOccurrences(of: "AX", with: ""))) exposes no text to read"
}

// MARK: - edit_text

/// A field's text, keeping an empty value apart from one the field does not expose.
func fieldText(_ el: AXUIElement) -> String? {
    axCopy(el, kAXValueAttribute as String) as? String
}

let textRoles: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField", "AXSecureTextField"]

func toolEditText(_ args: [String: Any]) -> String {
    let plan: (id: String, mode: EditMode, text: String, verify: Bool)
    switch planEdit(args) {
    case .failure(let message): return message
    case .success(let p): plan = p
    }
    let id = plan.id
    if Registry.text(id) != nil {
        return "error: invalid_arguments: \(id) is text read by OCR, not a field — click it, then use type_text"
    }
    let el: AXUIElement
    switch Registry.fresh(id) {
    case .failure(let message): return message
    case .success(let fresh): el = fresh
    }
    if let refusal = refuseSecureFieldInput(el, id) { return refusal }
    let role = axString(el, kAXRoleAttribute as String) ?? "AXUnknown"
    // Only reachable with COMPUTER_USE_ALLOW_SECURE_FIELD_INPUT=1; its value is still never echoed.
    let secure = Registry.listedSecure(id)
        || isSecureField(role: role, subrole: axString(el, kAXSubroleAttribute as String))
    let shown = { (value: String) in editTextShownValue(value, secure: secure) }
    var settable: DarwinBoolean = false
    AXUIElementIsAttributeSettable(el, kAXValueAttribute as CFString, &settable)
    guard textRoles.contains(role) || settable.boolValue else {
        return "error: invalid_arguments: \(id) is a \(role.replacingOccurrences(of: "AX", with: "")), not a text field"
    }
    let current = fieldText(el) ?? ""
    let expected = editTarget(plan.mode, current: current, text: plan.text)
    if plan.mode == .append, plan.text.isEmpty {
        return "appended nothing to \(id): text was empty; value is \(shown(current))"
    }

    func finish(_ route: String) -> String? {
        let head = "\(plan.mode.verb) \(id) via \(route)"
        guard plan.verify else { return head + "; not verified (verify was false)" }
        // The app may apply the change a moment after accepting it.
        var actual: String?
        for attempt in 0..<4 {
            if attempt > 0 { usleep(120_000) }
            actual = fieldText(el)
            if actual == expected { break }
        }
        guard let actual else { return head + "; not verified: the field does not expose its value" }
        if actual == expected { return head + "; verified: value is now \(shown(actual))" }
        return nil
    }

    var route = "accessibility"
    // Web pages often accept an accessibility write and then ignore it (their
    // own state never sees it), so they are typed into.
    if !isInWebContent(el), settable.boolValue,
       AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, expected as CFString) == .success,
       let done = finish(route)
    {
        return done
    }

    route = "keystrokes"
    guard let pid = pidOf(el) else { return "error: could not identify the app that owns \(id)" }
    let window = axElement(el, kAXWindowAttribute as String)
    if let refusal = WindowParking.shared.reach(pid: pid, window: window) { return "error: cannot type: \(refusal)" }
    AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    usleep(60_000)
    let now = fieldText(el) ?? current
    let length = (now as NSString).length
    var range = plan.mode == .append ? CFRange(location: length, length: 0) : CFRange(location: 0, length: length)
    let selected = AXValueCreate(.cfRange, &range).map {
        AXUIElementSetAttributeValue(el, kAXSelectedTextRangeAttribute as CFString, $0) == .success
    } ?? false
    var keyError: String?
    withKeyboardFocus(pid: pid, window: window, keys: plan.text.count + 2) {
        if !selected {
            keyError = plan.mode == .append ? pressKey("down", modifiers: ["cmd"], pid: pid)
                : pressKey("a", modifiers: ["cmd"], pid: pid)
            usleep(40_000)
        }
        if expected.isEmpty {
            if length > 0 { keyError = keyError ?? pressKey("delete", modifiers: [], pid: pid) }
        } else {
            typeText(plan.text, pid: pid)
        }
    }
    if let keyError { return "error: could not edit \(id): \(keyError)" }
    usleep(100_000)
    if let done = finish(route) { return done }
    let actual = fieldText(el) ?? ""
    return fail(
        .verificationFailed,
        "\(id) holds \(shown(actual)) after writing via \(route), expected \(shown(expected))",
        target: id,
        route: route,
        recoveryHint: "Re-read the field before trying again.")
}

// MARK: - open_resource

/// Run an NSWorkspace open and wait for its completion handler.
func workspaceOpen(_ url: URL, app: URL?, activate: Bool) -> Result<NSRunningApplication?, String> {
    let config = NSWorkspace.OpenConfiguration()
    config.activates = activate
    let done = DispatchSemaphore(value: 0)
    var outcome: Result<NSRunningApplication?, String> = .failure("timed out after 20 s")
    let finish: (NSRunningApplication?, Error?) -> Void = { running, error in
        outcome = error.map { .failure($0.localizedDescription) } ?? .success(running)
        done.signal()
    }
    DispatchQueue.main.async {
        if let app {
            NSWorkspace.shared.open([url], withApplicationAt: app, configuration: config, completionHandler: finish)
        } else {
            NSWorkspace.shared.open(url, configuration: config, completionHandler: finish)
        }
    }
    _ = done.wait(timeout: .now() + 20)
    return outcome
}

func appIdentity(_ url: URL) -> (name: String, id: String) {
    let bundle = Bundle(url: url)
    let name = bundle?.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String
        ?? bundle?.object(forInfoDictionaryKey: "CFBundleName") as? String
        ?? url.deletingPathExtension().lastPathComponent
    return (name, bundle?.bundleIdentifier ?? name)
}

func toolOpenResource(_ args: [String: Any]) -> String {
    guard let raw = args["resource"] as? String else { return "error: missing required argument 'resource'" }
    let target: ResourceTarget
    switch resolveResource(raw) {
    case .failure(let message): return message
    case .success(let t): target = t
    }
    let activate = (args["activate"] as? Bool) ?? false
    if activate, BackgroundOnly.isEnabled { return BackgroundOnly.refusal("open a resource and activate its app") }
    let url: URL
    switch target {
    case .web(let u, let host):
        url = u
        if let host, let refusal = PolicyStore.checkSite(host: host) { return refusal }
    case .file(let u):
        url = u
    }

    var appURL: URL?
    if let query = (args["app"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !query.isEmpty {
        appURL = resolveApp(query)?.app.bundleURL ?? installedAppURL(query)
        guard appURL != nil else {
            return "error: no installed app matching \(query) — pass an app name, bundle id, or .app path"
        }
    }
    let handler = appURL ?? NSWorkspace.shared.urlForApplication(toOpen: url)
    if let handler {
        let who = appIdentity(handler)
        if let refusal = PolicyStore.checkApp(name: who.name, id: who.id) { return refusal }
    }
    switch workspaceOpen(url, app: appURL, activate: activate) {
    case .failure(let reason):
        return "error: could not open \(raw): \(reason)"
    case .success(let running):
        let name = running?.localizedName ?? handler.map { appIdentity($0).name }
        let place = appURL != nil ? "in \(name ?? "the app")" : "with the default app\(name.map { " (\($0))" } ?? "")"
        let pid = running.map { ", pid \($0.processIdentifier)" } ?? ""
        return "opened \(raw) \(place) \(activate ? "and activated it" : "in the background")\(pid)"
    }
}

// MARK: - list_windows / manage_window

func windowLine(_ index: Int, _ window: AXUIElement, main: AXUIElement?, focused: AXUIElement?) -> String {
    let title = axString(window, kAXTitleAttribute as String) ?? ""
    var line = "window \(index): \"\(truncate(title.isEmpty ? "<untitled>" : title, 100))\""
    if let p = axPoint(window, kAXPositionAttribute as String) { line += " at (\(Int(p.x)), \(Int(p.y)))" }
    if let s = axSize(window, kAXSizeAttribute as String) { line += " size \(Int(s.width))×\(Int(s.height))" }
    if let main, CFEqual(main, window) { line += " main" }
    if let focused, CFEqual(focused, window) { line += " focused" }
    if axBool(window, kAXMinimizedAttribute as String) == true { line += " minimized" }
    if axBool(window, "AXFullScreen") == true { line += " fullscreen" }
    return line
}

func appWindows(_ query: String) -> Result<(app: NSRunningApplication, ax: AXUIElement, windows: [AXUIElement]), String> {
    guard let resolved = resolveApp(query) else { return .failure("error: no running app matching \(query)") }
    if let refusal = PolicyStore.checkApp(resolved.app) { return .failure(refusal) }
    let ax = AXUIElementCreateApplication(resolved.app.processIdentifier)
    // Right after a window is restored or created the app can list none for a
    // moment; look again briefly before reporting that it has no windows.
    var windows = axApplicationWindows(ax)
    let deadline = Date().addingTimeInterval(1)
    while windows.isEmpty, Date() < deadline {
        usleep(150_000)
        windows = axApplicationWindows(ax)
    }
    return .success((resolved.app, ax, windows))
}

func toolListWindows(_ args: [String: Any]) -> String {
    guard let query = args["app"] as? String else { return "error: missing required argument 'app'" }
    switch appWindows(query) {
    case .failure(let message): return message
    case .success(let found):
        let main = axElement(found.ax, kAXMainWindowAttribute as String)
        let focused = axElement(found.ax, kAXFocusedWindowAttribute as String)
        var lines = ["\(found.app.localizedName ?? query) pid=\(found.app.processIdentifier) windows=\(found.windows.count)"]
        for (i, w) in found.windows.enumerated() { lines.append(windowLine(i, w, main: main, focused: focused)) }
        if found.windows.isEmpty { lines.append("(no windows — open_resource or open_app can create one)") }
        return lines.joined(separator: "\n")
    }
}

func toolManageWindow(_ args: [String: Any]) -> String {
    guard let query = args["app"] as? String else { return "error: missing required argument 'app'" }
    guard let action = args["action"] as? String else { return "error: missing required argument 'action'" }
    guard ["minimize", "restore", "move", "resize", "close"].contains(action) else {
        return "error: invalid_arguments: action must be minimize, restore, move, resize or close"
    }
    func number(_ key: String) -> Double? {
        guard let v = (args[key] as? NSNumber)?.doubleValue, v.isFinite else { return nil }
        return v
    }
    var point: CGPoint?
    var size: CGSize?
    if action == "move" {
        guard let x = number("x"), let y = number("y") else {
            return "error: invalid_arguments: move needs finite x and y"
        }
        point = CGPoint(x: x, y: y)
    }
    if action == "resize" {
        guard let w = number("width"), let h = number("height"), w > 0, h > 0 else {
            return "error: invalid_arguments: resize needs a positive width and height"
        }
        size = CGSize(width: w, height: h)
    }
    let found: (app: NSRunningApplication, ax: AXUIElement, windows: [AXUIElement])
    switch appWindows(query) {
    case .failure(let message): return message
    case .success(let f): found = f
    }
    let index = (args["window"] as? Int) ?? 0
    let name = found.app.localizedName ?? query
    guard index >= 0, index < found.windows.count else {
        return "error: not_found: window \(index) is out of range — \(name) has \(found.windows.count) window"
            + (found.windows.count == 1 ? "" : "s")
    }
    let window = found.windows[index]
    func settable(_ attr: String) -> Bool {
        var flag: DarwinBoolean = false
        return AXUIElementIsAttributeSettable(window, attr as CFString, &flag) == .success && flag.boolValue
    }
    func describe(_ note: String = "") -> String {
        windowLine(index, window, main: axElement(found.ax, kAXMainWindowAttribute as String),
                   focused: axElement(found.ax, kAXFocusedWindowAttribute as String)) + note
    }
    let minimized = axBool(window, kAXMinimizedAttribute as String) == true

    switch action {
    case "minimize", "restore":
        let want = action == "minimize"
        if minimized == want { return "already \(want ? "minimized" : "restored"): " + describe() }
        guard settable(kAXMinimizedAttribute as String) else {
            return "error: unsupported: \(name) does not let window \(index) be \(want ? "minimized" : "restored")"
        }
        AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, want as CFBoolean)
        let ok = waitUntil(2) { axBool(window, kAXMinimizedAttribute as String) == want }
        if !ok {
            return fail(
                .verificationFailed,
                "window \(index) is still \(want ? "not minimized" : "minimized")",
                target: "window \(index)",
                route: "accessibility",
                changed: false,
                recoveryHint: "Read the window again before retrying.")
        }
        if !want {
            // A background app can take a window out of the Dock without
            // showing it again; making it the main window orders it back in.
            AXUIElementSetAttributeValue(window, kAXMainAttribute as CFString, kCFBooleanTrue)
            let shown = waitUntil(1.5) { axApplicationWindows(found.ax).contains { CFEqual($0, window) } }
            if !shown {
                return fail(
                    .verificationFailed,
                    "window \(index) left the Dock but \(name) did not show it again; it reappears when the user switches to \(name)",
                    target: "window \(index)",
                    route: "accessibility",
                    changed: false,
                    recoveryHint: "Ask the user to switch to \(name) before retrying.")
            }
        }
        return "\(want ? "minimized" : "restored"): " + describe()
    case "move", "resize":
        let attr = action == "move" ? kAXPositionAttribute as String : kAXSizeAttribute as String
        if minimized { return "error: invalid_arguments: window \(index) is minimized — restore it first" }
        guard settable(attr) else { return "error: unsupported: \(name) does not let window \(index) be \(action)d" }
        var p = point ?? .zero
        var s = size ?? .zero
        guard let value = action == "move" ? AXValueCreate(.cgPoint, &p) : AXValueCreate(.cgSize, &s) else {
            return "error: could not build the \(action) value"
        }
        let err = AXUIElementSetAttributeValue(window, attr as CFString, value)
        guard err == .success else { return "error: could not \(action) window \(index) (AX error \(err.rawValue))" }
        usleep(150_000)
        var note = ""
        if action == "move", let now = axPoint(window, attr), abs(now.x - p.x) > 2 || abs(now.y - p.y) > 2 {
            note = " (note: asked for (\(Int(p.x)), \(Int(p.y))); the system placed it at (\(Int(now.x)), \(Int(now.y))))"
        }
        if action == "resize", let now = axSize(window, attr), abs(now.width - s.width) > 2 || abs(now.height - s.height) > 2 {
            note = " (note: asked for \(Int(s.width))×\(Int(s.height)); the app limited it to \(Int(now.width))×\(Int(now.height)))"
        }
        return "\(action == "move" ? "moved" : "resized"): " + describe(note)
    default: // close
        guard let button = axElement(window, kAXCloseButtonAttribute as String) else {
            return "error: unsupported: window \(index) of \(name) has no close button"
        }
        let title = axString(window, kAXTitleAttribute as String) ?? "<untitled>"
        guard AXUIElementPerformAction(button, kAXPressAction as CFString) == .success else {
            return "error: could not press the close button of window \(index)"
        }
        // One absence is not enough: TextEdit can drop a closing window from
        // the list and put it back a moment later. Success means it stayed gone.
        let gone = waitUntil(2.5) {
            if axApplicationWindows(found.ax).contains(where: { CFEqual($0, window) }) { return false }
            usleep(150_000)
            return !axApplicationWindows(found.ax).contains { CFEqual($0, window) }
        }
        if gone { return "closed window \(index) \"\(truncate(title, 100))\"" }
        let sheet = axChildren(window).first { axString($0, kAXRoleAttribute as String) == "AXSheet" }
        if sheet != nil {
            return "window \(index) \"\(truncate(title, 100))\" asked something before closing (a sheet opened) — "
                + "read it with get_app_state and ask the user before choosing"
        }
        return fail(
            .verificationFailed,
            "pressed close but window \(index) \"\(truncate(title, 100))\" is still open",
            target: "window \(index)",
            route: "accessibility",
            changed: false,
            recoveryHint: "Read the window again before closing it again.")
    }
}

// MARK: - get_media_state / media_control

func readMedia(_ app: String) -> Result<(state: MediaState, name: String), String> {
    let outline = toolGetAppState(["app": app, "max_elements": 3000])
    if outline.hasPrefix("error:") { return .failure(outline) }
    let name = resolveApp(app)?.app.localizedName ?? app
    return .success((parseMediaState(outline), name))
}

func toolGetMediaState(_ args: [String: Any]) -> String {
    guard let app = args["app"] as? String else { return "error: missing required argument 'app'" }
    switch readMedia(app) {
    case .failure(let message): return message
    case .success(let read): return read.state.describe(app: read.name)
    }
}

func toolMediaControl(_ args: [String: Any]) -> String {
    guard let app = args["app"] as? String else { return "error: missing required argument 'app'" }
    guard let raw = args["action"] as? String else { return "error: missing required argument 'action'" }
    guard let action = MediaAction(rawValue: raw.lowercased()) else {
        return "error: invalid_arguments: action must be one of "
            + MediaAction.allCases.map(\.rawValue).joined(separator: ", ")
    }
    let read: (state: MediaState, name: String)
    switch readMedia(app) {
    case .failure(let message): return message
    case .success(let r): read = r
    }
    let playback = action.isPlayback
    let current = playback ? read.state.playing : read.state.muted
    guard let control = playback ? read.state.playControl : read.state.muteControl else {
        return "error: not_found: no \(playback ? "play/pause" : "mute") control in \(read.name) — "
            + "the player may hide its controls until hovered; check with observe_app"
    }
    let words = playback ? ("playing", "paused") : ("muted", "unmuted")
    guard let wanted = action.wanted(current) else {
        return "error: could not tell whether \(read.name) is \(words.0); press [\(control.id)] with click instead"
    }
    if current == wanted { return "already \(wanted ? words.0 : words.1)\n" + read.state.describe(app: read.name) }

    let element = Registry.get(control.id)
    let pressed = toolClick(["element_id": control.id])
    if pressed.hasPrefix("error:") { return pressed }
    var after = read.state
    func settle() {
        for _ in 0..<3 {
            usleep(500_000)
            guard case .success(let again) = readMedia(app) else { continue }
            after = again.state
            if (playback ? after.playing : after.muted) == wanted { break }
        }
    }
    settle()
    // Web content takes a real click, which some players ignore when their
    // window is in the background; their accessibility press may still work.
    if (playback ? after.playing : after.muted) != wanted, let element,
       axActions(element).contains(kAXPressAction as String),
       AXUIElementPerformAction(element, kAXPressAction as CFString) == .success
    {
        settle()
    }
    let now = playback ? after.playing : after.muted
    let label = "[\(control.id)] \"\(control.label)\""
    guard now == wanted else {
        let still = now.map { $0 ? words.0 : words.1 } ?? "unknown"
        return fail(
            .verificationFailed,
            "pressed \(label) but \(playback ? "playback" : "mute") is still \(still)",
            target: control.id,
            route: "accessibility",
            changed: false,
            recoveryHint: "Re-read the player before pressing the control again.")
    }
    return "\(wanted ? words.0 : words.1): pressed \(label); now " + after.describe(app: read.name)
}
