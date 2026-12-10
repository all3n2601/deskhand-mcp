import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import Foundation
import ScreenCaptureKit

// MARK: - Screen capture

/// How a capture is encoded. PNG by default: agents read UI text, and PNG keeps
/// it sharp. JPEG is for live remote viewing, where every frame is replaced a
/// moment later and bytes matter more than exact pixels. Mirrors the
/// Windows/Linux server's `format` and `quality`.
enum ImageEncoding: Equatable {
    case png
    /// JPEG at this quality (1-100).
    case jpeg(Int)

    /// JPEG quality when the caller does not ask for one, as on Windows/Linux.
    static let defaultJPEGQuality = 55

    static func parse(_ args: [String: Any]) throws -> ImageEncoding {
        let format = ((args["format"] as? String) ?? "png").lowercased()
        switch format {
        case "png":
            return .png
        case "jpeg", "jpg":
            let quality = (args["quality"] as? Int).map { min(max($0, 1), 100) } ?? defaultJPEGQuality
            return .jpeg(quality)
        default:
            throw "error: unsupported screenshot format '\(format)' — use png or jpeg"
        }
    }

    var mimeType: String {
        switch self {
        case .png: return "image/png"
        case .jpeg: return "image/jpeg"
        }
    }

    func encode(_ image: CGImage) -> Data? {
        let data = NSMutableData()
        let type = (self == .png ? "public.png" : "public.jpeg") as CFString
        guard let destination = CGImageDestinationCreateWithData(data, type, 1, nil) else { return nil }
        var options: [CFString: Any] = [:]
        if case .jpeg(let quality) = self {
            options[kCGImageDestinationLossyCompressionQuality] = Double(quality) / 100
        }
        CGImageDestinationAddImage(destination, image, options as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { return nil }
        return data as Data
    }
}

/// One capture plus the geometry a model needs to turn image pixels back into
/// the screen coordinates that click/hover/zoom accept.
struct CaptureShot {
    let data: Data
    let mimeType: String
    /// Captured area in global screen points (the coordinate space of click x/y).
    let frame: CGRect
    let pixelWidth: Int
    let pixelHeight: Int
    let title: String?
}

/// Synchronizes capture results so a timed-out waiter never races a late write.
private final class CaptureBox: @unchecked Sendable {
    private let lock = NSLock()
    private var value: CaptureShot?
    private var failure: String?
    private var failureFromSystem = false
    private var stage = CaptureStage.windowList
    private var window: WindowCandidate?
    /// Where the request is, so a timeout can say which call hung.
    func reached(_ stage: CaptureStage, window: WindowCandidate? = nil) {
        lock.withLock {
            self.stage = stage
            if let window { self.window = window }
        }
    }
    func progress() -> (stage: CaptureStage, window: WindowCandidate?) {
        lock.withLock { (stage, window) }
    }
    func set(_ shot: CaptureShot?) {
        lock.lock()
        value = shot
        lock.unlock()
    }
    func get() -> CaptureShot? {
        lock.lock()
        defer { lock.unlock() }
        return value
    }
    /// Keeps why the capture failed, for the caller's error message.
    /// `system` marks a ScreenCaptureKit refusal rather than a bad request.
    func fail(_ reason: String, system: Bool = false) {
        lock.lock()
        failure = reason
        failureFromSystem = system
        lock.unlock()
    }
    func failureReason() -> (reason: String, system: Bool)? {
        lock.lock()
        defer { lock.unlock() }
        return failure.map { ($0, failureFromSystem) }
    }
}

/// Why the most recent screenshot, display or region capture came back empty,
/// or nil when it succeeded. The capture functions return nil on any failure,
/// so the tool error reads this to say what actually went wrong instead of
/// guessing at Screen Recording permission.
private let lastCaptureFailureLock = NSLock()
private var lastCaptureFailureReason: (reason: String, system: Bool)?

func lastCaptureFailure() -> (reason: String, system: Bool)? {
    lastCaptureFailureLock.lock()
    defer { lastCaptureFailureLock.unlock() }
    return lastCaptureFailureReason
}

private func recordCaptureFailure(_ reason: (reason: String, system: Bool)?) {
    lastCaptureFailureLock.lock()
    lastCaptureFailureReason = reason
    lastCaptureFailureLock.unlock()
}

private func finishCapture(_ box: CaptureBox, timedOut: Bool, after seconds: Int) -> CaptureShot? {
    let shot = timedOut ? nil : box.get()
    let reason: (reason: String, system: Bool)?
    if shot != nil {
        reason = nil
    } else if timedOut {
        reason = ("ScreenCaptureKit did not answer within \(seconds) s", true)
    } else {
        reason = box.failureReason() ?? ("ScreenCaptureKit returned no image", true)
    }
    recordCaptureFailure(reason)
    return shot
}

/// A ScreenCaptureKit error as one line: its description plus domain and code,
/// which tell a refusal (permission, TCC) apart from a failed stream.
private func describeCaptureError(_ error: Error) -> String {
    let ns = error as NSError
    return "\(ns.localizedDescription) (\(ns.domain) \(ns.code))"
}

/// The tool error for a failed capture: the recorded reason, then a hint only
/// when ScreenCaptureKit itself refused. The Screen Recording hint is given
/// only when macOS reports the permission missing; with it granted, a refusal
/// is usually a stale grant that reopening the host app clears.
func captureErrorText(_ what: String) -> String {
    let failure = lastCaptureFailure()
    var text = "error: could not capture \(what)"
    if let failure {
        text += ": \(failure.reason)"
    }
    guard failure?.system ?? true else { return text + "." }
    if !CGPreflightScreenCaptureAccess() {
        text += ". Screen Recording is not granted to the app that runs this server"
            + " (System Settings > Privacy & Security > Screen & System Audio Recording)."
    } else {
        text += ". Screen Recording is granted; if this persists, quit and reopen the app"
            + " that runs this server."
    }
    return text
}

/// The attached displays, kept between captures. Asking ScreenCaptureKit for
/// shareable content walks every window on screen, which costs more than the
/// display capture itself when a viewer asks for frames back to back. Displays
/// only change when one is attached, removed or rearranged, which AppKit
/// announces, so the list is dropped then (and after a short lifetime, in case
/// a notification is missed). Window captures still query fresh: windows open,
/// close and move all the time, and a stale frame would put clicks in the
/// wrong place.
final class DisplayCache: @unchecked Sendable {
    static let shared = DisplayCache()
    private static let lifetime: TimeInterval = 30
    private let lock = NSLock()
    private var displays: [SCDisplay]?
    private var fetchedAt = Date.distantPast

