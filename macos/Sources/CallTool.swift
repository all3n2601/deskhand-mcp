import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import Foundation
import ScreenCaptureKit

/// One tool call's result, as `tools/call` answers it. `run_steps` calls this
/// for every step, so a step gets exactly the checks a direct call would.

func callTool(
    _ name: String,
    _ args: [String: Any],
    isCancelled: @escaping () -> Bool = { false }
) -> [String: Any] {
    showWindowUseIndicator(for: name, args: args)
    defer { showWindowUseIndicator(for: name, args: args) }
    // Handled ahead of the Accessibility check: screen capture is gated by
    // Screen Recording, a separate permission, so screenshots should still
    // work if only that one is granted.
    if name == "wait" {
        let out = toolWait(args, isCancelled: isCancelled)
        return textResult(out, isError: out.hasPrefix("error:"))
    }
    if name == "zoom" {
        guard let x0 = args["x0"] as? Double, let y0 = args["y0"] as? Double,
              let x1 = args["x1"] as? Double, let y1 = args["y1"] as? Double,
              x0.isFinite, y0.isFinite, x1.isFinite, y1.isFinite
        else {
            return textResult(
                "error: zoom needs x0, y0, x1, y1 in screen coordinates (the space click uses)",
                isError: true)
        }
        let rect = CGRect(x: min(x0, x1), y: min(y0, y1), width: abs(x1 - x0), height: abs(y1 - y0))
        guard rect.width >= 4, rect.height >= 4 else {
            return textResult(
                "error: zoom region must be at least 4×4 points", isError: true)
        }
        let maxWidth = clampedMaxWidth(args)
        let encoding: ImageEncoding
        do { encoding = try ImageEncoding.parse(args) } catch {
            return textResult("\(error)", isError: true)
        }
        guard let shot = captureRegion(rect: rect, maxWidth: maxWidth, encoding: encoding) else {
            return textResult(
                captureErrorText("that region"), isError: true)
        }
        return imageResult(shot, label: "zoomed region")
    }
    if name == "screenshot" {
        let encoding: ImageEncoding
        do { encoding = try ImageEncoding.parse(args) } catch {
            return textResult("\(error)", isError: true)
        }
        if let display = args["display"] as? Int {
            let maxWidth = clampedMaxWidth(args)
            if (args["live"] as? Bool) == true {
                return liveScreenshotResult(
                    args, display: display, maxWidth: maxWidth, encoding: encoding)
            }
            guard let shot = captureDisplay(index: display, maxWidth: maxWidth, encoding: encoding) else {
                return textResult(
                    captureErrorText("display \(display)"), isError: true)
            }
            return imageResult(shot, label: "display \(display)")
        }
        guard let query = args["app"] as? String, let resolved = resolveApp(query) else {
            return textResult(
                "error: no running app matching \(args["app"] as? String ?? "<missing app argument>")",
                isError: true)
        }
        if let refusal = PolicyStore.checkApp(resolved.app) {
            return textResult(refusal, isError: true)
        }
        let maxWidth = clampedMaxWidth(args)
        // Firefox can render and capture its active page while its full-screen
        // window lives on another Space. Prefer that route for Zen: unlike a
        // desktop screenshot it contains the webpage viewport, not browser UI.
        if resolved.app.bundleIdentifier == "app.zen-browser.zen" {
            switch BrowserBridge.shared.zenScreenshot() {
            case .success(let payload):
                guard let result = zenPageCaptureResult(
                    payload, maxWidth: maxWidth, encoding: encoding)
                else {
                    return textResult(
                        "error: the Zen capture extension returned an invalid image", isError: true)
                }
                return result
            case .failure(let message):
                return textResult("error: could not capture Zen's active page: \(message)", isError: true)
            case .link:
                return textResult(
                    "error: could not capture Zen's active page: the Zen capture extension is not connected",
                    isError: true)
            }
        }
        // A minimized window or hidden app has nothing to capture until parked.
        if let refusal = WindowParking.shared.reach(pid: resolved.app.processIdentifier, window: nil) {
            return textResult("error: cannot capture: \(refusal)", isError: true)
        }
        guard let shot = captureWindow(
            pid: resolved.app.processIdentifier, maxWidth: maxWidth, encoding: encoding)
        else {
            return textResult(
                captureErrorText("a window of \(resolved.app.localizedName ?? query)"),
                isError: true)
        }
        return imageResult(
            shot, label: "window of \(resolved.app.localizedName ?? query)")
    }

    // list_displays / browser_* do not need Accessibility — Screen
    // Recording / Chrome bridge only. Keep them ahead of the AX gate so
    // the Screen Recording-only flow can still recover (Bot finding).
    if name == "browser_screenshot" {
        return toolBrowserScreenshot(args)
    }
    if name == "list_displays" || name.hasPrefix("browser_") || name.hasPrefix("clipboard_") {
        let out = dispatch(name, args)
        return textResult(
            out,
            isError: out.hasPrefix("error:"),
            operation: name,
            sessionID: args["session_id"] as? String)
    }

    if !AXIsProcessTrusted() {
        return textResult(
            "Accessibility permission is not granted to the host app. Enable it in "
            + "System Settings → Privacy & Security → Accessibility, then restart the app.",
            isError: true)
    }
    if name == "observe_app" { return observeAppResult(args) }
    let out = dispatch(name, args)
    let failed = out.hasPrefix("error:")
    let version = failed ? nil : stateVersion(name: name, args: args, text: out)
    if name == "open_app" {
        let report = openAppOutcome(out)
        return textResult(
            out,
            isError: failed,
            operation: name,
            outcome: report.outcome,
            windowReady: report.windowReady,
            stateVersion: version)
    }
    return textResult(
        out,
        isError: failed,
        operation: name,
        sessionID: args["session_id"] as? String,
        stateVersion: version)
}

private let stateVersionsLock = NSLock()
private var stateVersions = StateVersionBook()

private let desktopMutations: Set<String> = [
    "click", "type_text", "press_key", "scroll", "right_click", "drag", "set_value", "select_text",
    "edit_text", "open_app", "activate_app", "media_control",
]
private let browserMutations: Set<String> = [
    "browser_click", "browser_type", "browser_fill", "browser_press_key", "browser_navigate",
    "browser_select_option", "browser_upload_file", "browser_handle_dialog",
]

private func stateVersion(name: String, args: [String: Any], text: String) -> Int? {
    stateVersionsLock.lock()
    defer { stateVersionsLock.unlock() }
    if name == "get_app_state", let app = args["app"] as? String {
        return stateVersions.observe("app:\(app)", outline: text)
    }
    if name == "browser_snapshot", let tab = args["tab_id"] as? Int {
        return stateVersions.observe("tab:\(tab)", outline: text)
    }
    if desktopMutations.contains(name) {
        let key = (args["app"] as? String).map { "app:\($0)" } ?? stateVersions.lastApp
        if let key { return stateVersions.mutated(key) }
    }
    if browserMutations.contains(name), let tab = args["tab_id"] as? Int {
        return stateVersions.mutated("tab:\(tab)")
    }
    return nil
}
