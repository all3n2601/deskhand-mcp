import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import Foundation
import ScreenCaptureKit

// MARK: - Element registry
//
// Snapshots hand out short ids ("e12") that later calls reference, so the model
// clicks a named element instead of guessing pixel coordinates.

/// What an element was when it was listed: an action rechecks it, so an id
/// whose element was replaced (a list re-sorted, a dialog swapped its buttons)
/// fails instead of pressing whatever now sits there.
struct Fingerprint: Equatable {
    let role: String
    /// Title or description. Not the value, which typing legitimately changes.
    let name: String?

    var described: String {
        role.replacingOccurrences(of: "AX", with: "") + (name.map { " \"\(truncate($0, 60))\"" } ?? "")
    }
}

/// Text read by OCR. Its place is kept relative to its window, so it still
/// lands right after the window moves (parked for background control and back).
struct OCRText {
    let text: String
    let pid: pid_t
    let windowID: UInt32
    let offset: CGRect
}

enum Registered {
    /// `secure`: the snapshot that listed it saw a password field.
    case element(AXUIElement, Fingerprint?, secure: Bool)
    case text(OCRText)
}

final class Registry {
    static var map: [String: Registered] = [:]
    static var counter = 0
    /// App most recently inspected. Subsequent input is delivered to this
    /// process by default, so interaction stays in the background.
    static var targetPid: pid_t?

    static func reset() {
        map.removeAll()
        counter = 0
        targetPid = nil
    }

    private static func next() -> String {
        counter += 1
        return "e\(counter)"
    }

    static func add(_ el: AXUIElement, _ facts: AXFacts? = nil) -> String {
        let id = next()
        map[id] = .element(
            el, facts.map { Fingerprint(role: $0.role, name: $0.title ?? $0.description) },
            secure: facts?.isSecure ?? false)
        return id
    }

    /// Whether the snapshot that handed out `id` listed a password field.
    static func listedSecure(_ id: String) -> Bool {
        if case .element(_, _, let secure) = map[id] { return secure }
        return false
    }

    static func add(_ text: OCRText) -> String {
        let id = next()
        map[id] = .text(text)
        return id
    }

    /// The element behind an id, without rechecking it.
    static func get(_ id: String) -> AXUIElement? {
        if case .element(let el, _, _) = map[id] { return el }
        return nil
    }

    /// The element behind an id, rechecked against what was listed.
    static func fresh(_ id: String) -> Result<AXUIElement, String> {
        switch map[id] {
        case nil:
            return .failure(fail(
                .staleElement,
                "unknown element_id \(id) — call get_app_state again to refresh ids",
                target: id,
                recoveryHint: "Call get_app_state again."))
        case .text:
            return .failure("error: \(id) is text read by OCR — click it, then use type_text")
        case .element(let el, let listed, _):
            var role: AnyObject?
            let err = AXUIElementCopyAttributeValue(el, kAXRoleAttribute as CFString, &role)
            if err == .invalidUIElement {
                return .failure(fail(
                    .staleElement,
                    "\(id) no longer exists — the app changed; call get_app_state again",
                    target: id,
                    recoveryHint: "Call get_app_state again."))
            }
            // A busy app may not answer in time; that says nothing about the element.
            guard err == .success, let listed else { return .success(el) }
            let now = Fingerprint(
                role: (role as? String) ?? "AXUnknown",
                name: axString(el, kAXTitleAttribute as String) ?? axString(el, kAXDescriptionAttribute as String))
            if now != listed {
                return .failure(fail(
                    .staleElement,
                    "\(id) changed since get_app_state (was \(listed.described), now \(now.described)); call get_app_state again",
                    target: id,
                    recoveryHint: "Call get_app_state again."))
            }
            return .success(el)
        }
    }

    /// The screen point an id stands for: an element's visible centre, or the
    /// middle of OCR text in its window as it is now.
    static func point(_ id: String) -> Result<CGPoint, String> {
        // Pointer input reaches a minimized window or hidden app only once it
        // is parked where it renders, which also moves it: park, then measure.
        if case .text(let text) = map[id] {
            if let refusal = WindowParking.shared.reach(pid: text.pid, window: nil) {
                return .failure("error: cannot use \(id): \(refusal)")
            }
            guard let frame = ocrScreenFrame(text) else {
                return .failure("error: the window \(id) was read from is gone — call get_app_state again")
            }
            return .success(CGPoint(x: frame.midX, y: frame.midY))
        }
        switch fresh(id) {
        case .failure(let message):
            return .failure(message)
        case .success(let el):
            if let pid = pidOf(el),
               let refusal = WindowParking.shared.reach(pid: pid, window: axElement(el, kAXWindowAttribute as String))
            {
                return .failure("error: cannot use \(id): \(refusal)")
            }
            guard let point = visibleCenter(of: el) else {
                return .failure(
                    "error: \(id) is not visible in its window — scroll it into view and call get_app_state again")
            }
            return .success(point)
        }
    }

    /// The OCR text behind an id, if that is what it is.
    static func text(_ id: String) -> OCRText? {
        if case .text(let text) = map[id] { return text }
        return nil
    }
}
