import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import Foundation
import ScreenCaptureKit

func toolBrowserType(_ args: [String: Any]) -> String {
    guard let tabId = args["tab_id"] as? Int else { return "error: missing required argument 'tab_id'" }
    guard let text = args["text"] as? String else { return "error: missing required argument 'text'" }
    if let zen = zenBrowserTool(args, "type", ["tabId": tabId, "text": text], { payload in
        withPageAfter("typed \(text.count) characters into tab \(tabId)", payload)
    }) {
        return zen
    }
    return bridgeText(browserSessionCall("type", withReturnState(["tabId": tabId, "text": text], args), args: args)) { payload in
        withPageAfter("typed \(text.count) characters into tab \(tabId)", payload)
    }
}

func toolBrowserUploadFile(_ args: [String: Any]) -> String {
    guard let tabId = args["tab_id"] as? Int else { return "error: missing required argument 'tab_id'" }
    let index = args["index"] as? Int
    let paths = args["paths"] as? [String]
    switch BrowserUpload.validatedPaths(tabId: tabId, index: index, paths: paths) {
    case .failure(let message):
        return "error: \(message)"
    case .success(let validated):
        if args["browser"] as? String == "zen" { return zenUploadFiles(tabId: tabId, index: index ?? -1, paths: validated, args: args) }
        if let invalid = zenBrowserTool(args, "upload_file", [:], { _ in "" }) { return invalid }
        var params: [String: Any] = ["tabId": tabId, "index": index as Any, "files": validated]
        var metadata: [[String: Any]] = []
        for path in validated {
            guard let attributes = try? FileManager.default.attributesOfItem(atPath: path),
                  let size = attributes[.size] as? NSNumber else { return "error: file metadata changed before attachment" }
            metadata.append(["name": URL(fileURLWithPath: path).lastPathComponent, "size": size])
        }
        params["expectedFiles"] = metadata
        return bridgeText(browserSessionCall("upload_file", withReturnState(params, args), args: args)) { payload in
            withPageAfter(describeUpload(payload, tabId: tabId), payload)
        }
    }
}

/// Zen has no DevTools file API, so the bytes travel to its extension in
/// base64 chunks small enough for native messaging (about 1 MB a message).
/// The chunk size is a multiple of 3, so the chunks join into valid base64.
func zenUploadFiles(tabId: Int, index: Int, paths: [String], args: [String: Any] = [:]) -> String {
    let chunkBytes = 384 * 1024
    let maxBytes = 25 * 1024 * 1024
    var files: [[String: Any]] = []
    var total = 0
    for path in paths {
        guard let data = FileManager.default.contents(atPath: path) else { return "error: could not read \(path)" }
        total += data.count
        if total > maxBytes { return "error: Zen uploads are limited to 25 MB in total" }
        let uploadId = UUID().uuidString
        var seq = 0
        var offset = 0
        repeat {
            let end = min(offset + chunkBytes, data.count)
            let chunk = data.subdata(in: offset..<end).base64EncodedString()
            if case .failure(let message) = zenBrowserCall("upload_chunk", ["uploadId": uploadId, "seq": seq, "data": chunk]) {
                return "error: \(message)"
            }
            seq += 1
            offset = end
        } while offset < data.count
        files.append(["name": URL(fileURLWithPath: path).lastPathComponent, "size": data.count, "uploadId": uploadId])
    }
    let params = withReturnState(["tabId": tabId, "index": index, "files": files], args)
    let waits = params["returnState"] != nil || params["waitForSelector"] != nil
    return bridgeText(zenBrowserCall("upload_file", params, timeout: waits ? 55 : 40)) { payload in
        withPageAfter(describeUpload(payload, tabId: tabId), payload)
    }
}

func toolBrowserPressKey(_ args: [String: Any]) -> String {
    guard let tabId = args["tab_id"] as? Int else { return "error: missing required argument 'tab_id'" }
    guard let key = args["key"] as? String else { return "error: missing required argument 'key'" }
    let describe: ([String: Any]) -> String = { payload in
        var line = "pressed \(key) in tab \(tabId)"
        // Tab says where focus went, so the next type is not a guess.
        if payload["handledByPage"] as? Bool == true {
            line += " — the page handled it itself"
        } else if let focused = payload["focused"] as? String {
            line += " — focus is now on \(focused)"
        }
        return withPageAfter(line, payload)
    }
    if let zen = zenBrowserTool(args, "press", ["tabId": tabId, "key": key], describe) { return zen }
    return bridgeText(browserSessionCall("press", withReturnState(["tabId": tabId, "key": key], args), args: args), describe)
}

