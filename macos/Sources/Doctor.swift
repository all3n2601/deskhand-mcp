import AppKit
import ApplicationServices
import Darwin
import Foundation

func deskhandProcessRole(_ command: String) -> String {
    for role in ["broker-adapter", "broker-daemon", "broker-worker", "zen-native-host", "native-host", "doctor"] {
        if command.range(of: "\\s\(role)(?:\\s|$)", options: .regularExpression) != nil {
            return role
        }
    }
    return "direct-worker"
}

func isDeskhandServerExecutable(_ path: String) -> Bool {
    URL(fileURLWithPath: path).lastPathComponent == "deskhand"
}

enum DeskhandDoctor {
    static func report() -> [String: Any] {
        let identity = Identity.current
        let browser = browserReport()
        let processes = processRows()
        let providerConfigs = providerConfigRows()
        let permissions: [String: Any] = [
            "accessibility": AXIsProcessTrusted(),
            "screenRecording": CGPreflightScreenCaptureAccess(),
        ]
        var recommendations: [String] = []
        if permissions["accessibility"] as? Bool != true {
            recommendations.append("Grant Accessibility permission to the T3 host, then restart T3.")
        }
        if permissions["screenRecording"] as? Bool != true {
            recommendations.append("Grant Screen Recording permission to the T3 host, then restart T3.")
        }
        if browser["connected"] as? Bool != true {
            recommendations.append("Reload the browser extension and verify its native-host manifest.")
        }
        let directWorkers = processes.filter { $0["role"] as? String == "direct-worker" }
        let usesT3Wrapper = providerConfigs.contains { $0["t3OnlyWrapper"] as? Bool == true }
        if directWorkers.count > 1 {
            recommendations.append("Multiple direct Deskhand MCP workers are running; the broker mode can consolidate them.")
        } else if !directWorkers.isEmpty && usesT3Wrapper {
            recommendations.append("A legacy direct Deskhand MCP worker is still running; reconnect that T3 provider through the wrapper.")
        }
        return [
            "ok": recommendations.isEmpty,
            "serverVersion": serverVersion,
            "pid": Int(getpid()),
            "executable": URL(fileURLWithPath: CommandLine.arguments[0]).standardizedFileURL.path,
            "identity": identity.describe(),
            "permissions": permissions,
            "browser": browser,
            "nativeHosts": nativeHostRows(identity: identity),
            "processes": processes,
            "overlays": overlayRows(),
            "providerConfigs": providerConfigs,
            "recommendations": recommendations,
        ]
    }

