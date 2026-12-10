import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import Foundation
import ScreenCaptureKit

// MARK: - Browser tools over the extension

/// Render a bridge reply as tool text, or the failure as an error line.
func bridgeText(_ result: BridgeOutcome, _ describe: ([String: Any]) -> String) -> String {
    switch result {
    case .failure(let message): return "error: \(message)"
    case .success(let payload): return describe(payload)
    }
}

/// Snapshots and selector waits see the page and its open shadow roots, not
/// the documents inside frames; say how many visible frames were left out.
func framesPhrase(_ frames: Int) -> String { frames == 1 ? "1 embedded frame" : "\(frames) embedded frames" }

func framesNote(_ frames: Int) -> String {
    "note: \(framesPhrase(frames)) on the page \(frames == 1 ? "was" : "were") not searched — controls inside a frame are not listed here; take a screenshot to see them"
}

func fileInputSnapshotSuffix(_ element: [String: Any]) -> String {
    guard element["fileInput"] as? Bool == true else { return "" }
    var extra = ""
    if element["multiple"] as? Bool == true { extra += " (multiple)" }
    if let accept = element["accept"] as? String, !accept.isEmpty { extra += " accept=\(accept)" }
    if let count = element["selectedCount"] as? Int, count > 0 { extra += " \(count) selected" }
    return extra
}

func describeUpload(_ payload: [String: Any], tabId: Int) -> String {
    if payload["status"] as? String == "attachment_unverified" {
        return "attachment_unverified: " + (payload["message"] as? String ?? "attachment attempted; inspect before retrying")
    }
    let count = payload["selectedCount"] as? Int ?? 0
    var line = "selected \(count) file(s) on file input in tab \(tabId)"
    if let target = payload["target"] as? String { line += " — \(target)" }
    if let files = payload["files"] as? [[String: Any]] {
        let names = files.compactMap { $0["name"] as? String }
        if !names.isEmpty { line += ": \(names.joined(separator: ", "))" }
    }
    if payload["inputReplaced"] as? Bool == true {
        line += "; the page replaced the input after receiving the file(s); the upload has most likely started; inspect the page before attaching again"
    } else if payload["inputCleared"] as? Bool == true {
        line += "; the page emptied the input after receiving the file(s); the upload has most likely started; inspect the page before attaching again"
    }
    if let error = payload["postStateError"] as? String { line += "; post-selection observation unavailable: \(error); do not attach again" }
    line += "; the browser input received the file(s) — website upload completion is not verified here"
    return line
}

func describeSnapshot(_ payload: [String: Any]) -> String {
    if let dialog = payload["jsDialog"] as? [String: Any] {
        let id = dialog["id"] as? String ?? "?"
        let type = dialog["type"] as? String ?? "alert"
        let message = dialog["message"] as? String ?? ""
        return "JavaScript \(type) dialog \(id) is open and the page is paused: \"\(message)\". Call browser_handle_dialog with dialog_id=\(id)"
    }
    let elements = payload["elements"] as? [[String: Any]] ?? []
    var lines = ["\(payload["title"] as? String ?? "?")  [\(payload["url"] as? String ?? "")]"]
    if payload["mode"] as? String == "changes" { return describeChanges(payload, header: lines[0]) }
    if let reason = payload["fullReason"] as? String { lines.append("full snapshot: \(reason)") }
    if let total = payload["total"] as? Int {
        let offset = payload["offset"] as? Int ?? 0
        let limit = payload["limit"] as? Int ?? 250
        let scope = payload["scope"] as? String ?? "page"
        lines.append("scope: \(scope); offset=\(offset), limit=\(limit), total=\(total)")
        if payload["truncated"] as? Bool == true, let next = payload["nextOffset"] as? Int {
            lines.append("truncated — continue with browser_snapshot offset=\(next), limit=\(limit) (same tab_id/session_id; numbers stay valid until reported gone)")
        }
        if let frames = payload["frames"] as? Int, frames > 0 { lines.append(framesNote(frames)) }
    }
    for element in elements { lines.append(snapshotRow(element, marker: "")) }
    return lines.joined(separator: "\n")
}

