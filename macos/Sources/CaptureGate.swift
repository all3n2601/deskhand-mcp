import CoreGraphics
import Foundation
import ImageIO

// MARK: - Capture gate

/// Keeps a stuck ScreenCaptureKit request from stalling every later capture.
///
/// Tool calls run one at a time, and a window capture waits up to 15 s for
/// ScreenCaptureKit. When a request times out it cannot be cancelled (the
/// completion-handler API ignores Swift cancellation), so it stays pending
/// inside ScreenCaptureKit, and each new request would queue behind it and
/// hold the tool queue for another full timeout. The gate remembers abandoned
/// requests: while one is outstanding, `enter` returns nil and the caller
/// skips ScreenCaptureKit (window and OCR captures fall back to
/// `screencapture`; display and region captures fail fast). Captures that
/// have not timed out may overlap.
///
/// A request that never answers would keep the gate shut for the life of the
/// process, so once the gate has been closed for `probeAfter` seconds one
/// probe request at a time is let through. If ScreenCaptureKit answers it,
/// the gate opens; if it times out too, the gate stays closed and the clock
/// starts again.
final class CaptureGate: @unchecked Sendable {
    struct Ticket: Hashable {
        fileprivate let id: Int
    }

    /// Open, or closed since a time, with or without a probe out.
    enum State: Equatable {
        case open
        case waiting(since: Date, probing: Bool)
    }

    static let shared = CaptureGate()

    private let lock = NSLock()
    private let probeAfter: TimeInterval
    private let now: () -> Date
    private var nextID = 0
    private var active: Set<Int> = []
    private var abandoned: Set<Int> = []
    /// When the gate closed, or when the last probe timed out.
    private var closedSince: Date?
    private var probe: Int?

    init(probeAfter: TimeInterval = 60, now: @escaping () -> Date = Date.init) {
        self.probeAfter = probeAfter
        self.now = now
    }

    /// A ticket for a new ScreenCaptureKit request, or nil while an abandoned
    /// one has not answered yet (except for one probe after `probeAfter`).
    func enter() -> Ticket? {
        lock.withLock {
            if !abandoned.isEmpty {
                guard probe == nil, let since = closedSince,
                      now().timeIntervalSince(since) >= probeAfter
                else { return nil }
            }
            nextID += 1
            active.insert(nextID)
            if !abandoned.isEmpty { probe = nextID }
            return Ticket(id: nextID)
        }
    }

    /// The caller stopped waiting; the request still holds its slot until
    /// ScreenCaptureKit answers. A no-op when it already answered.
    func abandon(_ ticket: Ticket) {
        lock.withLock {
            guard active.contains(ticket.id) else { return }
            abandoned.insert(ticket.id)
            if ticket.id == probe {
                probe = nil
                closedSince = now()
            } else if closedSince == nil {
                closedSince = now()
            }
        }
    }

    /// ScreenCaptureKit answered (with an image or an error). A probe that
    /// answers shows ScreenCaptureKit works again: the requests still stuck
    /// are forgotten and the gate opens.
    func finish(_ ticket: Ticket) {
        lock.withLock {
            active.remove(ticket.id)
            abandoned.remove(ticket.id)
            if ticket.id == probe {
                probe = nil
                abandoned.removeAll()
            }
            if abandoned.isEmpty { closedSince = nil }
        }
    }

    var state: State {
        lock.withLock {
            guard !abandoned.isEmpty, let closedSince else { return .open }
            return .waiting(since: closedSince, probing: probe != nil)
        }
    }

    /// The busy error, with how long the gate has been waiting.
    func busyReason() -> String {
        guard case .waiting(let since, let probing) = state else { return captureBusyReason }
        let seconds = max(0, Int(now().timeIntervalSince(since)))
        return captureBusyReason + " (it has been waiting for \(seconds) s; "
            + (probing ? "a new request is checking whether it recovered)"
                : "a new request is let through to check after \(Int(probeAfter)) s)")
    }
}

let captureBusyReason =
    "the previous screen capture is still waiting on macOS ScreenCaptureKit; try again shortly"

/// The ScreenCaptureKit call a window capture was waiting on.
enum CaptureStage: Equatable {
    case windowList
    case imageCapture(windowID: UInt32)
}

