import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import Foundation
import ScreenCaptureKit

// MARK: - SkyLight background input

/// Private SPIs behind background mouse delivery. All optional: when a symbol
/// stops resolving on a future macOS the caller degrades to the global HID tap
/// rather than failing.
enum SkyLight {
    typealias PostToPidFn = @convention(c) (pid_t, UnsafeMutableRawPointer) -> Void
    typealias SetIntFieldFn = @convention(c) (UnsafeMutableRawPointer, UInt32, Int64) -> Void
    typealias SetWindowLocFn = @convention(c) (UnsafeMutableRawPointer, CGPoint) -> Void
    typealias PostEventRecordFn = @convention(c) (UnsafeMutableRawPointer, UnsafeMutablePointer<UInt8>) -> Int32
    typealias GetFrontProcessFn = @convention(c) (UnsafeMutableRawPointer) -> Int32
    typealias GetProcessForPIDFn = @convention(c) (pid_t, UnsafeMutablePointer<ProcessSerialNumber>) -> OSStatus
    typealias GetProcessPIDFn = @convention(c) (UnsafeRawPointer, UnsafeMutablePointer<pid_t>) -> OSStatus
    typealias AXGetWindowFn = @convention(c) (AXUIElement, UnsafeMutablePointer<UInt32>) -> AXError

    static let skyHandle = dlopen(
        "/System/Library/PrivateFrameworks/SkyLight.framework/Versions/A/SkyLight", RTLD_LAZY)
    static let appServices = dlopen(
        "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices", RTLD_LAZY)

    static let postToPid: PostToPidFn? = load("SLEventPostToPid", skyHandle)
    static let setIntField: SetIntFieldFn? = load("SLEventSetIntegerValueField", skyHandle)
    static let setWindowLocation: SetWindowLocFn? = load("CGEventSetWindowLocation", skyHandle)
        ?? load("CGEventSetWindowLocation", dlopen("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics", RTLD_LAZY))
    static let postEventRecord: PostEventRecordFn? = load("SLPSPostEventRecordTo", skyHandle)
    static let getFrontProcess: GetFrontProcessFn? = load("_SLPSGetFrontProcess", skyHandle)
    static let getProcessForPID: GetProcessForPIDFn? = load("GetProcessForPID", appServices)
    static let getProcessPID: GetProcessPIDFn? = load("GetProcessPID", appServices)
    static let axGetWindow: AXGetWindowFn? = load("_AXUIElementGetWindow", appServices)

    static func load<T>(_ name: String, _ handle: UnsafeMutableRawPointer?) -> T? {
        guard let handle, let sym = dlsym(handle, name) else { return nil }
        return unsafeBitCast(sym, to: T.self)
    }

    static var available: Bool {
        // setWindowLocation is required: without window-local coordinates,
        // background mouse events are delivered but never hit-test, so callers
        // would report success while clicks/scrolls do nothing.
        postToPid != nil && setIntField != nil && setWindowLocation != nil
            && postEventRecord != nil && getFrontProcess != nil
            && getProcessForPID != nil && axGetWindow != nil
    }

    static func windowID(_ window: AXUIElement) -> UInt32? {
        guard let fn = axGetWindow else { return nil }
        var wid: UInt32 = 0
        return fn(window, &wid) == .success ? wid : nil
    }

    /// Make the target window able to accept routed input without raising it or
    /// switching Spaces. Deliberately skips SLPSSetFrontProcessWithOptions —
    /// omitting it keeps Chromium's user-activation gate open.
    @discardableResult
    static func activateWithoutRaise(pid: pid_t, wid: UInt32) -> Bool {
        guard let post = postEventRecord, let front = getFrontProcess, let forPID = getProcessForPID
        else { return false }

        // PSNs are 8 raw bytes here, not the Swift struct's layout guarantees.
        var previous = [UInt8](repeating: 0, count: 8)
        var target = [UInt8](repeating: 0, count: 8)
        let gotPrevious = previous.withUnsafeMutableBufferPointer {
            front(UnsafeMutableRawPointer($0.baseAddress!)) == 0
        }
        guard gotPrevious else { return false }

        var psn = ProcessSerialNumber()
        guard forPID(pid, &psn) == 0 else { return false }
        withUnsafeBytes(of: &psn) { raw in for i in 0..<8 { target[i] = raw[i] } }

        // defocus the outgoing front process, then focus the target
        let defocused = postFocusRecord(post, psn: &previous, wid: wid, focus: false)
        let focused = postFocusRecord(post, psn: &target, wid: wid, focus: true)
        return defocused && focused
    }

    /// One focus-change event record: 0x01 focuses `wid` in the process, 0x02 defocuses it.
    static func postFocusRecord(_ post: PostEventRecordFn, psn: inout [UInt8], wid: UInt32, focus: Bool) -> Bool {
        var record = [UInt8](repeating: 0, count: 0xF8)
        record[0x04] = 0xF8
        record[0x08] = 0x0D
        record[0x3C] = UInt8(wid & 0xFF)
        record[0x3D] = UInt8((wid >> 8) & 0xFF)
        record[0x3E] = UInt8((wid >> 16) & 0xFF)
        record[0x3F] = UInt8((wid >> 24) & 0xFF)
        record[0x8A] = focus ? 0x01 : 0x02
        return psn.withUnsafeMutableBufferPointer { p in
            record.withUnsafeMutableBufferPointer { r in
                post(UnsafeMutableRawPointer(p.baseAddress!), r.baseAddress!) == 0
            }
        }
    }

