import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import Foundation
import ScreenCaptureKit

enum BrowserFill {
    /// Shape checks for `browser_fill` before the extension is asked to mutate.
    static func validated(tabId: Int?, snapshotId: String?, entries: [Any]?, frameId: Any? = nil) -> Result<(Int, String, [[String: Any]], String?), String> {
        guard let tabId else { return .failure("missing required argument 'tab_id'") }
        guard let snapshotId, !snapshotId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, snapshotId.count <= 200 else {
            return .failure("snapshot_id must be the nonblank id from browser_form_snapshot")
        }
        let frame: String?
        switch validatedFrameId(frameId) {
        case .failure(let message): return .failure(message)
        case .success(let value): frame = value
        }
        guard let entries, !entries.isEmpty, entries.count <= 40 else {
            return .failure("entries must list 1 to 40 fields")
        }
        var seen = Set<Int>()
        var clean: [[String: Any]] = []
        for item in entries {
            guard let entry = item as? [String: Any] else { return .failure("each entry must be an object with index and value") }
            guard let index = entry["index"] as? Int, index >= 0 else {
                return .failure("each entry needs an index from browser_form_snapshot")
            }
            if seen.contains(index) { return .failure("duplicate index \(index) — each field may be filled once") }
            seen.insert(index)
            guard let value = normalized(entry["value"]) else { return .failure("index \(index) has an unsupported value") }
            clean.append(["index": index, "value": value])
        }
        return .success((tabId, snapshotId, clean, frame))
    }

    static func normalized(_ value: Any?) -> Any? {
        if let text = value as? String, text.count <= 20_000 { return text }
        if let flag = value as? Bool { return flag }
        if let list = value as? [String], !list.isEmpty, list.count <= 40, list.allSatisfy({ $0.count <= 20_000 }), Set(list).count == list.count {
            return list
        }
        return nil
    }
}

func formText(_ value: Any?) -> String {
    if let text = value as? String {
        let flat = text.replacingOccurrences(of: "\n", with: " ")
        let shown = flat.count > 120 ? String(flat.prefix(120)) + "…" : flat
        return "\"\(shown.replacingOccurrences(of: "\"", with: "\\\""))\""
    }
    if let flag = value as? Bool { return flag ? "true" : "false" }
    if let list = value as? [String] { return list.map { formText($0) }.joined(separator: ", ") }
    return ""
}

func describeFormField(_ field: [String: Any]) -> String {
    let index = field["index"] as? Int ?? -1
    let type = field["type"] as? String ?? "?"
    var line = "  [\(index)] \(type)"
    if let name = field["name"] as? String, !name.isEmpty { line += " \"\(name)\"" }
    if field["secret"] as? Bool == true {
        line += " secret (value omitted)"
    } else if let value = field["value"] {
        let rendered = formText(value)
        if !rendered.isEmpty { line += " value=\(rendered)" }
    }
    if let checked = field["checked"] as? Bool { line += " checked=\(checked ? "true" : "false")" }
    if let option = field["option"] { let rendered = formText(option); if !rendered.isEmpty { line += " option=\(rendered)" } }
    if let format = field["format"] as? String, !format.isEmpty { line += " format=\(format)" }
    if let editable = field["editable"] as? Bool { line += editable ? " editable" : " not editable" }
    if field["required"] as? Bool == true { line += " required" }
    if field["invalid"] as? Bool == true { line += " invalid" }
    if let validation = field["validation"] as? String, !validation.isEmpty { line += " validation=\(formText(validation))" }
    if let options = field["options"] as? [[String: Any]], !options.isEmpty {
        let rendered = options.map { option -> String in
            let value = option["value"] as? String ?? ""
            let label = option["label"] as? String ?? ""
            return label.isEmpty || label == value ? value : "\(value)|\(label)"
        }.joined(separator: ", ")
        line += " options=\(rendered)"
    }
    if field["multiple"] as? Bool == true { line += " multiple" }
    if let unsupported = field["unsupported"] as? String, !unsupported.isEmpty { line += " unsupported=\(unsupported)" }
    return line
}