    static func printReport() -> Never {
        let payload = report()
        if let data = try? JSONSerialization.data(
            withJSONObject: payload,
            options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]),
           let text = String(data: data, encoding: .utf8)
        {
            print(text)
        }
        _ = BrowserBridge.shared.call("close_client_tabs", timeout: 1)
        exit(0)
    }

    private static func browserReport() -> [String: Any] {
        var report = BrowserBridge.shared.diagnosticSnapshot()
        switch BrowserBridge.shared.reply("ping", ["leaseTtlMs": 60_000], timeout: 1) {
        case .success(let payload):
            report["connected"] = true
            report["extension"] = payload
            if let extensionVersion = payload["version"] as? String {
                report["versionMatches"] = extensionVersion == serverVersion
            }
        case .failure(let message):
            report["connected"] = false
            report["error"] = message
        case .link(let link):
            report["connected"] = false
            report["error"] = BrowserBridge.shared.explain("ping", [:], link)
        }
        switch BrowserBridge.shared.zenPing(timeout: 1) {
        case .success(var payload):
            payload["connected"] = true
            if let extensionVersion = payload["version"] as? String {
                payload["versionMatches"] = extensionVersion == serverVersion
            }
            report["zen"] = payload
        case .failure(let message): report["zen"] = ["connected": false, "error": message]
        case .link(let link):
            report["zen"] = [
                "connected": false,
                "error": "the bridge owner stopped while checking Zen: \(link)",
            ]
        }
        return report
    }

    private static func nativeHostRows(identity: Identity) -> [[String: Any]] {
        let home = FileManager.default.homeDirectoryForCurrentUser
        var paths: [URL] = []
        for browser in ["Google/Chrome", "Google/Chrome Beta", "Google/Chrome Canary", "Chromium"] {
            let directory = home.appendingPathComponent("Library/Application Support/\(browser)/NativeMessagingHosts")
            for host in identity.nativeHostNames {
                paths.append(directory.appendingPathComponent("\(host).json"))
            }
        }
        paths.append(home.appendingPathComponent(
            "Library/Application Support/Mozilla/NativeMessagingHosts/\(zenCaptureHostName).json"))
        return paths.map { url in
            var row: [String: Any] = [
                "path": url.path,
                "exists": FileManager.default.fileExists(atPath: url.path),
            ]
            if let data = FileManager.default.contents(atPath: url.path),
               let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
            {
                row["name"] = object["name"]
                row["command"] = object["path"]
            }
            return row
        }
    }

    private static func providerConfigRows() -> [[String: Any]] {
        let home = FileManager.default.homeDirectoryForCurrentUser
        let paths = [home.appendingPathComponent(".codex/config.toml"), home.appendingPathComponent(".claude.json")]
        return paths.map { url in
            let text = (try? String(contentsOf: url, encoding: .utf8)) ?? ""
            return [
                "path": url.path,
                "exists": !text.isEmpty,
                "mentionsDeskhand": text.contains("deskhand"),
                "t3OnlyWrapper": text.contains("t3-only-deskhand-mcp.sh"),
            ] as [String: Any]
        }
    }

    private static func processRows() -> [[String: Any]] {
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/bin/ps")
        task.arguments = ["-axo", "pid=,ppid=,command="]
        let output = Pipe()
        task.standardOutput = output
        task.standardError = FileHandle.nullDevice
        guard (try? task.run()) != nil else { return [] }
        let data = output.fileHandleForReading.readDataToEndOfFile()
        task.waitUntilExit()
        let text = String(data: data, encoding: .utf8) ?? ""
        return text.split(separator: "\n").compactMap { raw in
            let fields = raw.split(maxSplits: 2, whereSeparator: \.isWhitespace)
            guard fields.count == 3,
                  let pid = Int(fields[0]), let parent = Int(fields[1]),
                  fields[2].localizedCaseInsensitiveContains("deskhand"),
                  let executable = executablePath(pid: pid),
                  isDeskhandServerExecutable(executable)
            else { return nil }
            let command = String(fields[2])
            return [
                "pid": pid,
                "parentPid": parent,
                "executable": executable,
                "command": command,
                "role": deskhandProcessRole(command),
            ]
        }
    }

    private static func executablePath(pid: Int) -> String? {
        guard let processID = pid_t(exactly: pid) else { return nil }
        var buffer = [CChar](repeating: 0, count: 4096)
        guard proc_pidpath(processID, &buffer, UInt32(buffer.count)) > 0 else { return nil }
        return String(cString: buffer)
    }

    private static func overlayRows() -> [[String: Any]] {
        let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
        return windows.compactMap { window in
            let owner = window[kCGWindowOwnerName as String] as? String ?? ""
            let title = window[kCGWindowName as String] as? String ?? ""
            let searchable = "\(owner) \(title)".lowercased()
            guard searchable.contains("deskhand") || searchable.contains("agent cursor")
                    || searchable.contains("computer use") else { return nil }
            return [
                "owner": owner,
                "title": title,
                "ownerPid": window[kCGWindowOwnerPID as String] as? Int ?? -1,
                "windowId": window[kCGWindowNumber as String] as? Int ?? -1,
                "bounds": window[kCGWindowBounds as String] ?? [:],
            ]
        }
    }
}