func describeCloseAllTabs(_ payload: [String: Any]) -> String {
    let closed = payload["closed"] as? Int ?? 0
    let released = payload["released"] as? Int ?? 0
    var parts: [String] = []
    let group = payload["browser"] as? String == "zen" ? "" : " and removed the tab group"
    if closed > 0 { parts.append("closed \(closed) agent tab\(closed == 1 ? "" : "s")\(group)") }
    if released > 0 { parts.append("released or retained \(released) tab\(released == 1 ? "" : "s") without closing") }
    parts.append(contentsOf: (payload["warnings"] as? [String] ?? []).map { "warning: " + $0 })
    return parts.isEmpty ? "nothing to clean up — the agent had no tabs open" : parts.joined(separator: ", ")
}

func toolBrowserCloseAllTabs(_ args: [String: Any]) -> String {
    if let zen = zenBrowserTool(args, "close_all_tabs", [:], describeCloseAllTabs) { return zen }
    guard BrowserBridge.shared.isConnected else {
        return "error: the Deskhand Chrome extension is not connected"
    }
    return bridgeText(browserSessionCall("close_all_tabs", args: args), describeCloseAllTabs)
}

func toolBrowserNavigate(_ args: [String: Any]) -> String {
    guard let tabId = args["tab_id"] as? Int else { return "error: missing required argument 'tab_id'" }
    guard let url = args["url"] as? String else { return "error: missing required argument 'url'" }
    if let zen = zenBrowserTool(args, "navigate", ["tabId": tabId, "url": url], { payload in
        withPageAfter("navigated tab \(tabId) to \(url)" + describeZenNavigation(payload), payload)
    }) {
        return zen
    }
    return bridgeText(browserSessionCall("navigate", withReturnState(["tabId": tabId, "url": url], args), args: args)) { payload in
        withPageAfter("navigated tab \(tabId) to \(url)", payload)
    }
}

/// Whole-browser tab list for the no-extension path. The accessibility
/// fallback cannot hand a tab to the agent, but showing what is open still
/// tells the model (and the user) what is there.
func listEveryChromeTabViaAppleScript() -> String {
    return Chrome.preservingFocus {
        switch Chrome.run("""
        tell application "Google Chrome"
            set out to ""
            repeat with w in windows
                set out to out & "window " & (id of w as string) & ":" & linefeed
                set activeIndex to active tab index of w
                repeat with i from 1 to (count tabs of w)
                    set t to tab i of w
                    set marker to "  "
                    if i is activeIndex then set marker to "* "
                    set out to out & marker & (i as string) & ". " & (title of t) & "  [" & (URL of t) & "]" & linefeed
                end repeat
            end repeat
            return out
        end tell
        """) {
        case .failure(let e):
            return "error: \(e)"
        case .success(let s):
            let body = s.isEmpty ? "  (no tabs)" : s
            return "every Chrome tab (* = active in its window):\n" + body
                + "\nthe Chrome extension is not connected, so the agent cannot take one of these over"
        }
    }
}

func toolBrowserUseTab(_ args: [String: Any]) -> String {
    guard let tabId = args["tab_id"] as? Int else { return "error: missing required argument 'tab_id'" }
    let describe: ([String: Any]) -> String = { payload in
        let title = payload["title"] as? String ?? ""
        let url = payload["url"] as? String ?? ""
        let adopted = payload["adopted"] as? Bool ?? false
        if !adopted {
            return "tab \(tabId) was already the agent's — nothing to take over"
        }
        let woken = payload["woken"] as? Bool == true ? " Zen had unloaded it, so it was loaded again in the background." : ""
        return "now driving the user's tab \(tabId) — \(title)  [\(url)]. It stayed where it was;\(woken) "
            + "call browser_release_tab when done, and never browser_close_tab it."
    }
    if let zen = zenBrowserTool(args, "use_tab", ["tabId": tabId], describe) { return zen }
    guard BrowserBridge.shared.isConnected else {
        return "error: taking over one of the user's tabs needs the Deskhand Chrome extension, "
            + "which is not connected. Without it, use browser_open_tab, or drive Chrome with "
            + "get_app_state + click."
    }
    return bridgeText(browserSessionCall("use_tab", ["tabId": tabId], args: args), describe)
}

