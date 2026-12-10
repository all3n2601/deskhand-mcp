import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import Foundation
import ScreenCaptureKit

// MARK: - Tool implementations

func toolListApps() -> String {
    var out: [String] = []
    let apps = NSWorkspace.shared.runningApplications
        .filter { $0.activationPolicy == .regular }
        .sorted { ($0.localizedName ?? "") < ($1.localizedName ?? "") }

    // Several instances of one app (two Chrome profiles, say) share a name and
    // bundle id: each such row also carries its main window title, and a closing
    // note says how a name resolves, as the Rust server does (#29).
    let key = { (app: NSRunningApplication) in app.bundleIdentifier ?? app.localizedName ?? "?" }
    var instances: [String: [pid_t]] = [:]
    for app in apps { instances[key(app), default: []].append(app.processIdentifier) }

    for app in apps {
        let ax = AXUIElementCreateApplication(app.processIdentifier)
        let windows = axApplicationWindows(ax)
        var line = "\(app.localizedName ?? "?")  [\(app.bundleIdentifier ?? "-")]  pid=\(app.processIdentifier)  windows=\(windows.count)"
        if instances[key(app)]!.count > 1 {
            let main = axElement(ax, kAXMainWindowAttribute as String) ?? windows.first
            if let title = main.flatMap({ axString($0, kAXTitleAttribute as String) }), !title.isEmpty {
                let escaped = truncate(title, 80)
                    .replacingOccurrences(of: "[", with: "\\[").replacingOccurrences(of: "]", with: "\\]")
                line += "  window=\"\(escaped)\""
            }
        }
        if app.isActive { line += "  FRONTMOST" }
        out.append(line)
    }
    var noted: Set<String> = []
    for app in apps {
        let pids = instances[key(app)]!
        guard pids.count > 1, noted.insert(key(app)).inserted else { continue }
        out.append("note: \(pids.count) instances of \(app.localizedName ?? key(app)) are running (pids "
            + pids.map(String.init).joined(separator: ", ")
            + "); by name, get_app_state picks the frontmost one with windows, so pass the pid to choose")
    }
    return out.isEmpty ? "No apps found." : out.joined(separator: "\n")
}

/// Resolve an installed application without launching it. Accept a bundle id,
/// an application path, or the same human name Finder/Launch Services uses.
func installedAppURL(_ query: String) -> URL? {
    let value = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !value.isEmpty else { return nil }
    let expanded = NSString(string: value).expandingTildeInPath
    if FileManager.default.fileExists(atPath: expanded) {
        let url = URL(fileURLWithPath: expanded)
        return url.pathExtension.lowercased() == "app" ? url : nil
    }
    if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: value) { return url }
    if let path = NSWorkspace.shared.fullPath(forApplication: value) { return URL(fileURLWithPath: path) }
    return nil
}

/// Launch an installed app without stealing focus by default. `activate: true`
/// is explicit and therefore subject to the background-only foreground guard.
func toolOpenApp(_ args: [String: Any]) -> String {
    guard let query = args["app"] as? String, !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
        return "error: missing required argument 'app'"
    }
    let activate = (args["activate"] as? Bool) ?? false
    if activate, BackgroundOnly.isEnabled { return BackgroundOnly.refusal("open and activate an app") }
    let waitMs = args["wait_for_window_ms"] as? Int
    if args["wait_for_window_ms"] != nil && waitMs == nil {
        return "error: invalid_arguments: wait_for_window_ms must be an integer from 0 to 30000"
    }
    if let waitMs, waitMs < 0 || waitMs > 30000 {
        return "error: invalid_arguments: wait_for_window_ms must be an integer from 0 to 30000"
    }

    let runningApps = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }
    let candidates = runningApps.map { app in
        OpenCandidate(
            name: app.localizedName ?? "?",
            bundleID: app.bundleIdentifier ?? app.localizedName ?? "?",
            pid: app.processIdentifier,
            windows: axApplicationWindows(AXUIElementCreateApplication(app.processIdentifier)).count,
            frontmost: app.isActive)
    }
    let running: NSRunningApplication?
    switch chooseOpenTarget(query, candidates) {
    case .several(let matches):
        return ambiguousOpenMessage(query, matches)
    case .none:
        running = nil
    case .one(let chosen):
        running = runningApps.first { $0.processIdentifier == chosen.pid }
    }

    if let running {
        if let refusal = PolicyStore.checkApp(running) { return refusal }
        if activate {
            DispatchQueue.main.sync { running.activate(options: []) }
            return finishOpen("opened and activated \(running.localizedName ?? query) (already running, pid \(running.processIdentifier))", app: running, waitMs: waitMs)
        }
        return finishOpen("\(running.localizedName ?? query) is already running in the background (pid \(running.processIdentifier))", app: running, waitMs: waitMs)
    }

    guard let url = installedAppURL(query) else {
        return "error: no installed app matching \(query) — pass an app name, bundle id, or .app path"
    }
    let bundle = Bundle(url: url)
    let name = bundle?.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String
        ?? bundle?.object(forInfoDictionaryKey: "CFBundleName") as? String
        ?? url.deletingPathExtension().lastPathComponent
    let id = bundle?.bundleIdentifier ?? name
    if let refusal = PolicyStore.checkApp(name: name, id: id) { return refusal }

    do {
        let options: NSWorkspace.LaunchOptions = activate ? [] : [.withoutActivation]
        let app = try DispatchQueue.main.sync {
            try NSWorkspace.shared.launchApplication(at: url, options: options, configuration: [:])
        }
        return finishOpen("opened \(name) \(activate ? "and activated it" : "in the background") (pid \(app.processIdentifier))", app: app, waitMs: waitMs)
    } catch {
        return "error: could not open \(name): \(error.localizedDescription)"
    }
}

