import AppKit
import ApplicationServices
import Foundation

/// Dedicated native Open-panel recovery. Browser DOM snapshots cannot include
/// this UI. Only panels reached through the requested app's AX tree are owned;
/// an unrelated OpenSavePanelService process is never adopted by guessing.
private enum NativePickers {
    struct Panel {
        let root: AXUIElement
        let window: AXUIElement
        let appPID: pid_t
        let ownerPID: pid_t
        let windowIndex: Int
    }
    struct Lease {
        let panel: Panel
        let created: Date
        let windowScoped: Bool
    }
    static var leases: [String: Lease] = [:]

    static func nodes(_ root: AXUIElement, limit: Int = 700) -> [AXUIElement] {
        var result: [AXUIElement] = [], stack = [root], seen = Set<CFHashCode>()
        while let node = stack.popLast(), result.count < limit {
            // AX trees can contain parent-like links. Bound work even if a
            // third-party application reports a cyclic graph.
            let hash = CFHash(node)
            guard seen.insert(hash).inserted else { continue }
            result.append(node)
            var children = axChildren(node)
            // Some AppKit/XPC panels are linked as sheets or contents instead
            // of AXChildren. Follow only explicit links from the target tree.
            for attribute in ["AXSheets", "AXContents"] {
                if let linked = axCopy(node, attribute) as? [AXUIElement] {
                    children.append(contentsOf: linked)
                }
            }
            // Visit app-linked sheets before large web accessibility subtrees.
            stack.append(contentsOf: children.reversed())
        }
        return result
    }

    static func label(_ node: AXUIElement) -> String {
        axString(node, kAXTitleAttribute as String)
            ?? axString(node, kAXDescriptionAttribute as String) ?? ""
    }

    static func panels(app: NSRunningApplication, window: Int?) -> [Panel] {
        let appAX = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(appAX, 0.25)
        var result: [Panel] = []
        for (index, root) in axApplicationWindows(appAX).enumerated() where window == nil || window == index {
            let all = nodes(root)
            // Prefer the innermost qualifying sheet over its enclosing window.
            for candidate in all.reversed() {
                let role = axString(candidate, kAXRoleAttribute as String) ?? ""
                guard ["AXSheet", "AXDialog", "AXWindow"].contains(role) else { continue }
                let descendants = nodes(candidate)
                let buttons = descendants.filter { axString($0, kAXRoleAttribute as String) == "AXButton" }.map(label)
                let browser = descendants.contains {
                    ["AXBrowser", "AXOutline"].contains(axString($0, kAXRoleAttribute as String) ?? "")
                }
                let signals = NativePickerSignals(role: role,
                    identifier: axString(candidate, "AXIdentifier") ?? "", buttonLabels: buttons, hasFileBrowser: browser)
                guard NativePickerRules.isOpenPanel(signals),
                      !result.contains(where: { known in descendants.contains { CFEqual($0, known.root) } }) else { continue }
                var owner: pid_t = 0
                guard AXUIElementGetPid(candidate, &owner) == .success, owner > 0 else { continue }
                result.append(Panel(root: candidate, window: root, appPID: app.processIdentifier, ownerPID: owner, windowIndex: index))
            }
        }
        return result
    }

    static func resolve(_ args: [String: Any]) -> Result<NSRunningApplication, String> {
        guard let query = args["app"] as? String, !query.isEmpty else {
            return .failure("error: invalid_arguments: app is required; use its PID when multiple instances exist")
        }
        guard let app = resolveApp(query)?.app else { return .failure("error: not_found: target app is not running") }
        if let error = PolicyStore.checkApp(app) { return .failure(error) }
        return .success(app)
    }

    static func live(_ lease: Lease, app: NSRunningApplication) -> Panel? {
        guard Date().timeIntervalSince(lease.created) < 120, lease.panel.appPID == app.processIdentifier else { return nil }
        return panels(app: app, window: lease.panel.windowIndex).first {
            CFEqual($0.root, lease.panel.root) && CFEqual($0.window, lease.panel.window)
                && $0.ownerPID == lease.panel.ownerPID
        }
    }