func formDocumentURL(_ payload: [String: Any]) -> String {
    let raw = payload["url"] as? String ?? ""
    guard let frameId = payload["frameId"] as? String, !frameId.isEmpty else { return raw }
    if let cut = raw.firstIndex(where: { $0 == "?" || $0 == "#" }) { return String(raw[..<cut]) }
    return raw
}

func describeFrames(_ payload: [String: Any]) -> String {
    let frames = payload["frames"] as? [[String: Any]] ?? []
    let origin = payload["parentOrigin"] as? String ?? ""
    let path = payload["parentPath"] as? String ?? ""
    var lines = ["frames: \(frames.count) in \(origin)\(path)"]
    for frame in frames {
        let id = frame["frameId"] as? String ?? "?"
        let frameOrigin = frame["origin"] as? String ?? ""
        let framePath = frame["path"] as? String ?? ""
        var line = "\(id) \(frameOrigin)\(framePath)"
        if let title = frame["title"] as? String, !title.isEmpty { line += " \"\(title)\"" }
        if frame["supported"] as? Bool == true {
            line += " supported"
        } else {
            line += " unsupported: \(frame["reason"] as? String ?? "unsupported")"
        }
        lines.append(line)
    }
    if payload["browser"] as? String == "zen" {
        lines.append("pass a supported frame_id to browser_form_snapshot and browser_fill; Zen inspects cross-origin frames; file upload in frames is unsupported")
    } else {
        lines.append("pass a supported frame_id to browser_form_snapshot; cross-origin, opaque, and closed-shadow frames are not inspected; file upload in frames is unsupported")
    }
    return lines.joined(separator: "\n")
}

func validatedFrameId(_ value: Any?) -> Result<String?, String> {
    if value == nil { return .success(nil) }
    guard let text = value as? String, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, text.count <= 64 else {
        return .failure("frame_id must be the id from browser_frames")
    }
    return .success(text)
}

func describeFormSnapshot(_ payload: [String: Any]) -> String {
    let fields = payload["fields"] as? [[String: Any]] ?? []
    var summary = "fields: \(fields.count)"
    if let frames = payload["frames"] as? Int, frames > 0 {
        summary += "; \(framesPhrase(frames)) not inspected; use browser_frames"
    }
    var lines = [
        "\(payload["title"] as? String ?? "?")  [\(formDocumentURL(payload))]",
        "snapshot_id: \(payload["snapshotId"] as? String ?? "")",
    ]
    if let frameId = payload["frameId"] as? String, !frameId.isEmpty { lines.append("frame_id: \(frameId)") }
    lines.append(summary)
    lines.append(contentsOf: fields.map(describeFormField))
    lines.append("indices belong to this form snapshot only")
    return lines.joined(separator: "\n")
}

