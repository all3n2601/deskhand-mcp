import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import Foundation
import ScreenCaptureKit

/// Pause between an action and the snapshot `return_state` takes, when the
/// app's accessibility notifications cannot be watched (see Settle.swift).
let returnStateSettle: useconds_t = 300_000

func dispatch(_ name: String, _ args: [String: Any]) -> String {
    let wantsState = statefulActions.contains(name) && args["return_state"] as? Bool == true
    // Note which sources were posting before the action, so the wait after it
    // sees the app react and then go quiet, past any background ticking.
    var settle: (() -> Settled)?
    if wantsState, let raw = lastAppStateArgs?["app"] as? String, let pid = pid_t(raw) {
        let monitor = AXEventMonitor.shared
        if monitor.watch(pid) {
            let background = monitor.background()
            let action = ProcessInfo.processInfo.systemUptime
            let look = lastReadUsedOCR ? WindowLook(pid: pid) : nil
            settle = {
                waitForQuiet(before: 0, probe: { monitor.reactions(since: action, excluding: background) },
                             look: look.map { l in { l.changed() } })
            }
        }
    }
    let out = dispatchTool(name, args)
    guard wantsState, !out.hasPrefix("error:") else {
        return out
    }
    guard var again = lastAppStateArgs else {
        return out + "\n\n(return_state: no app has been read yet — call get_app_state first)"
    }
    if let settle { _ = settle() } else { usleep(returnStateSettle) }
    if let query = args["state_query"] as? String { again["query"] = query }
    let state = toolGetAppState(again)
    if state.hasPrefix("error:") { return out + "\n\n(return_state: could not read the app again: \(state))" }
    return out + "\n\nstate after the action (earlier ids are no longer valid):\n" + state
}

func dispatchTool(_ name: String, _ args: [String: Any]) -> String {
    if name.hasPrefix("browser_"), !browserControlEnabled {
        return "error: browser control is disabled in Computer Use settings"
    }
    if name.hasPrefix("browser_") {
        BrowserBridge.shared.reconnectIfOrphaned()
        if let value = args["session_id"] {
            guard let session = value as? String, !session.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  session.utf16.count <= 128 else {
                return "error: session_id must be a nonblank string of at most 128 characters"
            }
            // The accessibility fallback has one shared window, so it cannot
            // honor task isolation. Never silently route scoped calls there.
            // Zen calls never take that fallback, so Chrome's link is irrelevant.
            guard BrowserBridge.shared.isConnected || args["browser"] as? String == "zen" else {
                let command = String(name.dropFirst("browser_".count))
                return "error: isolated browser sessions require the connected Chrome extension. "
                    + BrowserBridge.shared.explain(command, args, .noHost)
            }
        }
    }
    switch name {
    case "list_apps": return toolListApps()
    case "open_app": return toolOpenApp(args)
    case "get_app_state": return toolGetAppState(args)
    case "click": return toolClick(args)
    case "type_text": return toolTypeText(args)
    case "press_key": return toolPressKey(args)
    case "scroll": return toolScroll(args)
    case "activate_app": return toolActivateApp(args)
    case "list_displays": return toolListDisplays(args)
    case "right_click": return toolRightClick(args)
    case "drag": return toolDrag(args)
    case "set_value": return toolSetValue(args)
    case "select_text": return toolSelectText(args)
    case "read_text": return toolReadText(args)
    case "hover": return toolHover(args)
    case "wait": return toolWait(args)
    case "clipboard_read": return toolClipboardRead(args)
    case "clipboard_write": return toolClipboardWrite(args)
    case "wait_for_state": return toolWaitForState(args)
    case "edit_text": return toolEditText(args)
    case "open_resource": return toolOpenResource(args)
    case "list_windows": return toolListWindows(args)
    case "manage_window": return toolManageWindow(args)
    case "get_media_state": return toolGetMediaState(args)
    case "media_control": return toolMediaControl(args)
    case "menu_action": return toolMenuAction(args)
    case "browser_open_tab": return toolBrowserOpenTab(args)
    case "browser_list_tabs": return toolBrowserListTabs(args)
    case "browser_use_tab": return toolBrowserUseTab(args)
    case "browser_preserve_tab": return toolBrowserPreserveTab(args)
    case "browser_release_tab": return toolBrowserReleaseTab(args)
    case "browser_select_tab": return toolBrowserSelectTab(args)
    case "browser_close_tab": return toolBrowserCloseTab(args)
    case "browser_snapshot": return toolBrowserSnapshot(args)
    case "browser_read": return toolBrowserRead(args)
    case "browser_click": return toolBrowserClick(args)
    case "browser_select_option": return toolBrowserSelectOption(args)
    case "browser_hover": return toolBrowserHover(args)
    case "browser_handle_dialog": return toolBrowserHandleDialog(args)
    case "browser_page_errors": return toolBrowserPageErrors(args)
    case "browser_type": return toolBrowserType(args)
    case "browser_frames": return toolBrowserFrames(args)
    case "browser_form_snapshot": return toolBrowserFormSnapshot(args)
    case "browser_fill": return toolBrowserFill(args)
    case "file_picker_state": return toolFilePickerState(args)
    case "file_picker_choose": return toolFilePickerChoose(args)
    case "browser_upload_file": return toolBrowserUploadFile(args)
    case "browser_request_credentials": return toolBrowserRequestCredentials(args)
    case "browser_press_key": return toolBrowserPressKey(args)
    case "browser_navigate": return toolBrowserNavigate(args)
    case "browser_close_all_tabs": return toolBrowserCloseAllTabs(args)
    default: return "error: unknown tool \(name)"
    }
}
