import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import Foundation
import ScreenCaptureKit

/// Explicit task scope allows multiple threads to share a single MCP process.
func browserSessionCall(_ command: String, _ params: [String: Any] = [:], args: [String: Any]) -> BridgeOutcome {
    var params = params
    let session = args["session_id"] as? String
    if let session { params["sessionId"] = session }
    params["leaseTtlMs"] = 180_000
    BrowserBridge.shared.noteSession(session)
    if BackgroundOnly.isEnabled { params["backgroundOnly"] = true }
    // The extension enforces the user's site rules, because only it knows
    // which page a tab is on at the moment of the action.
    let policy = PolicyStore.current()
    if let error = policy.error { return .failure("\(error) — fix it before using the browser") }
    if policy.hasSiteRules { params["sites"] = policy.sitesPayload }
    switch BrowserBridge.shared.reply(command, params, timeout: browserCallTimeout(command, args, sitesAsk: policy.sitesAsk)) {
    case .success(let result):
        if command == "close_all_tabs" { BrowserBridge.shared.forgetSession(session) }
        return .success(result)
    case .failure(let message): return .failure(message)
    // Say which link to Chrome is down and what to do, not just "disconnected" (#28).
    case .link(let link): return .failure(BrowserBridge.shared.explain(command, args, link))
    }
}

/// A page reader aimed at Zen. Zen's extension runs the Chrome extension's
/// readers through tabs.executeScript, so it answers with the same payload and
/// the Chrome describers format it. Zen has no tab ownership, so no session or
/// lease is sent; the user's site rules still are.
func zenBrowserCall(_ command: String, _ params: [String: Any], timeout: TimeInterval = 20) -> BridgeOutcome {
    var params = params
    let policy = PolicyStore.current()
    if let error = policy.error { return .failure("\(error) — fix it before using the browser") }
    if policy.hasSiteRules { params["sites"] = policy.sitesPayload }
    switch BrowserBridge.shared.zenCall(command, params, timeout: timeout) {
    case .success(let result): return .success(result)
    case .failure(let message) where message.contains("not connected"):
        return .failure("the Zen extension is not connected — check that Zen is running with the Deskhand Zen "
            + "add-on enabled (about:addons) and that `deskhand install-native-host` has been run; it reconnects "
            + "within seconds on its own. Without browser, these tools drive Chrome")
    case .failure(let message) where message.hasPrefix("unknown command: "):
        return .failure("the Deskhand Zen add-on installed in Zen is older than this server and does not know "
            + "\(command) — install the latest deskhand-zen .xpi from the release, then retry")
    case .failure(let message): return .failure(message)
    case .link(let link): return .failure(BrowserBridge.shared.explain(command, [:], link))
    }
}

/// The answer to a browser_* call that names Zen, or nil when it targets Chrome.
func zenBrowserTool(
    _ args: [String: Any], _ command: String, _ params: [String: Any], timeout: TimeInterval = 20,
    _ describe: ([String: Any]) -> String
) -> String? {
    switch args["browser"] as? String {
    case nil where args["browser"] == nil, "chrome": return nil
    case "zen":
        // The Zen extension answers return_state and wait_for_selector the way
        // Chrome's does, so pass them on and give the wait its own time.
        var stateful = withReturnState(params, args)
        // Zen keeps which session opened or took over each tab, so one task's
        // browser_close_all_tabs leaves another's tabs open.
        // Every command carries the caller, so snapshots and actions can
        // keep per-caller state (changes_only baselines) apart.
        if let session = args["session_id"] as? String { stateful["sessionId"] = session }
        stateful["clientId"] = mcpBrowserClientId
        let waits = stateful["returnState"] != nil || stateful["waitForSelector"] != nil
        // A Zen action can wait for a loading document (up to 5 s per page
        // script) or wake an unloaded tab (up to 10 s), so allow more than
        // Chrome's 20 s before calling it lost.
        return bridgeText(zenBrowserCall(command, stateful, timeout: max(timeout, 40) + (waits ? 15 : 0)), describe)
    default: return "error: browser must be \"chrome\" or \"zen\""
    }
}

