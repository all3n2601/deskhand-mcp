import AppKit
import ApplicationServices

// MARK: - menu_action
//
// Press a menu item by its path ("File > Close Tab") or list what a menu holds,
// through accessibility, so the app stays in the background. A path names the
// command exactly, where a keyboard shortcut can reach a different item: AppKit
// refreshes key equivalents only when a menu opens, so a background app's menu
// can still give cmd+W to "Close Window" after a second tab took it over.
// See docs/deep-tools.md.

// Pure parts first; the tests in Tests/ exercise them.

/// The items of a menu path, split on ">" and trimmed.
func parseMenuPath(_ raw: String) -> [String] {
    raw.split(separator: ">").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
}

/// A title as compared: case, spacing and a trailing ellipsis ("…" or "...")
/// do not matter, so "save as" finds "Save As…".
func normalizeMenuTitle(_ title: String) -> String {
    var t = title.replacingOccurrences(of: "...", with: "…").lowercased()
    t = t.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    while t.hasSuffix("…") { t.removeLast() }
    return t.trimmingCharacters(in: .whitespaces)
}

/// The index of the title that matches `wanted`, or nil.
func matchMenuTitle(_ wanted: String, in titles: [String]) -> Int? {
    let key = normalizeMenuTitle(wanted)
    return titles.firstIndex { normalizeMenuTitle($0) == key }
}

/// A shortcut as menus print it: ⌃⌥⇧⌘ then the key.
func shortcutLabel(char: String?, modifiers: Int) -> String? {
    guard let char, !char.isEmpty, let scalar = char.unicodeScalars.first else { return nil }
    let names: [UInt32: String] = [
        0x0D: "↩", 0x03: "⌤", 0x09: "⇥", 0x20: "Space", 0x08: "⌫", 0x7F: "⌫", 0x1B: "⎋", 0xF728: "⌦",
        0xF700: "↑", 0xF701: "↓", 0xF702: "←", 0xF703: "→", 0xF729: "Home", 0xF72B: "End",
        0xF72C: "PageUp", 0xF72D: "PageDown",
    ]
    var key = names[scalar.value] ?? char.uppercased()
    if (0xF704...0xF717).contains(scalar.value) { key = "F\(scalar.value - 0xF704 + 1)" }
    var out = ""
    if modifiers & MenuShortcut.control != 0 { out += "⌃" }
    if modifiers & MenuShortcut.option != 0 { out += "⌥" }
    if modifiers & MenuShortcut.shift != 0 { out += "⇧" }
    if modifiers & MenuShortcut.noCommand == 0 { out += "⌘" }
    return out + key
}

/// One menu item, as listed.
struct MenuEntry: Equatable {
    let title: String
    let shortcut: String?
    let enabled: Bool
    let checked: Bool
    let submenu: Bool

    var line: String {
        var line = "  " + title + (submenu ? " ▸" : "")
        if let shortcut { line += "  \(shortcut)" }
        if checked { line += "  (checked)" }
        if !enabled { line += "  (disabled)" }
        return line
    }
}

// MARK: - Accessibility side

private let menuItemAttributes = [
    kAXRoleAttribute, kAXTitleAttribute, "AXMenuItemCmdChar", "AXMenuItemCmdModifiers", kAXEnabledAttribute,
    "AXMenuItemMarkChar", kAXChildrenAttribute,
]

/// The items directly inside a menu bar item or a menu item with a submenu.
private func menuItems(of element: AXUIElement) -> [(element: AXUIElement, entry: MenuEntry)] {
    // The items live in the element's AXMenu child.
    let menu = axChildren(element).first { axString($0, kAXRoleAttribute as String) == "AXMenu" } ?? element
    return axChildren(menu).compactMap { child in
        let v = axCopyMultiple(child, menuItemAttributes) ?? menuItemAttributes.map { axCopy(child, $0) }
        guard v[0] as? String == "AXMenuItem", let title = v[1] as? String, !title.isEmpty else { return nil }
        let children = (v[6] as? [AXUIElement]) ?? []
        let mark = (v[5] as? String) ?? ""
        return (child, MenuEntry(
            title: title,
            shortcut: shortcutLabel(char: v[2] as? String, modifiers: (v[3] as? NSNumber)?.intValue ?? 0),
            enabled: (v[4] as? NSNumber)?.boolValue ?? true,
            checked: !mark.isEmpty,
            submenu: !children.isEmpty))
    }
}

/// The app's menu bar items after the Apple menu, which belongs to the system
/// (Shut Down, Log Out) and is never offered.
private func menuBarItems(pid: pid_t) -> [(element: AXUIElement, title: String)]? {
    let app = AXUIElementCreateApplication(pid)
    guard let bar = axElement(app, kAXMenuBarAttribute as String) else { return nil }
    return axChildren(bar).dropFirst().compactMap { item in
        axString(item, kAXTitleAttribute as String).map { (item, $0) }
    }
}

