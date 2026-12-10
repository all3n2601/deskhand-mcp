// Prints one JSON object per on-screen-or-not window: {id, owner, title, layer, onscreen, w, h}.
import CoreGraphics
import Foundation

let list = (CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]]) ?? []
for w in list {
    let bounds = w[kCGWindowBounds as String] as? [String: Any] ?? [:]
    let row: [String: Any] = [
        "id": w[kCGWindowNumber as String] as? Int ?? 0,
        "owner": w[kCGWindowOwnerName as String] as? String ?? "",
        "title": w[kCGWindowName as String] as? String ?? "",
        "layer": w[kCGWindowLayer as String] as? Int ?? 0,
        "onscreen": w[kCGWindowIsOnscreen as String] as? Bool ?? false,
        "w": (bounds["Width"] as? NSNumber)?.intValue ?? 0,
        "h": (bounds["Height"] as? NSNumber)?.intValue ?? 0,
    ]
    if let data = try? JSONSerialization.data(withJSONObject: row), let s = String(data: data, encoding: .utf8) { print(s) }
}