/// One element line, the same for full rows and for change-list rows.
func snapshotRow(_ element: [String: Any], marker: String) -> String {
    let index = element["i"] as? Int ?? -1
    let tag = element["tag"] as? String ?? "?"
    let label = element["label"] as? String ?? ""
    let offscreen = (element["inView"] as? Bool == false) ? "  (scrolled out of view)" : ""
    let back = (marker.isEmpty || element["back"] as? Bool != true) ? "" : " (back)"
    let prefix = marker.isEmpty ? "  " : "  \(marker) "
    return "\(prefix)[\(index)] \(tag)\(label.isEmpty ? "" : " \"\(label)\"")\(fileInputSnapshotSuffix(element))\(offscreen)\(back)"
}

/// A snapshot taken with changes_only: what was added, changed or removed
/// since the caller last saw this page.
func describeChanges(_ payload: [String: Any], header: String) -> String {
    let added = payload["added"] as? [[String: Any]] ?? []
    let changed = payload["changed"] as? [[String: Any]] ?? []
    let removed = payload["removed"] as? [Int] ?? []
    let unlisted = payload["unlisted"] as? Int ?? 0
    var lines = [header]
    if added.isEmpty && changed.isEmpty && removed.isEmpty {
        lines.append("no changes since your last snapshot of this page (\(payload["total"] as? Int ?? 0) elements)")
    } else {
        let scope = payload["scope"] as? String ?? "page"
        let unchanged = payload["unchanged"] as? Int ?? 0
        lines.append("changes since your last snapshot of this page (scope: \(scope); \(added.count) added, \(changed.count) changed, \(removed.count) removed, \(unchanged) unchanged)")
        for element in added { lines.append(snapshotRow(element, marker: "+")) }
        for element in changed { lines.append(snapshotRow(element, marker: "~")) }
        if !removed.isEmpty {
            var gone = removed.prefix(40).map { "[\($0)]" }.joined(separator: ", ")
            if removed.count > 40 { gone += ", and \(removed.count - 40) more" }
            lines.append("  − gone: \(gone)")
        }
    }
    if unlisted > 0 {
        lines.append("  \(unlisted) more elements you have not listed yet — page through them with browser_snapshot offset and limit")
    }
    if let frames = payload["frames"] as? Int, frames > 0 { lines.append(framesNote(frames)) }
    return lines.joined(separator: "\n")
}

func toolBrowserSnapshot(_ args: [String: Any]) -> String {
    guard let tabId = args["tab_id"] as? Int else { return "error: missing required argument 'tab_id'" }
    var params: [String: Any] = ["tabId": tabId]
    // Preserve invalid values too: the extension validates the same contract on
    // every platform instead of silently replacing a malformed request.
    for key in ["offset", "limit"] {
        if let value = args[key] { params[key] = value }
    }
    if let changesOnly = args["changes_only"] { params["changesOnly"] = changesOnly }
    if let zen = zenBrowserTool(args, "snapshot", params, { describeReadiness($0) + describeSnapshot($0) }) { return zen }
    return bridgeText(browserSessionCall("snapshot", withReturnState(params, args), args: args)) { payload in
        describeReadiness(payload) + describeSnapshot(payload)
    }
}