/// How a Zen navigation ended, when it did not simply load: the extension
/// waits for the new document, but only so long.
func describeZenNavigation(_ payload: [String: Any]) -> String {
    guard let navigation = payload["navigation"] as? [String: Any] else { return "" }
    switch navigation["status"] as? String {
    case "timeout": return " — the page was still loading after \((navigation["elapsedMs"] as? Int ?? 0) / 1000) s; snapshot again before acting"
    case "failed": return " — the page did not load (\(navigation["error"] as? String ?? "load error"))"
    case "stopped": return " — the navigation stopped without a new page (a download, an empty response, or the page cancelled it)"
    default: return ""
    }
}

/// Default wait for a user answering browser_request_credentials, and the cap.
let credentialWaitSeconds = 180
let credentialMaxWaitSeconds = 600
/// Headroom over the extension's own waits, so it answers before we give up.
let promptGrace: TimeInterval = 15

/// How long to wait for the extension. Anything that can put a prompt in front
/// of the user, or wait for a page to load, needs longer than a plain command.
func browserCallTimeout(_ command: String, _ args: [String: Any], sitesAsk: Bool) -> TimeInterval {
    var timeout: TimeInterval = 20
    if command == "request_credentials" {
        timeout = TimeInterval(min(max((args["timeout_seconds"] as? Int) ?? credentialWaitSeconds, 10), credentialMaxWaitSeconds)) + promptGrace
    }
    // The extension's site approval prompt waits up to two minutes.
    if sitesAsk { timeout = max(timeout, 120 + promptGrace) }
    if args["return_state"] as? Bool == true || args["wait_for_selector"] != nil { timeout += 15 }
    return timeout
}

/// `return_state` for browser actions: ask the extension for a fresh snapshot.
func withReturnState(_ params: [String: Any], _ args: [String: Any]) -> [String: Any] {
    var params = params
    if args["return_state"] as? Bool == true { params["returnState"] = true }
    if let changesOnly = args["changes_only"] { params["changesOnly"] = changesOnly }
    if let selector = args["wait_for_selector"] { params["waitForSelector"] = selector }
    if let timeout = args["wait_timeout_ms"] { params["waitTimeoutMs"] = timeout }
    return params
}

/// `expect_label` for element actions: the extension refuses when the element's
/// label no longer matches.
func withExpectLabel(_ params: [String: Any], _ args: [String: Any]) -> [String: Any] {
    var params = params
    if let label = args["expect_label"] { params["expectLabel"] = label }
    return params
}

/// The line for an action, plus the page as it stands after it when the
/// extension sent one back (return_state).
func withPageAfter(_ line: String, _ payload: [String: Any]) -> String {
    guard let snapshot = payload["snapshot"] as? [String: Any] else { return line }
    return line + "\n\n" + describeReadiness(payload) + "page after the action (a number stays valid until it is reported gone):\n" + describeSnapshot(snapshot)
}

/// Readiness is separate from action success; never imply a retry is safe.
func describeReadiness(_ payload: [String: Any]) -> String {
    guard let readiness = payload["readiness"] as? [String: Any] else {
        // A current extension always reports readiness with an action's
        // snapshot, and a total with a snapshot. Without them the extension is
        // older than this server and silently ignored the new arguments; say so
        // rather than let the agent believe it waited or paged.
        let stale = payload["snapshot"] != nil || (payload["elements"] != nil && payload["total"] == nil)
        guard stale else { return "" }
        if payload["browser"] as? String == "zen" {
            return "note: the Zen add-on is older than this server, so wait_for_selector, offset and limit were ignored — install the latest deskhand-zen .xpi.\n"
        }
        return "note: the Chrome extension is older than this server, so wait_for_selector, offset and limit were ignored — update it and reload it at chrome://extensions.\n"
    }
    let status = readiness["status"] as? String ?? "unknown"
    let condition = readiness["condition"] as? String ?? "unknown"
    let elapsed = readiness["elapsedMs"] as? Int ?? 0
    var line = "readiness: \(status) (\(condition), \(elapsed) ms)"
    if let selector = readiness["selector"] as? String { line += " selector=\(selector)" }
    if let error = readiness["error"] as? String { line += " — \(error)" }
    if let frames = readiness["frames"] as? Int, frames > 0 { line += " — not searched: \(framesPhrase(frames))" }
    return line + "; only the stated condition was checked, not general app readiness. Re-observe with browser_snapshot before repeating a non-idempotent action.\n"
}

