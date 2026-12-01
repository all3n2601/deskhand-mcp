import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import Foundation
import ScreenCaptureKit

// MARK: - App resolution

struct ResolvedApp {
    let app: NSRunningApplication
    let note: String?
}

/// One running app, reduced to the fields `open_app` uses to refuse a guess.
struct OpenCandidate {
    let name: String
    let bundleID: String
    let pid: Int32
    let windows: Int
    let frontmost: Bool
}

enum OpenChoice {
    case none
    case one(OpenCandidate)
    case several([OpenCandidate])
}

/// Nothing running, one app, or several different apps. Several processes of
/// one bundle count as that app. A shared name is listed and none is launched.
func chooseOpenTarget(_ query: String, _ apps: [OpenCandidate]) -> OpenChoice {
    let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return .none }
    let lowered = trimmed.lowercased()
    if let pid = Int32(trimmed), let app = apps.first(where: { $0.pid == pid }) {
        return .one(app)
    }
    let exactName = Int32(trimmed) != nil
    var matches = apps.filter { $0.bundleID.lowercased() == lowered || $0.name.lowercased() == lowered }
    if matches.isEmpty && !exactName {
        matches = apps.filter { $0.name.lowercased().contains(lowered) }
    }
    let bundles = Set(matches.map { $0.bundleID.lowercased() })
    if bundles.count > 1 { return .several(matches) }
    guard let chosen = matches.first(where: { $0.frontmost && $0.windows > 0 })
        ?? matches.first(where: { $0.windows > 0 })
        ?? matches.first
    else { return .none }
    return .one(chosen)
}

func ambiguousOpenMessage(_ query: String, _ matches: [OpenCandidate]) -> String {
    let listed = matches.map { "\($0.name) (pid \($0.pid))" }.joined(separator: ", ")
    return "error: not_found: '\(query)' matches several apps: \(listed) — pass an exact name, bundle id, or pid"
}

/// Resolve an app by name, bundle id, or pid.
///
/// A single bundle id can have several running instances — Chrome routinely does.
/// Only some of them own windows, so prefer an instance that actually has one;
/// picking blindly is what makes System Events report "Invalid index".
func resolveApp(_ query: String) -> ResolvedApp? {
    let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    let running = NSWorkspace.shared.runningApplications
    let lowered = trimmed.lowercased()
    // "frontmost" is the app the user is looking at.
    if lowered == "frontmost" {
        guard let front = NSWorkspace.shared.frontmostApplication else { return nil }
        return ResolvedApp(app: front, note: "frontmost app: \(front.localizedName ?? "?")")
    }

    var matches: [NSRunningApplication]
    if let pid = Int32(trimmed), running.contains(where: { $0.processIdentifier == pid }) {
        matches = running.filter { $0.processIdentifier == pid }
    } else if Int32(trimmed) != nil {
        // Numeric query that is not a live PID (e.g. app name "2048"): exact name
        // only — never substring, or short pids like "1" bind unrelated apps.
        matches = running.filter { ($0.localizedName ?? "").lowercased() == lowered }
    } else {
        matches = running.filter { $0.bundleIdentifier?.lowercased() == lowered }
        if matches.isEmpty {
            matches = running.filter { ($0.localizedName ?? "").lowercased() == lowered }
        }
        if matches.isEmpty {
            matches = running.filter { ($0.localizedName ?? "").lowercased().contains(lowered) }
        }
    }
    guard !matches.isEmpty else { return nil }
    if matches.count == 1 { return ResolvedApp(app: matches[0], note: nil) }

    // Count windows only. An app element always has children (the menu bar, at
    // minimum), so testing children here would happily select a windowless instance.
    func windowCount(_ instance: NSRunningApplication) -> Int {
        let ax = AXUIElementCreateApplication(instance.processIdentifier)
        return axApplicationWindows(ax).count
    }

    // Prefer frontmost among instances that own windows, so the choice matches
    // what the user is actually looking at.
    let withWindows = matches.filter { windowCount($0) > 0 }
    let chosen = withWindows.first(where: { $0.isActive }) ?? withWindows.first ?? matches.first!
    let n = windowCount(chosen)
    let note = "\(matches.count) running instances of \(query); selected pid \(chosen.processIdentifier) "
        + (n > 0 ? "(\(n) window\(n == 1 ? "" : "s"))" : "(no instance has windows)")
    return ResolvedApp(app: chosen, note: note)
}

// MARK: - Tree walking

let interactiveRoles: Set<String> = [
    "AXButton", "AXTextField", "AXTextArea", "AXCheckBox", "AXRadioButton",
    "AXPopUpButton", "AXMenuItem", "AXMenuButton", "AXLink", "AXComboBox",
    "AXSlider", "AXDisclosureTriangle", "AXSegmentedControl", "AXSearchField",
    "AXTabGroup", "AXIncrementor", "AXColorWell", "AXCell",
]

func truncate(_ s: String, _ n: Int) -> String {
    let flat = s.replacingOccurrences(of: "\n", with: " ")
    return flat.count <= n ? flat : String(flat.prefix(n)) + "…"
}