    /// Success requires actual invalidation of the old element AND a complete
    /// app-linked tree read in which it is absent. Classifier misses, lease
    /// expiry, AX timeouts, truncation and owner drift are unknown outcomes.
    static func closurePresence(_ lease: Lease, app: NSRunningApplication, deadline: Date) -> NativePickerPresence {
        let panel = lease.panel
        guard Date().timeIntervalSince(lease.created) < 120,
              !app.isTerminated, panel.appPID == app.processIdentifier,
              NSRunningApplication(processIdentifier: panel.ownerPID)?.isTerminated == false else { return .unknown }
        var owner: pid_t = 0
        let ownerError = AXUIElementGetPid(panel.root, &owner)
        guard (ownerError == .success && owner == panel.ownerPID) || ownerError == .invalidUIElement else { return .unknown }
        var originalRole: CFTypeRef?
        let rootStatus = AXUIElementCopyAttributeValue(panel.root, kAXRoleAttribute as CFString, &originalRole)
        let appAX = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(appAX, 0.25)
        var windowsValue: CFTypeRef?
        guard AXUIElementCopyAttributeValue(appAX, kAXWindowsAttribute as CFString, &windowsValue) == .success,
              let windows = windowsValue as? [AXUIElement] else { return .unknown }
        var stack = windows, seen: [AXUIElement] = [], complete = true, found = false
        while let node = stack.popLast() {
            if CFEqual(node, panel.root) { found = true; break }
            if seen.contains(where: { CFEqual($0, node) }) { continue }
            guard seen.count < 1500, Date() < deadline else { complete = false; break }
            seen.append(node)
            for attribute in [kAXChildrenAttribute as String, "AXSheets", "AXContents"] {
                var raw: CFTypeRef?
                let error = AXUIElementCopyAttributeValue(node, attribute as CFString, &raw)
                if error == .success {
                    guard let links = raw as? [AXUIElement] else { complete = false; continue }
                    stack.append(contentsOf: links)
                } else if error != .attributeUnsupported && error != .noValue {
                    complete = false
                }
            }
        }
        return NativePickerRules.closurePresence(treeComplete: complete, originalFound: found,
            originalInvalid: rootStatus == .invalidUIElement, identityValid: true)
    }

    static func button(_ root: AXUIElement, names: Set<String>) -> AXUIElement? {
        let matches = nodes(root).filter {
            axString($0, kAXRoleAttribute as String) == "AXButton" && names.contains(label($0).lowercased())
                && axBool($0, kAXEnabledAttribute as String) != false
        }
        return matches.count == 1 ? matches[0] : nil
    }

    static func siteRefusal(_ panel: Panel) -> String? {
        // Check only window/document and web-area URLs, never arbitrary links.
        for node in [panel.window] + nodes(panel.window).filter({ axString($0, kAXRoleAttribute as String) == "AXWebArea" }) {
            for attribute in ["AXDocument", "AXURL"] {
                let raw = axCopy(node, attribute)
                let value = (raw as? URL)?.absoluteString ?? (raw as? String) ?? ""
                if let url = URL(string: value), ["http", "https"].contains(url.scheme?.lowercased() ?? ""), let host = url.host,
                   let error = PolicyStore.checkSite(host: host) { return error }
            }
        }
        return nil
    }

    static func press(_ node: AXUIElement) -> Bool {
        axActions(node).contains(kAXPressAction as String)
            && AXUIElementPerformAction(node, kAXPressAction as CFString) == .success
    }

    static func focused(_ panel: Panel, app: NSRunningApplication) -> Bool {
        let ax = AXUIElementCreateApplication(app.processIdentifier)
        return app.isActive && axElement(ax, kAXFocusedWindowAttribute as String).map { CFEqual($0, panel.window) } == true
    }

    static func pathField(_ panel: Panel) -> AXUIElement? {
        let fields = nodes(panel.root).filter {
            guard axString($0, kAXRoleAttribute as String) == "AXTextField" else { return false }
            let name = label($0).lowercased()
            let identifier = (axString($0, "AXIdentifier") ?? "").lowercased()
            return name.contains("go to") || identifier.contains("gotofolder")
        }
        return fields.count == 1 ? fields[0] : nil
    }

    static func exactSelectedFile(_ root: AXUIElement, expected: URL) -> Bool {
        // Require full file URL evidence on a selected node or descendant of a
        // selected row. Matching a filename alone is unsafe across directories.
        for node in nodes(root) where axBool(node, kAXSelectedAttribute as String) == true {
            for child in nodes(node, limit: 100) {
                if let raw = axCopy(child, kAXURLAttribute as String) {
                    let value = (raw as? URL)?.absoluteString ?? (raw as? String) ?? ""
                    if NativePickerRules.fileURLMatches(value, expected: expected) { return true }
                }
            }
        }
        return false
    }
}