func toolBrowserOpenTab(_ args: [String: Any]) -> String {
    let url = (args["url"] as? String) ?? "about:blank"
    if let zen = zenBrowserTool(args, "open_tab", ["url": url], { payload in
        withPageAfter("opened \(url) in a new background Zen tab (tab_id=\(payload["tabId"] as? Int ?? -1))"
            + describeZenNavigation(payload), payload)
    }) { return zen }
    // The extension is the good path: it opens an inactive tab in a labelled
    // group inside the user's own signed-in Chrome. Without it, fall back to a
    // separate window driven through the accessibility API.
    if BrowserBridge.shared.isConnected {
        return bridgeText(browserSessionCall("open_tab", ["url": url], args: args)) { payload in
            "opened \(url) in the agent tab group (tab_id=\(payload["tabId"] as? Int ?? -1))"
        }
    }
    // Site rules are enforced by the extension; the accessibility fallback
    // cannot tell which page a window ends up on, so it must not run under them.
    let policy = PolicyStore.current()
    if let error = policy.error {
        return fail(.policyBlocked, "\(error) — fix it before using the browser", recoveryHint: "Fix the policy file before using the browser.")
    }
    if policy.hasSiteRules {
        return fail(
            .policyBlocked,
            "the user's Computer Use policy has site rules, which need the Chrome extension — ask the user to install it (see chrome-extension in the README)",
            recoveryHint: "Ask the user to install the Chrome extension.")
    }
    return Chrome.preservingFocus {
        switch Chrome.ensureAgentWindow() {
        case .failure(let e):
            return "error: could not open the agent window: \(e)"
        case .success(let id):
            let escaped = url
                .replacingOccurrences(of: "\\", with: "\\\\")
                .replacingOccurrences(of: "\"", with: "\\\"")
            switch Chrome.run("""
            tell application "Google Chrome"
                set w to window id \(id)
                make new tab at end of tabs of w with properties {URL:"\(escaped)"}
                set active tab index of w to (count tabs of w)
                return ((count tabs of w) as string)
            end tell
            """) {
            case .failure(let e):
                return "error: \(e)"
            case .success(let count):
                let n = count.trimmingCharacters(in: CharacterSet.whitespacesAndNewlines)
                return "opened \(url) as tab \(n) in the agent window (id \(id))"
            }
        }
    }
}

func toolBrowserListTabs(_ args: [String: Any]) -> String {
    if let zen = zenBrowserTool(args, "list_tabs", [:], describeTabs) { return zen }
    let all = args["all"] as? Bool ?? false
    if BrowserBridge.shared.isConnected {
        return bridgeText(browserSessionCall("list_tabs", ["all": all], args: args), describeTabs)
    }
    if all { return listEveryChromeTabViaAppleScript() }
    guard let id = Chrome.liveAgentWindowID() else {
        return "no agent window yet — call browser_open_tab first"
    }
    return Chrome.preservingFocus {
        switch Chrome.run("""
        tell application "Google Chrome"
            set w to window id \(id)
            set activeIndex to active tab index of w
            set out to ""
            repeat with i from 1 to (count tabs of w)
                set t to tab i of w
                set marker to "  "
                if i is activeIndex then set marker to "* "
                set out to out & marker & (i as string) & ". " & (title of t) & "  [" & (URL of t) & "]" & linefeed
            end repeat
            return out
        end tell
        """) {
        case .failure(let e):
            return "error: \(e)"
        case .success(let s):
            return "agent window \(id) (* = active):\n" + (s.isEmpty ? "  (no tabs)" : s)
        }
    }
}

