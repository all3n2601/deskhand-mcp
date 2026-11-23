import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import Foundation
import ScreenCaptureKit

// MARK: - Clipboard

func toolClipboardRead(_ args: [String: Any]) -> String {
    let maxChars = min(max((args["max_chars"] as? Int) ?? 20_000, 1), 200_000)
    // NSPasteboard is AppKit; keep it on the main thread like activate.
    let text = DispatchQueue.main.sync { NSPasteboard.general.string(forType: .string) }
    guard let text, !text.isEmpty else { return "(the clipboard holds no text)" }
    let total = text.count
    if total <= maxChars { return text }
    return String(text.prefix(maxChars))
        + "\n… truncated: showing \(maxChars) of \(total) characters; raise max_chars to read more"
}

func toolClipboardWrite(_ args: [String: Any]) -> String {
    guard let text = args["text"] as? String else { return "error: missing required argument 'text'" }
    let written = DispatchQueue.main.sync { () -> Bool in
        let pasteboard = NSPasteboard.general
        pasteboard.clearContents()
        return pasteboard.setString(text, forType: .string)
    }
    guard written else { return "error: could not write the clipboard" }
    return "copied \(text.count) characters to the clipboard, replacing what was there"
}