func toolFilePickerState(_ args: [String: Any]) -> String {
    let window: Int?
    switch NativePickerRules.validatedWindow(args["window"]) {
    case .failure(let e): return "error: \(e)"
    case .success(let value): window = value
    }
    let app: NSRunningApplication
    switch NativePickers.resolve(args) { case .failure(let e): return e; case .success(let a): app = a }
    let panels = NativePickers.panels(app: app, window: window)
    NativePickers.leases = NativePickers.leases.filter { Date().timeIntervalSince($0.value.created) < 120 }
    var lines = ["native Open panels linked to app pid=\(app.processIdentifier): \(panels.count)"]
    if let error = NativePickerRules.selectionError(candidateCount: panels.count) {
        return "error: \(error)\n" + panels.map { "window=\($0.windowIndex) title=\(axString($0.window, kAXTitleAttribute as String) ?? "untitled")" }.joined(separator: "\n")
    }
    for panel in panels {
        let id = UUID().uuidString
        NativePickers.leases[id] = .init(panel: panel, created: Date(), windowScoped: window != nil)
        let buttons = NativePickers.nodes(panel.root).filter { axString($0, kAXRoleAttribute as String) == "AXButton" }.map(NativePickers.label)
        lines.append("picker_id=\(id) window=\(panel.windowIndex) owner_pid=\(panel.ownerPID) buttons=\(buttons.joined(separator: ", "))")
    }
    if let error = NativePickerRules.selectionError(candidateCount: panels.count) { lines.append(error) }
    lines.append("Only app-linked AX panels are searched, including hosted elements exposed through that tree. A disconnected view-service tree cannot be safely attributed; use direct browser upload or a user handoff. Picker IDs expire after 120 seconds. English Open/Choose/Select labels are currently supported.")
    return lines.joined(separator: "\n")
}

