import AppKit
import CoreGraphics
import Foundation
import ImageIO
import Darwin

let zenCaptureAddonID = "deskhand-zen@all3n2601.github.io"
let zenCaptureHostName = "dev.deskhand.zen"
let zenCaptureSocketPath = bridgeSocketPath + ".zen"

/// Native-host mode dedicated to Zen. Keeping it off `bridge.sock` prevents a
/// Firefox connection from replacing the Chrome extension connection.
enum ZenCaptureNativeHost {
    static func run() -> Never {
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { exit(1) }
        enableNoSigPipe(fd)
        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        _ = withUnsafeMutablePointer(to: &addr.sun_path) { pathPtr in
            zenCaptureSocketPath.withCString { src in
                strncpy(UnsafeMutableRawPointer(pathPtr).assumingMemoryBound(to: CChar.self), src, 103)
            }
        }
        let size = socklen_t(MemoryLayout<sockaddr_un>.size)
        let connected = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, size) }
        }
        guard connected == 0 else { exit(1) }

        let input = FileHandle.standardInput
        let output = FileHandle.standardOutput
        spawnBlockingThread("zen-native-host.socket-reader") {
            var buffer = Data()
            var chunk = [UInt8](repeating: 0, count: 65536)
            while true {
                let n = Darwin.read(fd, &chunk, chunk.count)
                if n <= 0 { exit(0) }
                buffer.append(contentsOf: chunk[0..<n])
                while let newline = buffer.firstIndex(of: 0x0A) {
                    let line = buffer[buffer.startIndex..<newline]
                    buffer = buffer[buffer.index(after: newline)...]
                    if !line.isEmpty { NativeMessaging.write(output, Data(line)) }
                }
            }
        }
        while let message = NativeMessaging.read(input) {
            var line = message
            line.append(0x0A)
            if !writeAll(fd, line) { exit(0) }
        }
        exit(0)
    }
}

/// One MCP server owns the Zen extension connection. Unlike the full Chrome
/// bridge this carries only read-only capture requests, so there is no tab
/// ownership state to coordinate.
final class ZenCaptureBridge: @unchecked Sendable {
    static let shared = ZenCaptureBridge()

    private let lock = NSLock()
    private let writeLock = NSLock()
    private var listenFD: Int32 = -1
    private var clientFD: Int32 = -1
    private var generation = 0
    private var nextID = 0
    private var pending: [Int: (Result<[String: Any], String>) -> Void] = [:]
    /// When the listener started and when a link last dropped: around either,
    /// the add-on is expected back within a couple of seconds.
    private var startedAt = Date.distantPast
    private var droppedAt = Date.distantPast

    var isConnected: Bool { lock.withLock { clientFD >= 0 } }

    /// The add-on retries within about a second after this server starts or a
    /// link drops (a restart, a re-elected owner, an updated add-on). A call in
    /// that gap waits briefly for it instead of failing at once; when Zen is
    /// simply not running there is nothing to wait for.
    /// The add-on retries at least every 4 s (RETRY_MAX_MS in
    /// firefox-extension/background.js), so this covers one full retry.
    static let reconnectWindow: TimeInterval = 30
    static let reconnectGrace: TimeInterval = 5
    static let geckoBundleIDs: Set<String> = ["app.zen-browser.zen", "org.mozilla.firefox", "org.mozilla.firefoxdeveloperedition", "org.mozilla.nightly"]

    private func awaitLink() -> Bool {
        let (connected, recent) = lock.withLock { () -> (Bool, Bool) in
            let since = min(Date().timeIntervalSince(startedAt), Date().timeIntervalSince(droppedAt))
            return (clientFD >= 0, since < Self.reconnectWindow)
        }
        if connected { return true }
        guard recent else { return false }
        // With Zen not running there is nothing to wait for.
        let running = NSWorkspace.shared.runningApplications.contains {
            Self.geckoBundleIDs.contains($0.bundleIdentifier ?? "")
        }
        guard running else { return false }
        let deadline = Date().addingTimeInterval(Self.reconnectGrace)
        while Date() < deadline {
            usleep(50_000)
            if isConnected { return true }
        }
        return false
    }