/// browser_read: the page text, and where to continue if it was cut off.
func describeRead(_ payload: [String: Any]) -> String {
    let text = payload["text"] as? String ?? ""
    let total = payload["total"] as? Int ?? 0
    let offset = payload["offset"] as? Int ?? 0
    let end = payload["end"] as? Int ?? total
    var out = "\(payload["title"] as? String ?? "?")  [\(payload["url"] as? String ?? "")]"
    if let matches = payload["matches"] as? Int {
        out += "\n\(matches) matching line\(matches == 1 ? "" : "s")"
    }
    out += "\n\n" + (text.isEmpty && total == 0 ? "(no readable text on this page)" : text)
    if offset > 0 || end < total {
        out += "\n\n… showing characters \(offset)–\(end) of \(total)"
        if end < total { out += "; call browser_read again with offset=\(end) for more" }
    }
    if let links = payload["links"] as? [[String: Any]] {
        out += "\n\nlinks (\(links.count)):"
        for link in links {
            out += "\n  \(link["text"] as? String ?? "")  [\(link["href"] as? String ?? "")]"
        }
    }
    return out
}

func toolBrowserRead(_ args: [String: Any]) -> String {
    guard let tabId = args["tab_id"] as? Int else { return "error: missing required argument 'tab_id'" }
    var params: [String: Any] = ["tabId": tabId]
    if let query = args["query"] as? String { params["query"] = query }
    if let maxChars = args["max_chars"] as? Int { params["maxChars"] = maxChars }
    if let offset = args["offset"] as? Int { params["offset"] = offset }
    if let links = args["include_links"] as? Bool { params["includeLinks"] = links }
    if let zen = zenBrowserTool(args, "read", params, describeRead) { return zen }
    return bridgeText(browserSessionCall("read", params, args: args), describeRead)
}

/// browser_request_credentials: what happened, never what was typed.
func describeCredentials(_ payload: [String: Any], tabId: Int) -> String {
    let origin = payload["origin"] as? String ?? "the site"
    if payload["timedOut"] as? Bool == true {
        return "the user did not answer the sign-in prompt for \(origin) in time; nothing was filled"
    }
    if payload["cancelled"] as? Bool == true {
        return "the user cancelled the sign-in prompt for \(origin); nothing was filled"
    }
    if let reason = payload["failed"] as? String { return "error: could not show the sign-in prompt: \(reason)" }
    let filled = (payload["filled"] as? [Int] ?? []).map(String.init)
    let missing = (payload["missing"] as? [Int] ?? []).map(String.init)
    var line = "the user filled \(filled.count) field\(filled.count == 1 ? "" : "s") on \(origin) in tab \(tabId) "
        + "(index \(filled.joined(separator: ", "))); the values are not shown to you. "
        + "Submit the form yourself, for example by clicking its sign-in button."
    if !missing.isEmpty {
        line += " Index \(missing.joined(separator: ", ")) had left the page and was not filled."
    }
    return line
}

func toolBrowserRequestCredentials(_ args: [String: Any]) -> String {
    if BackgroundOnly.isEnabled { return BackgroundOnly.refusal("show a credential window") }
    guard let tabId = args["tab_id"] as? Int else { return "error: missing required argument 'tab_id'" }
    guard let fields = args["fields"] as? [[String: Any]] else {
        return "error: missing required argument 'fields' — list the inputs by browser_snapshot index"
    }
    var params: [String: Any] = ["tabId": tabId, "fields": fields]
    if let reason = args["reason"] as? String { params["reason"] = reason }
    if let seconds = args["timeout_seconds"] as? Int {
        params["timeoutMs"] = min(max(seconds, 10), credentialMaxWaitSeconds) * 1000
    }
    let timeout = browserCallTimeout("request_credentials", args, sitesAsk: false)
    if let zen = zenBrowserTool(args, "request_credentials", params, timeout: timeout, { describeCredentials($0, tabId: tabId) }) {
        return zen
    }
    return bridgeText(browserSessionCall("request_credentials", params, args: args)) { payload in
        describeCredentials(payload, tabId: tabId)
    }
}