func toolFilePickerChoose(_ args: [String: Any]) -> String {
    let seconds: Double
    switch NativePickerRules.validatedTimeout(args["timeout_seconds"]) {
    case .failure(let e): return "error: \(e)"
    case .success(let value): seconds = value
    }
    // Reject supplied malformed optional arguments before file access, policy
    // prompts, or any UI operation, even though choose uses the leased window.
    if case .failure(let e) = NativePickerRules.validatedWindow(args["window"]) { return "error: \(e)" }
    let action = args["action"] as? String ?? "choose"
    guard ["choose", "cancel"].contains(action) else { return "error: invalid_arguments: action must be choose or cancel" }
    let file: URL?
    if action == "choose" {
        guard let path = args["path"] as? String else { return "error: invalid_arguments: path is required for choose" }
        switch NativePickerRules.validatedFile(path) {
        case .failure(let e): return "error: \(e)"
        case .success(let url): file = url
        }
    } else { file = nil }
    let app: NSRunningApplication
    switch NativePickers.resolve(args) { case .failure(let e): return e; case .success(let a): app = a }
    guard let id = args["picker_id"] as? String, let lease = NativePickers.leases[id],
          var panel = NativePickers.live(lease, app: app) else {
        return fail(
            .staleElement,
            "picker_id is missing, expired or no longer linked to this app; call file_picker_state",
            target: args["picker_id"] as? String,
            recoveryHint: "Call file_picker_state again.")
    }
    if let error = NativePickerRules.selectionError(candidateCount: NativePickers.panels(app: app, window: lease.windowScoped ? panel.windowIndex : nil).count) { return "error: \(error)" }
    if panel.ownerPID != app.processIdentifier {
        guard let host = NSRunningApplication(processIdentifier: panel.ownerPID) else { return "error: inaccessible_owner: picker owner is not inspectable as an application; picker left untouched" }
        if let error = PolicyStore.checkApp(host) { return error }
    }
    if action == "choose", let error = NativePickers.siteRefusal(panel) { return error }
    let deadline = Date().addingTimeInterval(seconds)
    if action == "cancel" {
        guard let cancel = NativePickers.button(panel.root, names: ["cancel"]), NativePickers.press(cancel) else {
            return fail(
                .verificationFailed,
                "picker Cancel control could not be pressed",
                target: id,
                route: "accessibility",
                changed: false,
                recoveryHint: "Read the picker again before cancelling it.")
        }
    } else if let file {
        if !NativePickers.exactSelectedFile(panel.root, expected: file) {
            if NativePickers.pathField(panel) == nil {
                guard NativePickerRules.canUseKeyboard(backgroundOnly: BackgroundOnly.isEnabled,
                    appActive: app.isActive, windowFocused: NativePickers.focused(panel, app: app)) else {
                    return fail(
                        .foregroundRequired,
                        "Go to Folder needs the requested picker already focused; no foreground switch was attempted. Use direct browser upload or let the user focus this picker",
                        target: id,
                        background: true,
                        recoveryHint: "Use direct browser upload, or let the user focus this picker.")
                }
                if let error = pressKey("g", modifiers: ["command", "shift"], pid: panel.ownerPID) { return "error: \(error)" }
            }
            var field: AXUIElement?
            while Date() < deadline {
                guard let current = NativePickers.live(lease, app: app) else {
                    return fail(.staleElement, "picker disappeared during navigation", target: id, recoveryHint: "Call file_picker_state again.")
                }
                panel = current
                field = NativePickers.pathField(panel)
                if field != nil { break }
                usleep(100_000)
            }
            guard let field else { return "error: timeout: Go to Folder field was not exposed; picker left open" }
            guard AXUIElementSetAttributeValue(field, kAXValueAttribute as CFString, file.path as CFString) == .success,
                  axString(field, kAXValueAttribute as String) == file.path else {
                return fail(
                    .verificationFailed,
                    "native path field did not retain the requested path; picker left open",
                    target: id,
                    route: "accessibility",
                    changed: false,
                    recoveryHint: "Inspect the open picker before trying the path again.")
            }
            guard let current = NativePickers.live(lease, app: app),
                  let go = NativePickers.button(current.root, names: ["go"]), NativePickers.press(go) else {
                return fail(
                    .verificationFailed,
                    "Go control was not uniquely exposed; picker left open",
                    target: id,
                    route: "accessibility",
                    changed: false,
                    recoveryHint: "Inspect the open picker before trying again.")
            }
            var selected = false
            while Date() < deadline {
                guard let current = NativePickers.live(lease, app: app) else {
                    return fail(.staleElement, "picker disappeared before file verification", target: id, recoveryHint: "Call file_picker_state again.")
                }
                panel = current
                selected = NativePickers.exactSelectedFile(panel.root, expected: file)
                if selected { break }
                usleep(100_000)
            }
            guard selected else {
                return fail(
                    .verificationFailed,
                    "exact selected file URL was not exposed; refusing to press Open. Picker left open for inspection or direct browser upload",
                    target: id,
                    route: "accessibility",
                    changed: false,
                    recoveryHint: "Inspect the open picker, or use direct browser upload.")
            }
        }
        // Re-read both selection and target immediately before the consequential
        // picker confirmation. This action never submits the employer form.
        if let error = NativePickerRules.selectionError(candidateCount: NativePickers.panels(app: app, window: lease.windowScoped ? panel.windowIndex : nil).count) { return "error: \(error)" }
        if let error = NativePickers.siteRefusal(panel) { return error }
        guard let current = NativePickers.live(lease, app: app), NativePickers.exactSelectedFile(current.root, expected: file),
              let open = NativePickers.button(current.root, names: ["open", "choose", "select"]), NativePickers.press(open) else {
            return fail(
                .verificationFailed,
                "file selection or Open control changed; picker left open",
                target: id,
                route: "accessibility",
                changed: false,
                recoveryHint: "Inspect the open picker before trying again.")
        }
    }
    while Date() < deadline {
        switch NativePickers.closurePresence(lease, app: app, deadline: deadline) {
        case .confirmedAbsent:
            guard NativePickers.panels(app: app, window: lease.windowScoped ? panel.windowIndex : nil).isEmpty else {
                return fail(
                    .verificationFailed,
                    "another Open panel remains; inspect before retrying",
                    target: id,
                    route: "accessibility",
                    changed: false,
                    recoveryHint: "Inspect the remaining Open panel before retrying.")
            }
            NativePickers.leases[id] = nil
            return action == "cancel" ? "cancelled: native picker closed" : "picker_completed: native picker closed after choosing the verified file. Verify the attachment and upload result on the application page; no form submission was performed"
        case .present, .unknown:
            break
        }
        usleep(100_000)
    }
    return "error: timeout: picker closure could not be confirmed; it may still be open or accessibility observation may be incomplete. Action may have been delivered; reinspect before retrying"
}