    /// The window that has the user's keyboard: the front process and its
    /// focused window.
    static func userFocus() -> (psn: [UInt8], pid: pid_t, wid: UInt32)? {
        guard let front = getFrontProcess, let pidOfPSN = getProcessPID else { return nil }
        var psn = [UInt8](repeating: 0, count: 8)
        let got = psn.withUnsafeMutableBufferPointer { front(UnsafeMutableRawPointer($0.baseAddress!)) == 0 }
        guard got else { return nil }
        var pid: pid_t = 0
        let resolved = psn.withUnsafeBufferPointer { pidOfPSN(UnsafeRawPointer($0.baseAddress!), &pid) == noErr }
        guard resolved, pid > 0,
              let window = axElement(AXUIElementCreateApplication(pid), kAXFocusedWindowAttribute as String),
              let wid = windowID(window)
        else { return nil }
        return (psn, pid, wid)
    }

    /// `activateWithoutRaise` for the length of one action. Routed input needs
    /// the target focused, but that focus takes the user's keyboard with it, so
    /// this waits for a pause in their typing first and the returned loan hands
    /// their window its focus back. Nil when the target cannot be activated.
    static func borrowFocus(pid: pid_t, wid: UInt32) -> FocusLoan? {
        waitForUserPause()
        let user = userFocus()
        guard activateWithoutRaise(pid: pid, wid: wid) else { return nil }
        return FocusLoan(pid: pid, wid: wid, user: user)
    }
}

/// Focus lent to the agent's window by `SkyLight.borrowFocus`.
struct FocusLoan {
    let pid: pid_t
    let wid: UInt32
    let user: (psn: [UInt8], pid: pid_t, wid: UInt32)?

    /// Give the user's window its keyboard focus back, once the target has
    /// taken the routed events. Kept with the agent when there was nothing to
    /// return to, when the user was in that very window, or when the action
    /// opened a menu: an app closes its menus as soon as it loses focus.
    func giveBack(afterKeys keys: Int = 0) {
        guard let user, user.wid != wid, let post = SkyLight.postEventRecord,
              let forPID = SkyLight.getProcessForPID
        else { return }
        // Posted keys are handled after they are posted; let the app finish
        // them while it still has focus.
        usleep(useconds_t(min(60 + keys * 2, 1500)) * 1000)
        // A click's menu opens a moment after the click, so look a few times.
        for attempt in 0..<(keys == 0 ? 8 : 1) {
            if attempt > 0 { usleep(15_000) }
            if menuOpen(in: pid) { return }
        }
        var psn = ProcessSerialNumber()
        guard forPID(pid, &psn) == 0 else { return }
        var target = [UInt8](repeating: 0, count: 8)
        withUnsafeBytes(of: &psn) { raw in for i in 0..<8 { target[i] = raw[i] } }
        var theirs = user.psn
        _ = SkyLight.postFocusRecord(post, psn: &target, wid: wid, focus: false)
        _ = SkyLight.postFocusRecord(post, psn: &theirs, wid: user.wid, focus: true)
    }
}

/// Whether the app has a menu open. Context, pop-up and menu-bar menus are
/// all windows at the pop-up menu level, whichever element owns them (a
/// context menu sits under the text area it was opened on, for one).
func menuOpen(in pid: pid_t) -> Bool {
    let menuLevel = Int(CGWindowLevelForKey(.popUpMenuWindow))
    let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
    return windows.contains {
        ($0[kCGWindowOwnerPID as String] as? pid_t) == pid && ($0[kCGWindowLayer as String] as? Int) == menuLevel
    }
}

/// Wait until the user has stopped typing (no modifier held, no key for
/// 0.3 s, up to 10 s), so lending focus to the agent cannot catch their
/// keystrokes. Reads the hardware state, which the agent's own posted events
/// never reach.
func waitForUserPause() {
    let deadline = Date().addingTimeInterval(10)
    let held: CGEventFlags = [.maskShift, .maskControl, .maskAlternate, .maskCommand]
    while Date() < deadline {
        let idle = CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: .keyDown)
        if idle >= 0.3 && CGEventSource.flagsState(.hidSystemState).isDisjoint(with: held) { return }
        usleep(25_000)
    }
}

extension SkyLight {

    /// Stamp the window-routing fields and deliver down both paths.
    static func postMouse(
        _ event: CGEvent, pid: pid_t, wid: UInt32, windowOrigin: CGPoint,
        screen: CGPoint, clickState: Int64, button: Int64, subtype: Int64, groupID: Int64
    ) {
        guard let post = postToPid, let setField = setIntField, let setWindowLocation else { return }
        let ptr = Unmanaged.passUnretained(event).toOpaque()
        setWindowLocation(ptr, CGPoint(x: screen.x - windowOrigin.x, y: screen.y - windowOrigin.y))
        let w = Int64(wid)
        setField(ptr, 1, clickState)   // click state
        setField(ptr, 3, button)       // button number
        setField(ptr, 7, subtype)      // subtype: 3 touch for clicks, 0 for drags
        setField(ptr, 51, w)           // window number
        setField(ptr, 58, groupID)     // click-group id, coalesces the gesture
        setField(ptr, 91, w)           // window under mouse pointer
        setField(ptr, 92, w)           // ...that can handle this event
        setField(ptr, 40, Int64(pid))  // target pid (Chromium synthetic filter)
        post(pid, ptr)
        event.postToPid(pid)
    }
}