/// What browser_select_tab actually did (#43). The extension only shows an
/// agent tab on its own when the user is already looking at one of the
/// agent's tabs, so "switched" would often be false. Worded as the Windows and
/// Linux server words it.
func describeSelectTab(_ tabId: Int, _ payload: [String: Any]) -> String {
    guard let activated = payload["activated"] as? Bool else {
        return "asked Chrome to select tab \(tabId); this browser extension is too old to report whether it became "
            + "visible — check browser_list_tabs, or update the extension"
    }
    if activated {
        return payload["windowFocused"] as? Bool == true
            ? "tab \(tabId) is now the visible tab and its Chrome window is in front"
            : "tab \(tabId) is now the visible tab in its window"
    }
    return "tab \(tabId) was NOT brought to front: the user is on one of their own tabs in that window, "
        + "so it stays in the background (browser_list_tabs still shows their tab as active). "
        + "browser_snapshot, browser_click, browser_type and browser_press_key work on it as it is; "
        + "pass bring_to_front=true to show it anyway, for example before native keyboard input or a screenshot"
}

func toolBrowserSelectTab(_ args: [String: Any]) -> String {
    if BackgroundOnly.isEnabled { return BackgroundOnly.refusal("make a browser tab visible") }
    if BrowserBridge.shared.isConnected {
        guard let tabId = args["tab_id"] as? Int ?? args["index"] as? Int else {
            return "error: missing required argument 'tab_id'"
        }
        var params: [String: Any] = ["tabId": tabId]
        if let force = args["bring_to_front"] as? Bool { params["bringToFront"] = force }
        return bridgeText(browserSessionCall("select_tab", params, args: args)) { payload in
            describeSelectTab(tabId, payload)
        }
    }
    guard let index = args["index"] as? Int else { return "error: missing required argument 'index'" }
    guard let id = Chrome.liveAgentWindowID() else {
        return "error: no agent window yet — call browser_open_tab first"
    }
    return Chrome.preservingFocus {
        switch Chrome.run("""
        tell application "Google Chrome"
            set w to window id \(id)
            if \(index) < 1 or \(index) > (count tabs of w) then return "out of range"
            set active tab index of w to \(index)
            return title of active tab of w
        end tell
        """) {
        case .failure(let e):
            return "error: \(e)"
        case .success(let title):
            return title == "out of range"
                ? "error: tab \(index) is out of range for the agent window"
                : "switched the agent window to tab \(index): \(title)"
        }
    }
}

/// browser_close_tab: an adopted tab is the user's, so the extension releases
/// it instead of closing it; say which happened.
func describeCloseTab(_ payload: [String: Any], tabId: Int) -> String {
    if payload["released"] != nil {
        return "released tab \(tabId) back to the user instead of closing it — it is the user's tab"
    }
    return "closed tab \(tabId)"
}

func toolBrowserCloseTab(_ args: [String: Any]) -> String {
    if args["browser"] as? String == "zen" {
        guard let tabId = args["tab_id"] as? Int else { return "error: missing required argument 'tab_id'" }
        return zenBrowserTool(args, "close_tab", ["tabId": tabId]) { describeCloseTab($0, tabId: tabId) } ?? ""
    }
    if let invalid = zenBrowserTool(args, "close_tab", [:], { _ in "" }) { return invalid }
    if BrowserBridge.shared.isConnected {
        guard let tabId = args["tab_id"] as? Int ?? args["index"] as? Int else {
            return "error: missing required argument 'tab_id'"
        }
        return bridgeText(browserSessionCall("close_tab", ["tabId": tabId], args: args)) { payload in
            describeCloseTab(payload, tabId: tabId)
        }
    }
    guard let index = args["index"] as? Int else { return "error: missing required argument 'index'" }
    guard let id = Chrome.liveAgentWindowID() else {
        return "error: no agent window yet"
    }
    return Chrome.preservingFocus {
        switch Chrome.run("""
        tell application "Google Chrome"
            set w to window id \(id)
            if \(index) < 1 or \(index) > (count tabs of w) then return "out of range"
            close tab \(index) of w
            return "ok"
        end tell
        """) {
        case .failure(let e):
            return "error: \(e)"
        case .success(let s):
            return s == "out of range" ? "error: tab \(index) is out of range" : "closed tab \(index)"
        }
    }
}
