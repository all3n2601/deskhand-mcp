import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import Foundation
import ScreenCaptureKit

// MARK: - Server identity

let serverVersion = "0.10.0"
/// Protocol revisions this server speaks. A client asking for one gets it
/// echoed back; anything else gets the oldest, which every client understands.
let supportedProtocolVersions: Set<String> = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]
let fallbackProtocolVersion = "2024-11-05"

func negotiatedProtocolVersion(_ params: [String: Any]) -> String {
    if let requested = params["protocolVersion"] as? String, supportedProtocolVersions.contains(requested) {
        return requested
    }
    return fallbackProtocolVersion
}

/// Returned in the `initialize` result; identical in the Rust server.
let serverInstructions = "Deskhand operates this computer's desktop apps and, through the browser_* tools, the user's signed-in Chrome. For ordinary web form fields, use browser_form_snapshot then browser_fill with that snapshot_id; browser_fill replaces independent values, verifies them, and does not submit. For an inspectable same-origin frame, call browser_frames and pass that frame_id to browser_form_snapshot and browser_fill; cross-origin, opaque, and closed-shadow frames stay unsupported, and file upload inside a frame is unsupported. browser_snapshot and browser_read remain for general page structure; browser_type still only inserts into the focused control and is not a verified batch fill. Prefer browser_upload_file for known attachments; attachment_unverified means inspect before retrying. Native file_picker_state/file_picker_choose are macOS recovery only. Agent-created tabs close on provider disconnect; adopted tabs are released. For native apps, look, act, verify: call list_apps to find the app, use open_app with activate omitted when it is not running, then get_app_state (narrow it with query) before acting, and act on element ids such as e12 rather than screen coordinates. Ids belong to one snapshot, so call get_app_state again after the UI changes. Use structured state to verify results; use screenshot only for content the tree cannot describe, and zoom to read small text. Where the platform allows, input is delivered to the target app in the background and the agent has its own pointer, so the user can keep working; call activate_app only when a keystroke needs keyboard focus. For web pages prefer the browser_* tools, which work in the agent's own tab group, and release any tab adopted with browser_use_tab when done. For concurrent tasks sharing this MCP server, pass a distinct session_id on every browser call for each task; keep it stable, including cleanup. Separate sessions share website logins and cookies. Desktop apps and clipboard are not session-isolated. Pass return_state on an action to get current state back in the same call. Use run_steps for several actions you already know, like click, type, press return: one call, stopping at the first that fails. For delayed browser UI, use wait_for_selector with return_state and inspect readiness; a loaded tab is not SPA readiness. A timeout does not undo the action: re-observe with browser_snapshot and the same wait before repeating a non-idempotent action. Use browser_read to read a page's text. Never ask for, or type, a password or code yourself: browser_request_credentials lets the user enter it without you seeing it. If an action returns foreground_required, background-only mode refused an interfering fallback; do not work around it or activate the target another way. The user's Computer Use policy can block apps and sites or require their approval; when a call says so, do not work around it. Ask the user before anything irreversible, such as sending, deleting, purchasing or submitting forms on their behalf."