    private init() {
        NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: nil
        ) { [weak self] _ in self?.invalidate() }
    }

    func invalidate() {
        lock.withLock { displays = nil }
    }

    func current(fresh: Bool = false) async throws -> [SCDisplay] {
        // The invisible display minimized windows are parked on is nobody's screen.
        let parking = WindowParking.shared.displayID
        if !fresh, let cached = lock.withLock({
            -fetchedAt.timeIntervalSinceNow < Self.lifetime ? displays : nil
        }) {
            return cached.filter { $0.displayID != parking }
        }
        let content = try await SCShareableContent.excludingDesktopWindows(
            false, onScreenWindowsOnly: true)
        lock.withLock {
            displays = content.displays
            fetchedAt = Date()
        }
        return content.displays.filter { $0.displayID != parking }
    }
}

/// The text block that rides with every screenshot/zoom image. Models read the
/// image in pixels but every pointer tool takes screen points; without this
/// line a coordinate click from a downscaled or Retina capture lands off-target.
func captureMappingText(_ shot: CaptureShot, label: String) -> String {
    let sx = Double(shot.pixelWidth) / max(1.0, shot.frame.width)
    let sy = Double(shot.pixelHeight) / max(1.0, shot.frame.height)
    let ox = Int(shot.frame.origin.x.rounded())
    let oy = Int(shot.frame.origin.y.rounded())
    let title = shot.title.map { " \"\($0)\"" } ?? ""
    return "\(label)\(title): screen origin (\(ox), \(oy)), size \(Int(shot.frame.width.rounded()))×\(Int(shot.frame.height.rounded())) pt; "
        + "image \(shot.pixelWidth)×\(shot.pixelHeight) px (\(String(format: "%.3f", sx)) px per pt). "
        + "To act on something seen at image pixel (px, py): x = \(ox) + px / \(String(format: "%.3f", sx)), "
        + "y = \(oy) + py / \(String(format: "%.3f", sy)). Prefer element ids from get_app_state when the "
        + "target is listed there; use zoom on a region to read small text."
}

