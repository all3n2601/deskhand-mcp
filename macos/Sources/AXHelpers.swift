import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import Foundation
import ScreenCaptureKit

// MARK: - AX helpers

/// Host settings pass `COMPUTER_USE_AGENT_CURSOR=0` / `COMPUTER_USE_BROWSER=0` when
/// the matching Computer Use toggle is off. Missing or empty means enabled.
/// `name` is the tunable without its prefix (`BROWSER`); an embedder's
/// `envPrefix` is read first (see Identity.swift).
func envFlagDisabled(_ name: String) -> Bool {
    guard let raw = Identity.current.tunable(name)?
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased(),
        !raw.isEmpty
    else {
        return false
    }
    return raw == "0" || raw == "false" || raw == "off" || raw == "no"
}

/// The opt-in counterpart of `envFlagDisabled`, for tunables that are off
/// unless the host asks for them.
func envFlagEnabled(_ name: String) -> Bool {
    guard let raw = Identity.current.tunable(name)?
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased(),
        !raw.isEmpty
    else {
        return false
    }
    return raw == "1" || raw == "true" || raw == "on" || raw == "yes"
}

/// Remote control drives the real pointer, so the agent's overlay cursor would
/// be a second pointer chasing the first one.
var agentCursorEnabled: Bool { !envFlagDisabled("AGENT_CURSOR") && !RemoteControl.isEnabled }
/// Window/tab ownership glow is independent of the pointer preference. It is a
/// safety cue, so it defaults on and has its own opt-out.
var useIndicatorEnabled: Bool { !envFlagDisabled("USE_INDICATOR") }
var browserControlEnabled: Bool { !envFlagDisabled("BROWSER") }

func axCopy(_ el: AXUIElement, _ attr: String) -> AnyObject? {
    var value: AnyObject?
    return AXUIElementCopyAttributeValue(el, attr as CFString, &value) == .success ? value : nil
}

func axString(_ el: AXUIElement, _ attr: String) -> String? {
    guard let v = axCopy(el, attr) else { return nil }
    if let s = v as? String { return s.isEmpty ? nil : s }
    if let n = v as? NSNumber { return n.stringValue }
    return nil
}

func axBool(_ el: AXUIElement, _ attr: String) -> Bool? {
    (axCopy(el, attr) as? NSNumber)?.boolValue
}

func axChildren(_ el: AXUIElement) -> [AXUIElement] {
    (axCopy(el, kAXChildrenAttribute as String) as? [AXUIElement]) ?? []
}

/// Some background browsers expose `AXMainWindow` while returning an empty
/// `AXWindows` array until they have ever been foregrounded. Treat that main
/// window as the app's one usable window so cold background sessions remain
/// inspectable and targetable.
func axApplicationWindows(_ app: AXUIElement) -> [AXUIElement] {
    let windows = (axCopy(app, kAXWindowsAttribute as String) as? [AXUIElement]) ?? []
    if !windows.isEmpty { return windows }
    return axElement(app, kAXMainWindowAttribute as String).map { [$0] } ?? []
}

func axActions(_ el: AXUIElement) -> [String] {
    var names: CFArray?
    guard AXUIElementCopyActionNames(el, &names) == .success else { return [] }
    return (names as? [String]) ?? []
}

func axPoint(_ el: AXUIElement, _ attr: String) -> CGPoint? {
    guard let v = axCopy(el, attr), CFGetTypeID(v) == AXValueGetTypeID() else { return nil }
    var p = CGPoint.zero
    return AXValueGetValue(v as! AXValue, .cgPoint, &p) ? p : nil
}

func axSize(_ el: AXUIElement, _ attr: String) -> CGSize? {
    guard let v = axCopy(el, attr), CFGetTypeID(v) == AXValueGetTypeID() else { return nil }
    var s = CGSize.zero
    return AXValueGetValue(v as! AXValue, .cgSize, &s) ? s : nil
}

/// Read an attribute that should hold another element, checking the type first.
/// A blind `as!` here would crash on any app that returns something unexpected.
func axElement(_ el: AXUIElement, _ attr: String) -> AXUIElement? {
    guard let v = axCopy(el, attr), CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }
    return (v as! AXUIElement)
}

func elementCenter(_ el: AXUIElement) -> CGPoint? {
    guard let p = axPoint(el, kAXPositionAttribute as String),
          let s = axSize(el, kAXSizeAttribute as String) else { return nil }
    return CGPoint(x: p.x + s.width / 2, y: p.y + s.height / 2)
}