func toolBrowserHandleDialog(_ args: [String: Any]) -> String {
    if args["browser"] as? String == "zen" {
        return "error: unsupported: browser_handle_dialog needs the Chrome debugging bridge"
    }
    guard let tabId = args["tab_id"] as? Int else { return "error: missing required argument 'tab_id'" }
    guard let action = args["action"] as? String else { return "error: missing required argument 'action'" }
    var params: [String: Any] = ["tabId": tabId, "action": action]
    if let dialogId = args["dialog_id"] as? String { params["dialogId"] = dialogId }
    if let prompt = args["prompt_text"] as? String { params["promptText"] = prompt }
    return bridgeText(browserSessionCall("handle_dialog", params, args: args)) { payload in
        let dialog = payload["dialog"] as? [String: Any] ?? [:]
        let id = dialog["id"] as? String ?? "?"
        let type = dialog["type"] as? String ?? "dialog"
        let message = dialog["message"] as? String ?? ""
        let verb = payload["action"] as? String == "dismiss" ? "dismissed" : "accepted"
        return "\(verb) JavaScript \(type) \(id) in tab \(tabId): \"\(message)\""
    }
}

func toolBrowserScreenshot(_ args: [String: Any]) -> [String: Any] {
    guard let tabId = args["tab_id"] as? Int else {
        return textResult("error: missing required argument 'tab_id'", isError: true)
    }
    let zen = args["browser"] as? String == "zen"
    if !zen, let invalid = zenBrowserTool(args, "screenshot_tab", [:], { _ in "" }) {
        return textResult(invalid, isError: true)
    }
    let outcome = zen ? zenBrowserCall("screenshot_tab", ["tabId": tabId]) : browserSessionCall("screenshot", ["tabId": tabId], args: args)
    let browserName = zen ? "Zen" : "Chrome"
    switch outcome {
    case .failure(let message):
        return textResult("error: \(message)", isError: true)
    case .success(let payload):
        guard let data = payload["data"] as? String, !data.isEmpty, Data(base64Encoded: data) != nil else {
            return textResult("error: the extension returned no image", isError: true)
        }
        let width = payload["cssWidth"] as? Int ?? 0
        let height = payload["cssHeight"] as? Int ?? 0
        let clickNote = zen ? "In Zen, browser_click takes an index from browser_snapshot, not x and y." : "browser_click x and y are CSS pixels of this page."
        let text = "tab \(tabId) as \(browserName) rendered it, \(width)×\(height) CSS px. \(clickNote) This is not a display capture."
        return [
            "content": [
                ["type": "image", "data": data, "mimeType": "image/png"],
                ["type": "text", "text": text],
            ],
            "isError": false,
            "structuredContent": ["ok": true, "text": text],
        ]
    }
}

func toolBrowserPageErrors(_ args: [String: Any]) -> String {
    if args["browser"] as? String == "zen" {
        return "error: unsupported: browser_page_errors needs the Chrome debugging bridge"
    }
    guard let tabId = args["tab_id"] as? Int else { return "error: missing required argument 'tab_id'" }
    return bridgeText(browserSessionCall("page_errors", ["tabId": tabId], args: args)) { payload in
        let entries = payload["entries"] as? [[String: Any]] ?? []
        var lines = ["page errors in tab \(tabId): \(entries.count) since \(payload["since"] as? String ?? "?")"]
        if let note = payload["note"] as? String, !note.isEmpty { lines.append(note) }
        for entry in entries {
            let kind = entry["kind"] as? String ?? "error"
            let ago = entry["ago"] as? String ?? "?"
            let text = entry["text"] as? String ?? ""
            let url = entry["url"] as? String ?? ""
            lines.append("  \(ago) \(kind) \(text)\(url.isEmpty ? "" : " \(url)")")
        }
        if entries.isEmpty { lines.append("  none") }
        return lines.joined(separator: "\n")
    }
}