func imageResult(_ shot: CaptureShot, label: String, failure: DeskhandFailure? = nil) -> [String: Any] {
    let text = captureMappingText(shot, label: label)
    var structured: [String: Any]
    if let failure {
        structured = structuredResult(failure)
        structured["text"] = text
    } else {
        structured = ["ok": true, "text": text]
    }
    return [
        "content": [
            ["type": "image", "data": shot.data.base64EncodedString(), "mimeType": shot.mimeType],
            ["type": "text", "text": text],
        ],
        "isError": failure != nil,
        "structuredContent": structured,
    ]
}

/// Backing scale of the screen that owns an SCDisplay (2 on Retina). Needed so
/// a zoom can ask ScreenCaptureKit for every physical pixel of a region.
func backingScale(for display: SCDisplay) -> CGFloat {
    let key = NSDeviceDescriptionKey("NSScreenNumber")
    return NSScreen.screens.first {
        ($0.deviceDescription[key] as? NSNumber)?.uint32Value == display.displayID
    }?.backingScaleFactor ?? 2
}

/// Capture a window. Runs the async ScreenCaptureKit call on a background
/// executor and blocks the JSON-RPC loop until it lands, with a timeout so a
/// wedged capture can never hang the server. While an earlier request is stuck
/// in ScreenCaptureKit, or when this one times out, the window is captured with
/// `screencapture` instead (see CaptureGate). With `fallback` false (settle
/// thumbnails, which are only a hint) it returns nil in those cases instead.
func captureWindow(
    pid: pid_t, maxWidth: Int, encoding: ImageEncoding, fallback: Bool = true, gate: CaptureGate = .shared
) -> CaptureShot? {
    let timeout = 15
    guard let ticket = gate.enter() else {
        guard fallback else {
            recordCaptureFailure((gate.busyReason(), false))
            return nil
        }
        return fallbackWindowCapture(
            pid: pid, window: nil, maxWidth: maxWidth, encoding: encoding, why: gate.busyReason())
    }
    let semaphore = DispatchSemaphore(value: 0)
    let box = CaptureBox()

    Task.detached {
        // ScreenCaptureKit answered, however late: free the gate.
        defer {
            gate.finish(ticket)
            semaphore.signal()
        }
        do {
            // Background-only work may live on another Space. ScreenCaptureKit
            // can still capture that window without raising it, so include
            // off-Space windows and select strictly by pid/window id below.
            let content = try await SCShareableContent.excludingDesktopWindows(
                false, onScreenWindowsOnly: false)
            let candidates = content.windows.compactMap { w in
                w.owningApplication.map {
                    WindowCandidate(id: w.windowID, pid: $0.processID, frame: w.frame, title: w.title)
                }
            }
            guard let chosen = largestWindow(candidates, pid: pid),
                  let window = content.windows.first(where: { $0.windowID == chosen.id })
            else {
                box.fail("the app has no capturable window")
                return
            }
            box.reached(.imageCapture(windowID: window.windowID), window: chosen)

            let config = SCStreamConfiguration()
            let size = captureTargetSize(frame: window.frame, maxWidth: maxWidth)
            config.width = Int(size.width)
            config.height = Int(size.height)
            config.showsCursor = false

            let image = try await SCScreenshotManager.captureImage(
                contentFilter: SCContentFilter(desktopIndependentWindow: window),
                configuration: config)
            guard let data = encoding.encode(image) else {
                box.fail("could not encode the image as \(encoding.mimeType)")
                return
            }
            box.set(CaptureShot(
                data: data, mimeType: encoding.mimeType, frame: window.frame,
                pixelWidth: image.width, pixelHeight: image.height, title: window.title))
        } catch {
            box.set(nil)
            box.fail(describeCaptureError(error), system: true)
        }
    }

    if semaphore.wait(timeout: .now() + .seconds(timeout)) == .timedOut {
        // The request stays pending inside ScreenCaptureKit; keep later
        // captures off it until it answers, and try another way now.
        gate.abandon(ticket)
        let progress = box.progress()
        guard fallback else {
            recordCaptureFailure((captureTimeoutReason(stage: progress.stage, seconds: timeout), true))
            return nil
        }
        return fallbackWindowCapture(
            pid: pid, window: progress.window, maxWidth: maxWidth, encoding: encoding,
            why: captureTimeoutReason(stage: progress.stage, seconds: timeout))
    }
    return finishCapture(box, timedOut: false, after: timeout)
}