private func finishOpen(_ text: String, app: NSRunningApplication, waitMs: Int?) -> String {
    guard let waitMs else { return text }
    let deadline = Date().addingTimeInterval(Double(waitMs) / 1000)
    var appeared = !axApplicationWindows(AXUIElementCreateApplication(app.processIdentifier)).isEmpty
    while !appeared && Date() < deadline {
        Thread.sleep(forTimeInterval: 0.05)
        appeared = !axApplicationWindows(AXUIElementCreateApplication(app.processIdentifier)).isEmpty
    }
    return text + windowReadyLine(appeared: appeared, waitedMs: waitMs)
}

/// `max_width` for screenshot and zoom, bounded like the Rust server. 0 keeps
/// full resolution.
func clampedMaxWidth(_ args: [String: Any]) -> Int {
    min(max((args["max_width"] as? Int) ?? 1400, 0), 8000)
}

/// The arguments of the latest successful get_app_state, which `return_state`
/// repeats after an action: element ids only ever come from that snapshot, so
/// it is the app the action was aimed at. Pinned to the pid it resolved to.
var lastAppStateArgs: [String: Any]?

/// Tools that act on an app and accept `return_state`.
let statefulActions: Set<String> = [
    "click", "type_text", "press_key", "scroll", "right_click", "drag", "set_value", "hover", "select_text",
    "edit_text",
]