func toolMenuAction(_ args: [String: Any]) -> String {
    guard let query = args["app"] as? String else { return "error: missing required argument 'app'" }
    let path = parseMenuPath((args["path"] as? String) ?? "")
    guard let resolved = resolveApp(query) else { return "error: no running app matching \(query)" }
    if let refusal = PolicyStore.checkApp(resolved.app) { return refusal }
    let app = resolved.app
    let name = app.localizedName ?? query
    guard let bar = menuBarItems(pid: app.processIdentifier), !bar.isEmpty else {
        return "error: unsupported: \(name) exposes no menu bar to accessibility"
    }
    let menus = bar.map(\.title)
    if path.isEmpty {
        return "\(name) menus: " + menus.joined(separator: ", ")
            + "\n(pass path, e.g. \"\(menus.first(where: { $0 != name }) ?? menus[0])\", to list a menu's items)"
    }
    if normalizeMenuTitle(path[0]) == "apple" {
        return "error: invalid_arguments: the Apple menu belongs to the system and is not available"
    }
    guard let top = matchMenuTitle(path[0], in: menus) else {
        return "error: not_found: \(name) has no \"\(path[0])\" menu; its menus are " + menus.joined(separator: ", ")
    }

    var element = bar[top].element
    var walked = [bar[top].title]
    var entry: MenuEntry?
    for step in path.dropFirst() {
        let items = menuItems(of: element)
        guard let index = matchMenuTitle(step, in: items.map(\.entry.title)) else {
            return "error: not_found: no \"\(step)\" in \(name)'s \(walked.joined(separator: " > ")) menu; it has:\n"
                + items.map(\.entry.line).joined(separator: "\n")
        }
        element = items[index].element
        entry = items[index].entry
        walked.append(items[index].entry.title)
    }
    let place = walked.joined(separator: " > ")

    // A menu, not a command: list it.
    if entry == nil || entry!.submenu {
        let items = menuItems(of: element)
        if items.isEmpty { return "\(name) \(place) is empty (some apps build a menu only when it is opened)" }
        return "\(name) \(place):\n" + items.map(\.entry.line).joined(separator: "\n")
            + "\nnote: apps update these items when the menu opens, so a shortcut or disabled mark can be out of date"
    }

    return pressMenuItem(element, pid: app.processIdentifier, listedEnabled: entry?.enabled ?? true,
                         describe: "pressed \(place) in \(name)")
}

/// What can be seen of an app's windows, to tell whether a command did anything.
func windowsSnapshot(pid: pid_t) -> [String] {
    let ax = AXUIElementCreateApplication(pid)
    let focused = axElement(ax, kAXFocusedWindowAttribute as String)
    return axApplicationWindows(ax).map { window in
        let title = axString(window, kAXTitleAttribute as String) ?? ""
        let sheets = axChildren(window).filter { axString($0, kAXRoleAttribute as String) == "AXSheet" }.count
        let isFocused = focused.map { CFEqual($0, window) } ?? false
        return "\(title)|\(axBool(window, kAXMinimizedAttribute as String) == true)|\(sheets)|\(isFocused)"
    }
}

/// Press a menu item and say what happened. A background app updates a menu
/// only when it opens, so an item listed as disabled may work or may be
/// ignored; when it was listed disabled and nothing in the app's windows
/// changed, the press is reported as not having taken effect.
func pressMenuItem(_ element: AXUIElement, pid: pid_t, listedEnabled: Bool, describe: String) -> String {
    let app = NSRunningApplication(processIdentifier: pid)
    let name = app?.localizedName ?? "the app"
    let wasFront = NSWorkspace.shared.frontmostApplication
    let before = windowsSnapshot(pid: pid)
    guard AXUIElementPerformAction(element, kAXPressAction as CFString) == .success else {
        return "error: could not press the menu item in \(name)"
    }
    let changed = waitUntil(listedEnabled ? 0.4 : 1.2) { windowsSnapshot(pid: pid) != before }
    var out = describe
    if !changed {
        if !listedEnabled {
            return fail(
                .verificationFailed,
                "\(describe), but nothing changed: the menu lists it as disabled and \(name) ignored it. A background app enables some commands only once it is in front",
                target: name,
                route: "accessibility",
                background: true,
                changed: false,
                recoveryHint: "Bring \(name) to the front, or choose a command it lists as enabled.")
        }
        out += "; its windows look the same (fine for commands such as Copy, which change nothing visible)"
    }
    // Some commands bring their app forward (Window > Bring All to Front).
    // In background-only mode the user's app is given the front back.
    if app?.isActive == true, let wasFront, wasFront.processIdentifier != pid {
        if BackgroundOnly.isEnabled {
            DispatchQueue.main.sync { _ = wasFront.activate(options: []) }
            out += "; it brought \(name) to the front, so \(wasFront.localizedName ?? "the user's app") was put back in front"
        } else {
            out += "; \(name) came to the front"
        }
    }
    return out
}