/// Capture the window ScreenCaptureKit would have (its pid's largest) with
/// `screencapture`, at the size the ScreenCaptureKit path would have produced.
/// `why` says why ScreenCaptureKit was skipped, for the error if this fails too.
private func fallbackWindowCapture(
    pid: pid_t, window: WindowCandidate?, maxWidth: Int, encoding: ImageEncoding, why: String
) -> CaptureShot? {
    let fail = { (reason: String) -> CaptureShot? in
        recordCaptureFailure(("\(why); the screencapture fallback failed too: \(reason)", true))
        return nil
    }
    guard let chosen = window ?? largestWindow(coreGraphicsWindows(), pid: pid) else {
        return fail("the app has no capturable window")
    }
    let image: CGImage
    switch screencaptureWindow(chosen.id) {
    case .failure(let reason): return fail(reason)
    case .success(let captured): image = captured
    }
    let frame = windowFrame(chosen.id) ?? chosen.frame
    guard let scaled = scaledImage(image, to: captureTargetSize(frame: frame, maxWidth: maxWidth)),
          let data = encoding.encode(scaled)
    else { return fail("could not encode the image as \(encoding.mimeType)") }
    recordCaptureFailure(nil)
    return CaptureShot(
        data: data, mimeType: encoding.mimeType, frame: frame,
        pixelWidth: scaled.width, pixelHeight: scaled.height, title: chosen.title)
}

/// Capture a whole display. Window capture covers one app; this is for seeing
/// the desktop as a whole, including every monitor the user has attached.
/// While an earlier ScreenCaptureKit request is stuck it fails at once with
/// the busy error: there is no other way to capture a display.
func captureDisplay(index: Int, maxWidth: Int, encoding: ImageEncoding, gate: CaptureGate = .shared) -> CaptureShot? {
    guard let ticket = gate.enter() else {
        recordCaptureFailure((gate.busyReason(), false))
        return nil
    }
    let semaphore = DispatchSemaphore(value: 0)
    let box = CaptureBox()
    let task = Task.detached {
        defer {
            gate.finish(ticket)
            semaphore.signal()
        }
        // The cached display list first; if that display is gone or the
        // capture fails, once more with a fresh list.
        for fresh in [false, true] {
            do {
                let displays = try await DisplayCache.shared.current(fresh: fresh)
                guard index >= 0, index < displays.count else {
                    box.fail("no display \(index); \(displays.count) attached")
                    continue
                }
                let display = displays[index]
                let config = SCStreamConfiguration()
                let scale: Double
                if maxWidth > 0 {
                    scale = min(1.0, Double(maxWidth) / max(1.0, Double(display.width)))
                } else {
                    scale = 1.0
                }
                config.width = Int(Double(display.width) * scale)
                config.height = Int(Double(display.height) * scale)
                config.showsCursor = false
                let image = try await SCScreenshotManager.captureImage(
                    contentFilter: SCContentFilter(display: display, excludingWindows: []),
                    configuration: config)
                guard let data = encoding.encode(image) else {
                    box.fail("could not encode the image as \(encoding.mimeType)")
                    return
                }
                box.set(CaptureShot(
                    data: data, mimeType: encoding.mimeType, frame: display.frame,
                    pixelWidth: image.width, pixelHeight: image.height, title: nil))
                return
            } catch {
                box.fail(describeCaptureError(error), system: true)
                continue
            }
        }
    }
    if semaphore.wait(timeout: .now() + 20) == .timedOut {
        task.cancel()
        gate.abandon(ticket)
        // Do not read `box` after cancel — the task may still be writing.
        return finishCapture(box, timedOut: true, after: 20)
    }
    return finishCapture(box, timedOut: false, after: 20)
}