func describeFormFill(_ payload: [String: Any], tabId: Int) -> String {
    let status = payload["status"] as? String ?? "unknown"
    let applied = payload["applied"] as? [Int] ?? []
    let remaining = payload["remaining"] as? [Int] ?? []
    let appliedList = applied.map(String.init).joined(separator: ", ")
    let remainingList = remaining.map(String.init).joined(separator: ", ")
    let appliedText = appliedList.isEmpty ? "no field was kept" : "applied index \(appliedList) kept (not rolled back)"
    let remainingText = remainingList.isEmpty ? "no remaining entries" : "remaining index \(remainingList) not applied"
    var line: String
    if status == "filled" {
        line = "filled \(applied.count) field(s) in tab \(tabId); values retained"
        if let validation = payload["validation"] as? [[String: Any]], !validation.isEmpty {
            let notes = validation.map { item -> String in
                let index = item["index"] as? Int ?? -1
                let message = item["message"] as? String ?? ""
                return "[\(index)] \(formText(message))"
            }.joined(separator: "; ")
            line += "; validation: \(notes)"
        } else {
            line += "; no validation errors"
        }
        line += "; form was not submitted"
        if let note = payload["note"] as? String, !note.isEmpty { line += "; \(note)" }
    } else if status == "stopped" {
        line = "stopped in tab \(tabId); \(appliedText); \(remainingText)"
        if let reason = payload["reason"] as? String, !reason.isEmpty, reason != "value not retained" { line += "; \(reason)" }
        if let mismatch = payload["mismatch"] as? [String: Any], let index = mismatch["index"] as? Int {
            line += "; value not retained at index \(index)"
        }
        if let fresh = payload["newFields"] as? [[String: Any]], !fresh.isEmpty {
            let names = fresh.map { field -> String in
                let name = field["name"] as? String ?? ""
                let type = field["type"] as? String ?? "?"
                let required = field["required"] as? Bool == true ? ", required" : ""
                return "\"\(name)\" (\(type)\(required))"
            }.joined(separator: ", ")
            line += "; new field \(names)"
        }
        line += "; take a new browser_form_snapshot before filling anything else"
    } else {
        line = "fill outcome unknown in tab \(tabId); \(appliedText); \(remainingText); inspect the page before any further fill"
        if let message = payload["message"] as? String, !message.isEmpty { line += "; \(message)" }
    }
    if let frameId = payload["frameId"] as? String, !frameId.isEmpty { line += "; frame_id \(frameId)" }
    if let error = payload["postStateError"] as? String, !error.isEmpty {
        line += "; post-fill observation unavailable: \(error); inspect the page before any further fill"
    }
    return line
}

func toolBrowserFrames(_ args: [String: Any]) -> String {
    guard let tabId = args["tab_id"] as? Int else { return "error: missing required argument 'tab_id'" }
    if let zen = zenBrowserTool(args, "frames", ["tabId": tabId], describeFrames) { return zen }
    return bridgeText(browserSessionCall("frames", ["tabId": tabId], args: args)) { payload in
        describeFrames(payload)
    }
}

func toolBrowserFormSnapshot(_ args: [String: Any]) -> String {
    guard let tabId = args["tab_id"] as? Int else { return "error: missing required argument 'tab_id'" }
    switch validatedFrameId(args["frame_id"]) {
    case .failure(let message):
        return "error: \(message)"
    case .success(let frameId):
        var params: [String: Any] = ["tabId": tabId]
        if let frameId { params["frameId"] = frameId }
        let describe: ([String: Any]) -> String = { payload in
            var line = describeReadiness(payload) + describeFormSnapshot(payload)
            if let snapshot = payload["snapshot"] as? [String: Any] {
                line += "\n\npage after the action (a number stays valid until it is reported gone):\n" + describeSnapshot(snapshot)
            }
            return line
        }
        if let zen = zenBrowserTool(args, "form_snapshot", params, describe) { return zen }
        return bridgeText(browserSessionCall("form_snapshot", withReturnState(params, args), args: args), describe)
    }
}

func toolBrowserFill(_ args: [String: Any]) -> String {
    switch BrowserFill.validated(tabId: args["tab_id"] as? Int, snapshotId: args["snapshot_id"] as? String, entries: args["entries"] as? [Any], frameId: args["frame_id"]) {
    case .failure(let message):
        return "error: \(message)"
    case .success(let validated):
        let (tabId, snapshotId, entries, frameId) = validated
        var params: [String: Any] = ["tabId": tabId, "snapshotId": snapshotId, "entries": entries]
        if let frameId { params["frameId"] = frameId }
        if let zen = zenBrowserTool(args, "fill", params, { withPageAfter(describeFormFill($0, tabId: tabId), $0) }) { return zen }
        return bridgeText(browserSessionCall("fill", withReturnState(params, args), args: args)) { payload in
            withPageAfter(describeFormFill(payload, tabId: tabId), payload)
        }
    }
}