func toolBrowserPreserveTab(_ args: [String: Any]) -> String {
    guard let tabId = args["tab_id"] as? Int else { return "error: tab_id is required" }
    return bridgeText(browserSessionCall("preserve_tab", ["tabId": tabId], args: args)) { payload in
        let status = payload["status"] as? String ?? "preservation_unverified"
        let url = payload["resumeUrl"] as? String ?? "URL unavailable"
        let warnings = (payload["cleanupWarnings"] as? [String] ?? []).joined(separator: "; ")
        return "\(status): tab \(tabId), \(url); ownership_released=\(payload["ownershipReleased"] as? Bool ?? false); browser-session handle only; website draft saving unverified. Re-adopt explicitly to resume. \(warnings)"
    }
}

func toolBrowserReleaseTab(_ args: [String: Any]) -> String {
    guard let tabId = args["tab_id"] as? Int else { return "error: missing required argument 'tab_id'" }
    if let zen = zenBrowserTool(args, "release_tab", ["tabId": tabId], { _ in "released tab \(tabId) back to the user" }) {
        return zen
    }
    guard BrowserBridge.shared.isConnected else {
        return "error: the Deskhand Chrome extension is not connected"
    }
    return bridgeText(browserSessionCall("release_tab", ["tabId": tabId], args: args)) { _ in
        "released tab \(tabId) back to the user"
    }
}

func describeTabs(_ payload: [String: Any]) -> String {
    let tabs = payload["tabs"] as? [[String: Any]] ?? []
    let everyTab = (payload["scope"] as? String) == "all"
    // Zen has no tab ownership, so its list carries no ownership tags.
    let zen = (payload["browser"] as? String) == "zen"
    let browserName = zen ? "Zen" : "Chrome"
    if tabs.isEmpty {
        return everyTab ? "\(browserName) has no tabs open" : "the agent has no tabs open yet — call browser_open_tab"
    }
    let count = "\(tabs.count) tab\(tabs.count == 1 ? "" : "s")"
    var lines = [everyTab ? "every \(browserName) tab (\(count)):" : "agent tab group (\(count)):"]
    for tab in tabs {
        let marker = (tab["active"] as? Bool == true) ? "* " : "  "
        var line = "\(marker)tab_id=\(tab["tabId"] as? Int ?? -1)  \(tab["title"] as? String ?? "")"
            + "  [\(tab["url"] as? String ?? "")]"
        if zen && tab["discarded"] as? Bool == true {
            line += "  (unloaded — readable once the user opens it)"
        } else if zen && tab["adopted"] as? Bool == true {
            line += "  (agent is driving this — the user's tab)"
        } else if zen && tab["owned"] as? Bool == true {
            line += "  (agent's own tab)"
        }
        // Only the whole-browser view mixes ownership, so only it needs the tag.
        if everyTab && !zen {
            if tab["adopted"] as? Bool == true {
                line += "  (agent is driving this — the user's tab)"
            } else if tab["owned"] as? Bool == true {
                line += "  (agent's own tab)"
            } else if tab["otherAgent"] as? Bool == true {
                line += "  (another agent's tab)"
            } else if tab["attachable"] as? Bool == false {
                line += "  (Chrome page — cannot be automated)"
            } else {
                line += "  (the user's — browser_use_tab to drive it)"
            }
        }
        lines.append(line)
    }
    if everyTab {
        lines.append("* = active in its window")
    }
    if let closed = payload["recentlyClosed"] as? [[String: Any]], !closed.isEmpty {
        lines.append("closed in the last hour:")
        for entry in closed {
            let id = entry["tabId"] as? Int ?? -1
            let detail = entry["detail"] as? String ?? (entry["reason"] as? String ?? "closed")
            lines.append("  tab_id=\(id) \(detail)")
        }
    }
    return lines.joined(separator: "\n")
}