func captureTimeoutReason(stage: CaptureStage, seconds: Int) -> String {
    switch stage {
    case .windowList:
        return "ScreenCaptureKit's window list did not answer within \(seconds) s"
    case .imageCapture(let windowID):
        return "ScreenCaptureKit's image capture of window \(windowID) did not answer within \(seconds) s"
    }
}

// MARK: - Window choice and size

/// A window as both ScreenCaptureKit and the CoreGraphics window list see it.
struct WindowCandidate: Equatable {
    let id: UInt32
    let pid: pid_t
    let frame: CGRect
    let title: String?
}

/// The largest window of `pid`; smaller ones are usually palettes or overlays
/// rather than the main UI.
func largestWindow(_ windows: [WindowCandidate], pid: pid_t) -> WindowCandidate? {
    windows.filter { $0.pid == pid }
        .sorted { $0.frame.width * $0.frame.height > $1.frame.width * $1.frame.height }
        .first
}

/// The image size of a window capture: the window's size in points, scaled
/// down (never up) to `maxWidth` when that is positive.
func captureTargetSize(frame: CGRect, maxWidth: Int) -> CGSize {
    let scale = maxWidth > 0 ? min(1.0, Double(maxWidth) / max(1.0, Double(frame.width))) : 1.0
    return CGSize(width: Int(frame.width * scale), height: Int(frame.height * scale))
}

/// Every window the CoreGraphics window list knows, on any Space.
func coreGraphicsWindows() -> [WindowCandidate] {
    guard let info = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] else { return [] }
    return info.compactMap { entry in
        guard let id = (entry[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
              let pid = (entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
              let bounds = entry[kCGWindowBounds as String] as? NSDictionary,
              let frame = CGRect(dictionaryRepresentation: bounds)
        else { return nil }
        return WindowCandidate(id: id, pid: pid, frame: frame, title: entry[kCGWindowName as String] as? String)
    }
}

// MARK: - screencapture fallback

/// `screencapture` arguments for one window: no sound (-x), no shadow (-o).
func screencaptureArguments(windowID: UInt32, path: String) -> [String] {
    ["-x", "-o", "-l\(windowID)", path]
}

/// Capture one window with `/usr/sbin/screencapture`, a separate process with
/// its own ScreenCaptureKit connection, so it still works while this process
/// has a request stuck. Killed after `timeout`. It can fail for a window on
/// another Space; the error says so.
func screencaptureWindow(_ windowID: UInt32, timeout: TimeInterval = 5) -> Result<CGImage, String> {
    let path = (NSTemporaryDirectory() as NSString)
        .appendingPathComponent("deskhand-capture-\(UUID().uuidString).png")
    defer { try? FileManager.default.removeItem(atPath: path) }
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    process.arguments = screencaptureArguments(windowID: windowID, path: path)
    // Never let it near the JSON-RPC stdin/stdout.
    process.standardInput = FileHandle.nullDevice
    process.standardOutput = FileHandle.nullDevice
    let errors = Pipe()
    process.standardError = errors
    let done = DispatchSemaphore(value: 0)
    process.terminationHandler = { _ in done.signal() }
    do {
        try process.run()
    } catch {
        return .failure("could not run screencapture: \(error.localizedDescription)")
    }
    if done.wait(timeout: .now() + timeout) == .timedOut {
        process.terminate()
        if done.wait(timeout: .now() + 0.5) == .timedOut {
            kill(process.processIdentifier, SIGKILL)
            _ = done.wait(timeout: .now() + 1)
        }
        return .failure("screencapture did not finish within \(Int(timeout)) s")
    }
    let message = String(decoding: errors.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
        .trimmingCharacters(in: .whitespacesAndNewlines)
    guard process.terminationStatus == 0 else {
        return .failure("screencapture exited with status \(process.terminationStatus)"
            + (message.isEmpty ? "" : ": \(message)"))
    }
    guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil),
          let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
    else {
        return .failure("screencapture produced no image of window \(windowID)"
            + (message.isEmpty ? " (it may be on another Space)" : ": \(message)"))
    }
    return .success(image)
}

/// `image` redrawn at `size` pixels.
func scaledImage(_ image: CGImage, to size: CGSize) -> CGImage? {
    let width = max(1, Int(size.width)), height = max(1, Int(size.height))
    if image.width == width && image.height == height { return image }
    guard let context = CGContext(
        data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
        space: CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
    else { return nil }
    context.interpolationQuality = .high
    context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    return context.makeImage()
}