func toolBrowserHover(_ args: [String: Any]) -> String {
    guard let tabId = args["tab_id"] as? Int else { return "error: missing required argument 'tab_id'" }
    guard let index = args["index"] as? Int, index >= 0 else {
        return "error: index must be an element index from browser_snapshot"
    }
    let describe: ([String: Any]) -> String = { payload in
        var line = "hovered in tab \(tabId)"
        if let target = payload["target"] as? String {
            if payload["route"] as? String == "input" {
                line += " — \(target), with a real mouse move"
            } else {
                let why = payload["why"] as? String ?? "real input could not reach it"
                line += " — \(target), as page events (\(why))"
            }
        }
        return line
    }
    if let zen = zenBrowserTool(args, "hover", withExpectLabel(["tabId": tabId, "index": index], args), describe) { return zen }
    return bridgeText(browserSessionCall("hover", withExpectLabel(["tabId": tabId, "index": index], args), args: args), describe)
}

func toolBrowserSelectOption(_ args: [String: Any]) -> String {
    guard let tabId = args["tab_id"] as? Int else { return "error: missing required argument 'tab_id'" }
    guard let index = args["index"] as? Int, index >= 0 else {
        return "error: index must be an element index from browser_snapshot"
    }
    guard let values = args["values"] as? [String], !values.isEmpty, values.count <= 100 else {
        return "error: values must list 1 to 100 option values or labels"
    }
    let params = withExpectLabel(["tabId": tabId, "index": index, "values": values], args)
    let describe: ([String: Any]) -> String = { payload in
        let selected = (payload["selected"] as? [String])?.joined(separator: ", ") ?? ""
        let target = payload["target"] as? String ?? "select"
        let verb = payload["changed"] as? Bool == false ? "already selected" : "chose"
        return "\(verb) \(selected) in tab \(tabId) — \(target)"
    }
    if let zen = zenBrowserTool(args, "select_option", params, describe) { return zen }
    return bridgeText(browserSessionCall("select_option", params, args: args), describe)
}

func toolBrowserClick(_ args: [String: Any]) -> String {
    guard let tabId = args["tab_id"] as? Int else { return "error: missing required argument 'tab_id'" }
    var params: [String: Any] = ["tabId": tabId]
    if let index = args["index"] as? Int {
        params["index"] = index
    } else if let x = args["x"] as? Double, let y = args["y"] as? Double {
        params["x"] = x
        params["y"] = y
    } else {
        return "error: provide either index (from browser_snapshot), or both x and y"
    }
    params = withExpectLabel(params, args)
    // The Chrome extension paints the same agent pointer into the page. Keep
    // that as the source of truth for tab clicks — background tabs are not
    // composited, so a desktop overlay at guessed screen coords would lie.
    let describe: ([String: Any]) -> String = { payload in
        var line = "clicked in tab \(tabId)"
        // Which element an indexed click pressed and how, so a click the page
        // ignored can be told from one that went to a stale index.
        if let target = payload["target"] as? String {
            if payload["route"] as? String == "input" {
                line += " — \(target), with real mouse input"
            } else {
                let why = payload["why"] as? String ?? "real input could not reach it"
                line += " — \(target), as page events (\(why))"
            }
        }
        if let opened = payload["openedTabIds"] as? [Int], !opened.isEmpty {
            let ids = opened.map { "tab_id=\($0)" }.joined(separator: ", ")
            line += "; it opened \(ids), now one of the agent's tabs"
            if payload["restoredSelection"] as? Bool == true { line += " (Zen selected it; the user's tab was put back in front)" }
        }
        if let cursor = payload["cursor"] as? [String: Any] {
            if cursor["ok"] as? Bool == true {
                let glow = cursor["hasGlow"] as? Bool == true ? "glow" : "no-glow"
                let fill = cursor["darkFill"] as? Bool == true ? "dark-fill" : "fill"
                line += " (pointer \(glow), \(fill))"
            } else if let reason = cursor["reason"] as? String {
                line += " (pointer missing: \(reason))"
            }
        }
        return withPageAfter(line, payload)
    }
    if let zen = zenBrowserTool(args, "click", params, describe) { return zen }
    return bridgeText(browserSessionCall("click", withReturnState(params, args), args: args), describe)
}
