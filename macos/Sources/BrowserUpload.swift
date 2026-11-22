import Foundation

enum BrowserUpload {
    static let maxFiles = 20

    /// Validates `paths` for `browser_upload_file` before the extension runs CDP.
    static func validatedPaths(tabId: Int?, index: Int?, paths: [String]?) -> Result<[String], String> {
        guard tabId != nil else { return .failure("missing required argument 'tab_id'") }
        guard index != nil else {
            return .failure("missing required argument 'index' — use the file input's index from browser_snapshot")
        }
        guard let paths, !paths.isEmpty else {
            return .failure("missing required argument 'paths' — pass one or more absolute local file paths")
        }
        if paths.count > maxFiles {
            return .failure("paths lists \(paths.count) files — at most \(maxFiles) are allowed")
        }
        var out: [String] = []
        let fm = FileManager.default
        for raw in paths {
            let trimmed = raw
            if raw.contains("\0") { return .failure("path contains a null character") }
            if trimmed.isEmpty { return .failure("paths must not contain blank entries") }
            if !trimmed.hasPrefix("/") {
                return .failure("path must be absolute, not \(trimmed)")
            }
            let resolved = URL(fileURLWithPath: trimmed).standardizedFileURL.resolvingSymlinksInPath()
            var isDir: ObjCBool = false
            guard fm.fileExists(atPath: resolved.path, isDirectory: &isDir) else {
                return .failure("file not found or not accessible: \(trimmed)")
            }
            guard !isDir.boolValue,
                  let attributes = try? fm.attributesOfItem(atPath: resolved.path),
                  attributes[.type] as? FileAttributeType == .typeRegular else {
                return .failure("not a regular file: \(trimmed)")
            }
            guard fm.isReadableFile(atPath: resolved.path) else { return .failure("not readable: \(trimmed)") }
            let url = resolved
            out.append(url.path)
        }
        return .success(out)
    }
}