func toolGetAppState(_ args: [String: Any]) -> String {
    guard let query = args["app"] as? String else { return "error: missing required argument 'app'" }
    guard let resolved = resolveApp(query) else { return "error: no running app matching \(query)" }
    if let refusal = PolicyStore.checkApp(resolved.app) { return refusal }
    let ocrMode = ((args["ocr"] as? String) ?? "auto").lowercased()
    guard ["auto", "always", "never"].contains(ocrMode) else { return "error: ocr must be auto, always or never" }
    var remembered = args
    remembered["app"] = String(resolved.app.processIdentifier)
    remembered["query"] = nil
    lastAppStateArgs = remembered

    let app = resolved.app
    // Same bounds as the Rust server: a huge depth or budget can walk an
    // Electron app's tree for minutes and blow the client's context.
    let maxDepth = min(max((args["max_depth"] as? Int) ?? 18, 1), 60)
    let budget = min(max((args["max_elements"] as? Int) ?? 800, 1), 5000)
    // A query narrows what is printed, not what is read: walking only
    // max_elements and then filtering would miss every match past the cap and
    // still report "no match". max_elements caps the matches printed instead.
    let filterQuery = ((args["query"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let walkBudget = filterQuery.isEmpty ? budget : queryWalkElements

    Registry.reset()
    Registry.targetPid = app.processIdentifier
    // An Electron app builds its tree only once asked (see FullTreeRequest).
    let justAsked = FullTreeRequest.ask(app.processIdentifier)
    let ax = AXUIElementCreateApplication(app.processIdentifier)
    let all = axApplicationWindows(ax)
    var windows = Array(all.enumerated())

    var header = "\(app.localizedName ?? "?") [\(app.bundleIdentifier ?? "-")] pid=\(app.processIdentifier) frontmost=\(app.isActive) windows=\(all.count)"
    if let note = resolved.note { header += "\nnote: \(note)" }

    // Narrow to one window. "agent" is the Chrome window this server owns, which
    // keeps the tree (and any clicks derived from it) off the user's own tabs.
    var dialogOpen = false
    var dialogNames: [String] = []
    if let scope = args["window"] {
        if let name = scope as? String, name == "agent" {
            guard let agent = Chrome.agentAXWindow() else {
                return header + "\n\n(no agent window yet — call browser_open_tab first)"
            }
            windows = [(0, agent.element)]
            Registry.targetPid = agent.pid
            header += "\nscope: agent window only"
        } else if let index = scope as? Int {
            guard index >= 0, index < all.count else {
                return header + "\n\n(window \(index) is out of range)"
            }
            windows = [(index, all[index])]
            header += "\nscope: window \(index) only"
        }
    } else {
        // An alert or modal window blocks every other window of the app.
        let blocking = blockingWindows(ax, all)
        if !blocking.isEmpty, blocking.count < all.count {
            windows = windows.filter { entry in blocking.contains { CFEqual($0, entry.element) } }
            dialogOpen = true
            dialogNames = windows.map { entry in
                dialogLabel(axString(entry.element, kAXSubroleAttribute as String) ?? "Window",
                            axString(entry.element, kAXTitleAttribute as String), in: "window \(entry.offset)")
            }
        }
    }

    if windows.isEmpty {
        // A hidden app (Cmd+H) can list no windows for a moment, such as
        // right after it was hidden mid-animation.
        if app.isHidden {
            return header + "\n\n(\(app.localizedName ?? "the app") is hidden and lists no windows right now; call get_app_state again in a moment, or activate_app to show it in front of the user)"
        }
        return header + "\n\n(this process has no accessibility windows — if you expected one, another instance of the same app may own it; check list_apps)"
    }

    func read() -> (OutlineWalk, Bool) {
        // Each read starts the ids over; only the last one's ids are handed out.
        let target = Registry.targetPid
        Registry.reset()
        Registry.targetPid = target
        let walk = OutlineWalk(maxDepth: maxDepth, budget: walkBudget, offscreen: (args["offscreen"] as? Bool) ?? false,
                               query: filterQuery.isEmpty ? nil : filterQuery)
        var narrowed = false
        for (i, w) in windows {
            let title = axString(w, kAXTitleAttribute as String) ?? "<untitled>"
            let minimized = axBool(w, kAXMinimizedAttribute as String) == true
            walk.lines.append("── window \(i): \"\(title)\"" + (minimized ? " (minimized)" : ""))
            let start = walk.lines.count
            walk.walk(w, depth: 1, clip: nil)
            if walk.narrowToDialogs(from: start) { narrowed = true }
        }
        return (walk, narrowed)
    }
    var (walk, narrowed) = read()
    // A background Electron window can take seconds to build its tree. Look
    // again briefly; if it is still building, say so rather than block, and
    // do not mistake the empty window for an app that needs OCR.
    var stillBuilding = false
    if walk.appControls == 0, FullTreeRequest.mayStillBeBuilding(app.processIdentifier) {
        let deadline = Date().addingTimeInterval(justAsked ? 1.5 : 0.5)
        while walk.appControls == 0, Date() < deadline {
            usleep(300_000)
            (walk, narrowed) = read()
        }
        stillBuilding = walk.appControls == 0
    }
    if narrowed {
        dialogOpen = true
        dialogNames += walk.dialogNames
    }
    // Watched from here on, so return_state can tell background notifications apart.
    _ = AXEventMonitor.shared.watch(app.processIdentifier)
    AXEventMonitor.shared.watchWebAreas(walk.webAreas, pid: app.processIdentifier)
    var lines = walk.lines
    if walk.budget <= 0 {
        lines.append("… element budget reached; raise max_elements for more")
    }
    if walk.skipped > 0 {
        lines.append("… \(walk.skipped) off-screen elements skipped; scroll, or pass offscreen=true to list them")
    }
    if stillBuilding {
        header += "\nnote: this app builds its accessibility tree on request and is still doing so; call get_app_state again in a few seconds"
    } else if let refusal = emptyAccessibilityTreeMessage(bundleIdentifier: app.bundleIdentifier, elementCount: walk.appControls) {
        return refusal
    }
    if dialogOpen {
        header += "\n" + dialogNote(dialogNames)
    }

    // Apps that describe themselves poorly (Spotify, games, canvases) get their
    // on-screen text read with OCR, listed with ids like any element.
    lastReadUsedOCR = false
    if ocrMode == "always" || (ocrMode == "auto" && walk.appControls == 0 && !walk.depthLimited && !stillBuilding) {
        let focused = axElement(ax, kAXFocusedWindowAttribute as String)
        let window = windows.first { entry in focused.map { CFEqual($0, entry.element) } == true }?.element
            ?? windows[0].element
        switch ScreenText.read(pid: app.processIdentifier, window: window, labelled: walk.labelled,
                               limit: min(max(walk.budget, 0), 400)) {
        case .success(let found):
            lastReadUsedOCR = true
            if !found.isEmpty {
                lines.append("── on-screen text (OCR)")
                lines += found
            }
        case .failure(let reason):
            if reason == ScreenText.preparingMessage {
                header += "\nnote: \(reason)"
            } else if ocrMode == "always" {
                header += "\nnote: OCR unavailable: \(reason)"
            }
        }
    }

    // A filtered outline keeps the same ids: every element was registered while
    // walking, only the printout is narrowed. Section headers stay for context.
    if !filterQuery.isEmpty {
        return header + filterAppState(lines, query: filterQuery, limit: budget, incomplete: walk.budget <= 0,
                                       skippedOffscreen: walk.skipped > 0)
    }
    return header + "\n\n" + lines.joined(separator: "\n")
}

/// How many elements a read with a `query` may walk (the Rust server's
/// QUERY_WALK_ELEMENTS); `max_elements` caps the matches printed instead.
let queryWalkElements = 5000

/// The filter line and filtered body of an outline, matching the Rust server's
/// `filter_app_state`. A walk that ran out of budget is reported as an
/// incomplete search, never as a definitive empty result.
func filterAppState(_ lines: [String], query: String, limit: Int, incomplete: Bool, skippedOffscreen: Bool) -> String {
    let budgetMarker = { (line: String) in line.hasPrefix("… element budget reached") }
    let context = { (line: String) in line.hasPrefix("── ") || (line.hasPrefix("… ") && !budgetMarker(line)) }
    var count = 0
    var shown: [String] = []
    for line in lines {
        if context(line) {
            shown.append(line)
        } else if !budgetMarker(line), textMatches(line, query) {
            count += 1
            if count <= limit { shown.append(line) }
        }
    }
    var out = "\nfilter: \"\(query)\" — \(count) matching element\(count == 1 ? "" : "s")"
    if count > limit {
        out += ", showing the first \(limit); raise max_elements to see the rest"
    }
    if incomplete {
        out += "\nnote: the read stopped at \(queryWalkElements) elements before the end of the app, so elements past "
            + "that point were not searched; read a smaller part of it (a dialog, or one window) to search the rest"
    }
    if count == 0 {
        // The section headers still say what was read (#44).
        let sections = lines.filter { $0.hasPrefix("── ") }
        if !sections.isEmpty { out += "\n\n" + sections.joined(separator: "\n") }
        if incomplete {
            return out + "\n\n(no match among the elements read; the search is incomplete, so this does not mean the control is absent)"
        }
        if skippedOffscreen {
            return out + "\n\n(no on-screen element matches; off-screen elements were not searched: pass offscreen=true to include them, "
                + "or scroll the content into view)"
        }
        return out + "\n\n(no elements match; drop the query or scroll the content into view)"
    }
    return out + "\n\n" + shown.joined(separator: "\n")
}

/// Whether the last get_app_state read text with OCR. Such an app may change
/// only its pixels, so settling after an action also watches the window image.
var lastReadUsedOCR = false

/// Which process should receive synthetic input.
///
/// Order matters: an element knows its own owner, an explicit `app` argument is
/// the caller's intent, and the last inspected app is the sensible default.
/// Returning nil means global delivery, which moves the real cursor.
/// An explicit `app` that does not resolve is an error — never fall through.
func resolveTargetPid(_ args: [String: Any], element: AXUIElement? = nil) -> Result<pid_t?, String> {
    if let element, let pid = pidOf(element) { return .success(pid) }
    if let query = args["app"] as? String {
        guard let resolved = resolveApp(query) else {
            return .failure("error: no running app matching \(query)")
        }
        return .success(resolved.app.processIdentifier)
    }
    return .success(Registry.targetPid)
}

func toolClick(_ args: [String: Any]) -> String {
    let clickCount = (args["click_count"] as? Int) ?? 1
    guard clickCount > 0, clickCount <= 3 else {
        return "error: click_count must be an integer between 1 and 3"
    }

    if let id = args["element_id"] as? String {
        if let text = Registry.text(id) { return clickText(id, text, clickCount: clickCount) }
        let el: AXUIElement
        switch Registry.fresh(id) {
        case .failure(let message):
            return message
        case .success(let fresh):
            el = fresh
        }
        // Prefer the semantic action; it works even when the element is scrolled
        // out of view or overlapped, where a synthetic click would hit the wrong thing.
        //
        // Web content is the exception: Blink reports AXPress as supported and
        // returns success, but does not act on it — a link "pressed" this way
        // never navigates. Inside a web area, go straight to a real click.
        // Show the pointer before acting, not after: AXPress returns early, so
        // placing this later meant the overlay never appeared for the common
        // case of pressing a button.
        // Point the overlay at the element's own frame, not its visible rect:
        // visibleCenter is nil whenever the window is occluded, which is the
        // normal case for background control and meant the pointer never showed.
        if let origin = axPoint(el, kAXPositionAttribute as String),
            let size = axSize(el, kAXSizeAttribute as String), size.width > 0, size.height > 0
        {
            AgentCursor.shared.press(
                at: CGPoint(x: origin.x + size.width / 2, y: origin.y + size.height / 2)
            )
        }
        if axActions(el).contains(kAXPressAction as String), clickCount == 1, !isInWebContent(el) {
            if AXUIElementPerformAction(el, kAXPressAction as CFString) == .success {
                let label = axString(el, kAXTitleAttribute as String) ?? axString(el, kAXDescriptionAttribute as String) ?? id
                return "pressed \(id) \"\(label)\" via AXPress"
            }
        }
        // Coordinate fallback: see MOUSE_TARGETING. A minimized or hidden
        // window takes no clicks until it is parked where it renders.
        if let pid = pidOf(el),
           let refusal = WindowParking.shared.reach(pid: pid, window: axElement(el, kAXWindowAttribute as String))
        {
            return "error: cannot click \(id): \(refusal)"
        }
        guard let center = visibleCenter(of: el) else {
            return "error: \(id) is not visible in its window — scroll it into view and call get_app_state again"
        }
        if let target = windowTarget(for: el), backgroundClick(target, at: center, clickCount: clickCount) {
            return "clicked \(id) at (\(Int(center.x)), \(Int(center.y))) in background"
        }
        guard let pid = pidOf(el) else {
            return refuseGlobalInput("click \(id)", "Its app could not be identified; call get_app_state again.")
        }
        postClick(at: center, clickCount: clickCount, pid: pid)
        return "clicked \(id) at (\(Int(center.x)), \(Int(center.y))) by posting to its app"
    }

    if let x = args["x"] as? Double, let y = args["y"] as? Double {
        guard Int(exactly: x.rounded(.towardZero)) != nil,
              Int(exactly: y.rounded(.towardZero)) != nil else {
            return "error: coordinates must be finite and representable as integers"
        }
        let point = CGPoint(x: x, y: y)
        if RemoteControl.isEnabled {
            RemoteControl.click(at: point, clickCount: clickCount)
            return "clicked at (\(Int(x)), \(Int(y)))"
        }
        AgentCursor.shared.press(at: point)
        // Prefer the window under the point. Only constrain to an app PID when the
        // caller passed `app` explicitly — Registry.targetPid from get_app_state
        // must not discard a same-desktop under-point window.
        let under = windowTarget(under: point)
        let target: WindowTarget?
        if let query = args["app"] as? String {
            guard let resolved = resolveApp(query) else {
                return "error: no running app matching \(query)"
            }
            let appPid = resolved.app.processIdentifier
            target = under.flatMap { $0.pid == appPid ? $0 : nil }
                ?? windowTarget(forPid: appPid, containing: point)
        } else {
            switch resolveTargetPid(args) {
            case .failure(let message):
                return message
            case .success(let pid):
                target = under ?? pid.flatMap { windowTarget(forPid: $0, containing: point) }
            }
        }
        if let target, backgroundClick(target, at: point, clickCount: clickCount) {
            return "clicked at (\(Int(x)), \(Int(y))) in background"
        }
        guard let pid = target?.pid else {
            return refuseGlobalInput(
                "click (\(Int(x)), \(Int(y)))",
                "No app window was found at that point. Pass `app`, or click an element_id from get_app_state.")
        }
        postClick(at: point, clickCount: clickCount, pid: pid)
        return "clicked at (\(Int(x)), \(Int(y))) by posting to pid \(pid)"
    }
    return "error: provide either element_id, or both x and y"
}

/// Click text read by OCR, in its window as it is now.
func clickText(_ id: String, _ text: OCRText, clickCount: Int) -> String {
    if let refusal = WindowParking.shared.reach(pid: text.pid, window: nil) {
        return "error: cannot click \(id): \(refusal)"
    }
    guard let target = ocrWindowTarget(text), let frame = ocrScreenFrame(text) else {
        return "error: the window \(id) was read from is gone — call get_app_state again"
    }
    let center = CGPoint(x: frame.midX, y: frame.midY)
    AgentCursor.shared.press(at: center)
    let where_ = "\(id) \"\(truncate(text.text, 60))\" at (\(Int(center.x)), \(Int(center.y)))"
    if backgroundClick(target, at: center, clickCount: clickCount) {
        return "clicked \(where_) in background"
    }
    postClick(at: center, clickCount: clickCount, pid: text.pid)
    return "clicked \(where_) by posting to its app"
}

func toolTypeText(_ args: [String: Any]) -> String {
    guard let text = args["text"] as? String else { return "error: missing required argument 'text'" }
    // Remote control types into whatever the machine has focused, which is
    // what the person watching its screen expects: they just clicked there.
    if RemoteControl.isEnabled {
        RemoteControl.typeText(text)
        return "typed \(text.count) characters"
    }
    var element: AXUIElement?
    var textPid: pid_t?
    if let id = args["element_id"] as? String, let text = Registry.text(id) {
        // Text read by OCR has no field to focus: click it, as a person would.
        let clicked = clickText(id, text, clickCount: 1)
        if clicked.hasPrefix("error:") { return clicked }
        textPid = text.pid
        usleep(100_000)
    } else if let id = args["element_id"] as? String {
        let el: AXUIElement
        switch Registry.fresh(id) {
        case .failure(let message):
            return message
        case .success(let fresh):
            el = fresh
        }
        if let refusal = refuseSecureFieldInput(el, id) { return refusal }
        element = el
        // A minimized window takes keys only once parked; park before focusing.
        if let owner = pidOf(el), let refusal = WindowParking.shared.reach(
            pid: owner, window: axElement(el, kAXWindowAttribute as String))
        {
            return "error: cannot type: \(refusal)"
        }
        // Focus the field within its own app rather than raising the app, so a
        // background window still receives the text.
        AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        usleep(60_000)
    }
    let pid: pid_t
    switch textPid.map({ Result<pid_t?, String>.success($0) }) ?? resolveTargetPid(args, element: element) {
    case .failure(let message):
        return message
    case .success(let resolved):
        // No resolved app means post() would fall through to the global HID
        // tap, which types into whatever window the USER currently has
        // focused — the one outcome background control exists to avoid.
        // Coordinate clicks still degrade that way by design; keystrokes
        // never should, so refuse and tell the caller how to target.
        guard let resolved else {
            return "error: no target app to type into — call get_app_state (or pass `app`) first. Refusing to send keystrokes through the global input tap, which would type into whatever window the user is working in."
        }
        pid = resolved
    }
    // Keys reach a minimized window or hidden app only once it is parked.
    if let refusal = WindowParking.shared.reach(
        pid: pid, window: element.flatMap { axElement($0, kAXWindowAttribute as String) })
    {
        return "error: cannot type: \(refusal)"
    }
    // Keys land wherever focus is, which may not be the field element_id
    // named (or, without one, may be a password field).
    if let refusal = refuseFocusedSecureFieldInput(pid: pid) { return refusal }
    // A field that exposes its value (and is not a password field) can be
    // read back cheaply; a mismatch is reported, not failed, since autocorrect
    // and formatters legitimately change what arrives.
    let readable = element.flatMap { el -> AXUIElement? in
        guard let role = axString(el, kAXRoleAttribute as String),
              !isSecureField(role: role, subrole: axString(el, kAXSubroleAttribute as String))
        else { return nil }
        return el
    }
    let before = readable.flatMap(fieldText)
    withKeyboardFocus(pid: pid, window: element.flatMap { axElement($0, kAXWindowAttribute as String) },
                      keys: text.count) {
        typeText(text, pid: pid)
    }
    var result = "typed \(text.count) characters"
    if let readable, before != nil {
        usleep(80_000)
        if let warning = typedTextWarning(typed: text, before: before, after: fieldText(readable)) {
            result += "\n\(warning)"
        }
    }
    return result
}

func toolPressKey(_ args: [String: Any]) -> String {
    guard let key = args["key"] as? String else { return "error: missing required argument 'key'" }
    let mods = (args["modifiers"] as? [String]) ?? []
    if RemoteControl.isEnabled {
        if let err = RemoteControl.pressKey(key, modifiers: mods) { return "error: \(err)" }
        return "pressed \(mods.isEmpty ? key : mods.joined(separator: "+") + "+" + key)"
    }
    let pid: pid_t
    switch resolveTargetPid(args) {
    case .failure(let message):
        return message
    case .success(let resolved):
        // No resolved app means post() would fall through to the global HID
        // tap, which types into whatever window the USER currently has
        // focused — the one outcome background control exists to avoid.
        // Coordinate clicks still degrade that way by design; keystrokes
        // never should, so refuse and tell the caller how to target.
        guard let resolved else {
            return "error: no target app to type into — call get_app_state (or pass `app`) first. Refusing to send keystrokes through the global input tap, which would type into whatever window the user is working in."
        }
        pid = resolved
    }
    let chord = mods.isEmpty ? key : mods.joined(separator: "+") + "+" + key
    // A background app ignores posted menu key equivalents; run its menu item,
    // which needs no window, so a minimized or hidden app is not parked for it.
    if NSRunningApplication(processIdentifier: pid)?.isActive == false,
       let found = MenuShortcut.find(pid: pid, key: key, modifiers: mods)
    {
        let path = found.path.joined(separator: " > ")
        if found.swapsVariants {
            return "error: unsupported: in the background, \(chord) reaches \(path), but that menu swaps in other "
                + "commands when it opens (it lists " + found.siblings.joined(separator: ", ")
                + "), so the shortcut may not mean what it does in front. Use menu_action with the exact path of the command you want"
        }
        return pressMenuItem(found.element, pid: pid, listedEnabled: found.enabled,
                             describe: "pressed \(chord) through the app's menu (\(path))")
    }
    if let refusal = WindowParking.shared.reach(pid: pid, window: nil) {
        return "error: cannot press \(key): \(refusal)"
    }
    var err: String?
    withKeyboardFocus(pid: pid, window: nil, keys: 1) { err = pressKey(key, modifiers: mods, pid: pid) }
    if let err { return "error: \(err)" }
    return "pressed \(chord)"
}

/// Scroll through accessibility when events cannot be routed: step the scroll
/// bar of the nearest scroll area around `element`.
func axScroll(_ element: AXUIElement, vertical: Bool, towardStart: Bool, lines: Int) -> Bool {
    var node: AXUIElement? = element
    while let current = node {
        if axString(current, kAXRoleAttribute as String) == (kAXScrollAreaRole as String) {
            let barAttribute = vertical ? kAXVerticalScrollBarAttribute : kAXHorizontalScrollBarAttribute
            guard let bar = axElement(current, barAttribute as String) else { return false }
            let action = (towardStart ? kAXDecrementAction : kAXIncrementAction) as String
            if axActions(bar).contains(action) {
                for _ in 0..<lines { AXUIElementPerformAction(bar, action as CFString) }
                return true
            }
            if let value = axCopy(bar, kAXValueAttribute as String) as? Double {
                let step = 0.02 * Double(lines)
                let next = min(1, max(0, value + (towardStart ? -step : step)))
                return AXUIElementSetAttributeValue(bar, kAXValueAttribute as CFString, next as CFNumber) == .success
            }
            return false
        }
        node = axElement(current, kAXParentAttribute as String)
    }
    return false
}

func toolScroll(_ args: [String: Any]) -> String {
    let direction = ((args["direction"] as? String) ?? "down").lowercased()
    let requested = (args["amount"] as? Int) ?? 5
    guard requested > 0 else { return "error: amount must be a positive number of lines" }
    // Same ceiling as the Rust server.
    let amount = min(requested, 100)

    var dy: Int32 = 0
    var dx: Int32 = 0
    switch direction {
    case "up": dy = 1
    case "down": dy = -1
    case "left": dx = 1
    case "right": dx = -1
    default: return "error: direction must be up, down, left, or right"
    }

    if RemoteControl.isEnabled {
        // The wheel goes wherever the pointer is; `x`/`y` move it there first
        // so a viewer scrolling over a pane scrolls that pane.
        let point: CGPoint? =
            if let x = args["x"] as? Double, let y = args["y"] as? Double {
                CGPoint(x: x, y: y)
            } else {
                nil
            }
        RemoteControl.scroll(at: point, dx: dx, dy: dy, steps: amount)
        return "scrolled \(direction) by \(amount)"
    }
    var element: AXUIElement?
    var textPoint: CGPoint?
    if let elementID = args["element_id"] as? String {
        if Registry.text(elementID) != nil {
            switch Registry.point(elementID) {
            case .failure(let message):
                return message
            case .success(let point):
                textPoint = point
            }
        } else {
            switch Registry.fresh(elementID) {
            case .failure(let message):
                return message
            case .success(let fresh):
                element = fresh
            }
        }
    }
    let target: WindowTarget?
    let pid: pid_t?
    if let elementID = args["element_id"] as? String, let text = Registry.text(elementID) {
        target = ocrWindowTarget(text)
        pid = text.pid
    } else if let element {
        if let owner = pidOf(element), let refusal = WindowParking.shared.reach(
            pid: owner, window: axElement(element, kAXWindowAttribute as String))
        {
            return "error: cannot scroll: \(refusal)"
        }
        target = windowTarget(for: element)
        pid = pidOf(element)
    } else {
        switch resolveTargetPid(args) {
        case .failure(let message):
            return message
        case .success(let resolved):
            if let resolved, let refusal = WindowParking.shared.reach(pid: resolved, window: nil) {
                return "error: cannot scroll: \(refusal)"
            }
            target = resolved.flatMap { windowTarget(forPid: $0) }
            pid = resolved
        }
    }

    // Scroll follows the pointer, so aim at the element when given one and
    // otherwise at the middle of the window.
    let point = textPoint ?? element.flatMap { visibleCenter(of: $0) }
        ?? target.map { CGPoint(x: $0.frame.midX, y: $0.frame.midY) }
    if let target, let point, backgroundScroll(target, at: point, dx: dx, dy: dy, steps: amount) {
        return "scrolled \(direction) by \(amount) in background"
    }
    if let element, axScroll(element, vertical: dy != 0, towardStart: dy > 0 || dx > 0, lines: amount) {
        return "scrolled \(direction) by \(amount) through its scroll bar"
    }
    guard let pid, let point else {
        return refuseGlobalInput(
            "scroll", "Call get_app_state first (or pass `app` or element_id) so the scroll can go to that app.")
    }
    let src = agentEventSource()
    for _ in 0..<amount {
        let wheel = CGEvent(scrollWheelEvent2Source: src, units: .line, wheelCount: 2,
                            wheel1: dy, wheel2: dx, wheel3: 0)
        wheel?.location = point
        post(wheel, to: pid)
        usleep(15_000)
    }
    return "scrolled \(direction) by \(amount) by posting to pid \(pid)"
}

func toolActivateApp(_ args: [String: Any]) -> String {
    if BackgroundOnly.isEnabled { return BackgroundOnly.refusal("activate an app") }
    guard let query = args["app"] as? String else { return "error: missing required argument 'app'" }
    guard let resolved = resolveApp(query) else { return "error: no running app matching \(query)" }
    if let refusal = PolicyStore.checkApp(resolved.app) { return refusal }
    // Requests are handled off the main thread; NSRunningApplication.activate is
    // AppKit and belongs on main.
    DispatchQueue.main.sync { resolved.app.activate(options: []) }
    usleep(250_000)
    return "activated \(resolved.app.localizedName ?? query) (pid \(resolved.app.processIdentifier))"
}