    func start() {
        unlink(zenCaptureSocketPath)
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { return }
        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        _ = withUnsafeMutablePointer(to: &addr.sun_path) { pathPtr in
            zenCaptureSocketPath.withCString { src in
                strncpy(UnsafeMutableRawPointer(pathPtr).assumingMemoryBound(to: CChar.self), src, 103)
            }
        }
        let size = socklen_t(MemoryLayout<sockaddr_un>.size)
        let bound = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, size) }
        }
        guard bound == 0, listen(fd, 8) == 0 else { close(fd); return }
        listenFD = fd
        lock.withLock { startedAt = Date() }
        spawnBlockingThread("zen-bridge.accept") { [weak self] in
            while true {
                let client = accept(fd, nil, nil)
                if client < 0 {
                    if errno == EINTR || errno == ECONNABORTED { continue }
                    return
                }
                enableNoSigPipe(client)
                // Keep accepting while the current native host is connected.
                // A replacement must be able to arrive, supersede the stale
                // link and wake its reader instead of waiting in the backlog.
                spawnBlockingThread("zen-bridge.connection") { [weak self] in
                    self?.serve(client)
                }
            }
        }
    }

    private func serve(_ fd: Int32) {
        lock.withLock {
            // The old reader owns its close(). Wake it without closing here;
            // otherwise the descriptor can be reused for `fd` and the old
            // thread's eventual close would tear down this new connection.
            if clientFD >= 0 { _ = Darwin.shutdown(clientFD, SHUT_RDWR) }
            clientFD = fd
            generation += 1
        }
        var buffer = Data()
        var chunk = [UInt8](repeating: 0, count: 65536)
        while true {
            let n = Darwin.read(fd, &chunk, chunk.count)
            if n <= 0 { break }
            buffer.append(contentsOf: chunk[0..<n])
            while let newline = buffer.firstIndex(of: 0x0A) {
                let line = Data(buffer[buffer.startIndex..<newline])
                buffer = buffer[buffer.index(after: newline)...]
                handle(line)
            }
        }
        let stranded: [Int: (Result<[String: Any], String>) -> Void] = lock.withLock {
            guard clientFD == fd else { return [:] }
            clientFD = -1
            droppedAt = Date()
            let callbacks = pending
            pending.removeAll()
            return callbacks
        }
        for callback in stranded.values { callback(.failure("the Zen extension disconnected")) }
        close(fd)
    }

    private func handle(_ data: Data) {
        guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let id = object["id"] as? Int,
              let callback = lock.withLock({ pending.removeValue(forKey: id) })
        else { return }
        if object["ok"] as? Bool == true {
            callback(.success(object["result"] as? [String: Any] ?? [:]))
        } else {
            callback(.failure((object["error"] as? String) ?? "the Zen extension reported an error"))
        }
    }

    func call(_ command: String, _ params: [String: Any] = [:], timeout: TimeInterval = 20) -> Result<[String: Any], String> {
        _ = awaitLink()
        let semaphore = DispatchSemaphore(value: 0)
        var outcome: Result<[String: Any], String> = .failure("the Zen extension timed out")
        let state: (fd: Int32, generation: Int, id: Int, data: Data)? = lock.withLock {
            guard clientFD >= 0 else { return nil }
            nextID += 1
            let id = nextID
            var message: [String: Any] = ["id": id, "command": command]
            if !params.isEmpty { message["params"] = params }
            guard var data = try? JSONSerialization.data(withJSONObject: message) else {
                return nil
            }
            data.append(0x0A)
            pending[id] = { result in outcome = result; semaphore.signal() }
            return (clientFD, generation, id, data)
        }
        guard let state else { return .failure("the Zen capture extension is not connected") }
        writeLock.lock()
        let current = lock.withLock { clientFD == state.fd && generation == state.generation }
        let wrote = current && writeAll(state.fd, state.data, deadline: .now() + timeout)
        writeLock.unlock()
        if !wrote {
            _ = lock.withLock { pending.removeValue(forKey: state.id) }
            if current { _ = Darwin.shutdown(state.fd, SHUT_RDWR) }
            return .failure("the Zen capture extension disconnected")
        }
        if semaphore.wait(timeout: .now() + timeout) == .timedOut {
            _ = lock.withLock { pending.removeValue(forKey: state.id) }
            return .failure("the Zen capture extension did not respond in \(Int(timeout))s")
        }
        return outcome
    }
}

func zenPageCaptureResult(_ payload: [String: Any], maxWidth: Int, encoding: ImageEncoding) -> [String: Any]? {
    guard let encoded = payload["data"] as? String,
          let raw = Data(base64Encoded: encoded),
          let source = CGImageSourceCreateWithData(raw as CFData, nil),
          let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
    else { return nil }
    let width = maxWidth > 0 ? min(maxWidth, image.width) : image.width
    let output: CGImage
    if width == image.width {
        output = image
    } else {
        let height = max(1, Int((Double(image.height) * Double(width) / Double(image.width)).rounded()))
        guard let context = CGContext(
            data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
            space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
        else { return nil }
        context.interpolationQuality = .high
        context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        guard let scaled = context.makeImage() else { return nil }
        output = scaled
    }
    guard let data = encoding.encode(output) else { return nil }
    let title = (payload["title"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "active page"
    let url = payload["url"] as? String ?? ""
    let text = "Zen page \"\(title)\" (web viewport only, not browser chrome or screen coordinates)\(url.isEmpty ? "" : ": \(url)")"
    return [
        "content": [
            ["type": "image", "data": data.base64EncodedString(), "mimeType": encoding.mimeType],
            ["type": "text", "text": text],
        ],
        "isError": false,
        "structuredContent": ["ok": true, "text": text],
    ]
}