/// Capture one region of the screen at full physical resolution. `rect` is in
/// global screen points, the same space click/hover take, so a model can zoom
/// straight from the coordinates it already knows. Fails fast with the busy
/// error while an earlier ScreenCaptureKit request is stuck, like a display.
func captureRegion(rect: CGRect, maxWidth: Int, encoding: ImageEncoding, gate: CaptureGate = .shared) -> CaptureShot? {
    guard let ticket = gate.enter() else {
        recordCaptureFailure((gate.busyReason(), false))
        return nil
    }
    let semaphore = DispatchSemaphore(value: 0)
    let box = CaptureBox()
    let task = Task.detached {
        defer {
            gate.finish(ticket)
            semaphore.signal()
        }
        for fresh in [false, true] {
            do {
                let displays = try await DisplayCache.shared.current(fresh: fresh)
                let center = CGPoint(x: rect.midX, y: rect.midY)
                guard let display = displays.first(where: { $0.frame.contains(center) })
                    ?? displays.first
                else {
                    box.fail("no display is attached")
                    continue
                }
                let clipped = rect.intersection(display.frame)
                guard clipped.width >= 4, clipped.height >= 4 else {
                    box.fail("the region is not on an attached display")
                    continue
                }
                let scale = backingScale(for: display)
                var width = clipped.width * scale
                var height = clipped.height * scale
                if maxWidth > 0, width > CGFloat(maxWidth) {
                    let ratio = CGFloat(maxWidth) / width
                    width *= ratio
                    height *= ratio
                }
                let config = SCStreamConfiguration()
                config.sourceRect = CGRect(
                    x: clipped.origin.x - display.frame.origin.x,
                    y: clipped.origin.y - display.frame.origin.y,
                    width: clipped.width, height: clipped.height)
                config.width = max(1, Int(width.rounded()))
                config.height = max(1, Int(height.rounded()))
                config.showsCursor = false
                if #available(macOS 14.0, *) { config.captureResolution = .best }
                let image = try await SCScreenshotManager.captureImage(
                    contentFilter: SCContentFilter(display: display, excludingWindows: []),
                    configuration: config)
                guard let data = encoding.encode(image) else {
                    box.fail("could not encode the image as \(encoding.mimeType)")
                    return
                }
                box.set(CaptureShot(
                    data: data, mimeType: encoding.mimeType, frame: clipped,
                    pixelWidth: image.width, pixelHeight: image.height, title: nil))
                return
            } catch {
                box.fail(describeCaptureError(error), system: true)
                continue
            }
        }
    }
    if semaphore.wait(timeout: .now() + 15) == .timedOut {
        task.cancel()
        gate.abandon(ticket)
        return finishCapture(box, timedOut: true, after: 15)
    }
    return finishCapture(box, timedOut: false, after: 15)
}

func toolListDisplays(_ args: [String: Any]) -> String {
    let semaphore = DispatchSemaphore(value: 0)
    let lock = NSLock()
    var lines: [String]?
    let task = Task.detached {
        defer { semaphore.signal() }
        var collected: [String] = []
        // Fresh, and it refreshes the cache the captures read: a viewer lists
        // displays once, then asks for frames by index.
        if let displays = try? await DisplayCache.shared.current(fresh: true) {
            for (i, display) in displays.enumerated() {
                let frame = display.frame
                collected.append("[\(i)] \(display.width)x\(display.height) "
                    + "at (\(Int(frame.origin.x)), \(Int(frame.origin.y)))")
            }
        }
        lock.withLock { lines = collected }
    }
    if semaphore.wait(timeout: .now() + 20) == .timedOut {
        task.cancel()
        // On timeout the task may still write `lines` — do not read it.
        return "error: could not enumerate displays"
    }
    lock.lock()
    let snapshot = lines
    lock.unlock()
    guard let snapshot, !snapshot.isEmpty else {
        return "error: could not enumerate displays"
    }
    return "\(snapshot.count) display\(snapshot.count == 1 ? "" : "s"):\n" + snapshot.joined(separator: "\n")
}
