// A throwaway AppKit app for the live window-state matrix (`tests/window_states.rs`). It has a text field, a text
// view in a scroll view, a button, a checkbox, a popup and a canvas that takes raw mouse events, and it writes one line
// per thing that happens to it to stdout. It is driven by lines on stdin, so a test can put its windows in any state
// without a person, without another app's help and without the accessibility API. It never activates itself unless told to.
import AppKit

setvbuf(stdout, nil, _IOLBF, 0)
func log(_ s: String) { print(s) }
let args = CommandLine.arguments
func option(_ name: String) -> String? { args.firstIndex(of: name).flatMap { args.indices.contains($0 + 1) ? args[$0 + 1] : nil } }
let coverOnly = args.contains("--cover")

final class Canvas: NSView {
    let tag_: Int
    init(_ n: Int, _ f: NSRect) { tag_ = n; super.init(frame: f); addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseMoved, .mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self)) }
    required init?(coder: NSCoder) { fatalError() }
    override var isFlipped: Bool { true }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .image }
    override func accessibilityLabel() -> String? { "canvas \(tag_)" }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { !args.contains("--no-first-mouse") }
    override func draw(_ r: NSRect) { NSColor.systemTeal.setFill(); bounds.fill() }
    func at(_ e: NSEvent) -> String { let p = convert(e.locationInWindow, from: nil); return "\(Int(p.x.rounded())),\(Int(p.y.rounded()))" }
    override func mouseDown(with e: NSEvent) { log("canvas\(tag_) down \(at(e)) n=\(e.clickCount) mods=\(e.modifierFlags.intersection(.deviceIndependentFlagsMask).rawValue)") }
    override func mouseUp(with e: NSEvent) { log("canvas\(tag_) up \(at(e)) n=\(e.clickCount)") }
    override func mouseDragged(with e: NSEvent) { log("canvas\(tag_) drag \(at(e))") }
    override func rightMouseDown(with e: NSEvent) { log("canvas\(tag_) right \(at(e))") }
    override func mouseMoved(with e: NSEvent) { log("canvas\(tag_) move \(at(e))") }
    override func scrollWheel(with e: NSEvent) { log("canvas\(tag_) wheel dy=\(e.scrollingDeltaY)") }
}

final class Fixture: NSObject, NSApplicationDelegate, NSWindowDelegate, NSTextFieldDelegate {
    var windows: [Int: NSWindow] = [:]
    var fields: [Int: NSTextField] = [:]
    var sheet: NSWindow?

    func applicationDidFinishLaunching(_ n: Notification) {
        let bar = NSMenu(); let item = NSMenuItem(); bar.addItem(item)
        let m = NSMenu(title: "App"); item.submenu = m
        m.addItem(withTitle: "Ping", action: #selector(ping), keyEquivalent: "j")
        m.addItem(withTitle: "Quit", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let edit = NSMenuItem(); bar.addItem(edit); let em = NSMenu(title: "Edit"); edit.submenu = em
        em.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        NSApp.mainMenu = bar
        for i in 1...(Int(option("--windows") ?? "1")!) { make(i) }
        NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .keyDown, .scrollWheel, .rightMouseDown]) { e in
            if e.type == .keyDown { log("key \(e.keyCode) \(e.characters ?? "") win=\(e.window?.title ?? "-")") }
            if e.type == .leftMouseDown { log("mouse win=\(e.window?.title ?? "-")") }
            return e
        }
        log("ready pid=\(getpid())")
        Thread.detachNewThread { while let l = readLine() { DispatchQueue.main.async { self.run(l) } }; DispatchQueue.main.async { exit(0) } }
    }
    func applicationDidBecomeActive(_ n: Notification) { log("active") }
    func applicationDidResignActive(_ n: Notification) { log("inactive") }
    func windowDidBecomeKey(_ n: Notification) { log("key-window \((n.object as? NSWindow)?.title ?? "")") }
    func windowDidEnterFullScreen(_ n: Notification) { log("fullscreen-entered") }
    func windowDidExitFullScreen(_ n: Notification) { log("fullscreen-exited") }
    func windowDidMiniaturize(_ n: Notification) { log("minimized") }
    func windowDidDeminiaturize(_ n: Notification) { log("deminimized") }

    func make(_ i: Int) {
        let r = NSRect(x: Int(option("--x") ?? "200")! + (i - 1) * 40, y: Int(option("--y") ?? "250")! - (i - 1) * 40, width: 520, height: 420)
        let w = NSWindow(contentRect: r, styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        w.title = coverOnly ? "Cover \(i)" : "Fixture \(i)"
        w.isReleasedWhenClosed = false; w.delegate = self; w.collectionBehavior = [.fullScreenPrimary]
        let v = w.contentView!
        if coverOnly { v.addSubview(Canvas(90 + i, NSRect(x: 0, y: 0, width: 520, height: 420))) } else {
            let f = NSTextField(frame: NSRect(x: 20, y: 380, width: 200, height: 24)); f.delegate = self; f.setAccessibilityLabel("field \(i)"); v.addSubview(f); fields[i] = f
            let b = NSButton(title: "Push \(i)", target: self, action: #selector(push(_:))); b.frame = NSRect(x: 240, y: 376, width: 100, height: 30); b.tag = i; v.addSubview(b)
            let c = NSButton(checkboxWithTitle: "Check \(i)", target: self, action: #selector(check(_:))); c.frame = NSRect(x: 350, y: 380, width: 100, height: 22); c.tag = i; v.addSubview(c)
            let p = NSPopUpButton(frame: NSRect(x: 20, y: 340, width: 160, height: 26)); p.addItems(withTitles: ["alpha", "beta", "gamma"]); p.target = self; p.action = #selector(pop(_:)); p.tag = i; v.addSubview(p)
            v.addSubview(Canvas(i, NSRect(x: 270, y: 20, width: 230, height: 300)))
            let s = NSScrollView(frame: NSRect(x: 20, y: 20, width: 230, height: 300)); s.hasVerticalScroller = true; s.scrollerStyle = .legacy
            let t = NSTextView(frame: NSRect(x: 0, y: 0, width: 215, height: 300)); t.isVerticallyResizable = true; t.string = (1...200).map { "line \($0)" }.joined(separator: "\n"); s.documentView = t; v.addSubview(s)
            s.contentView.postsBoundsChangedNotifications = true
            NotificationCenter.default.addObserver(forName: NSView.boundsDidChangeNotification, object: s.contentView, queue: nil) { _ in log("scrolled\(i) \(Int(s.contentView.bounds.origin.y))") }
        }
        windows[i] = w
        w.orderFrontRegardless(); if !coverOnly { w.makeFirstResponder(fields[i]) }
    }
    @objc func ping() { log("menu ping") }
    @objc func push(_ b: NSButton) { log("push \(b.tag)"); if args.contains("--activate-on-push") { NSApp.activate(ignoringOtherApps: true) } }
    @objc func check(_ b: NSButton) { log("check \(b.tag)=\(b.state.rawValue)") }
    @objc func pop(_ p: NSPopUpButton) { log("popup \(p.tag)=\(p.titleOfSelectedItem ?? "")") }
    func controlTextDidChange(_ n: Notification) { if let f = n.object as? NSTextField { log("text \(f.stringValue)") } }

    func run(_ line: String) {
        let p = line.split(separator: " ").map(String.init); guard let cmd = p.first else { return }
        let i = p.count > 1 ? Int(p[1]) ?? 1 : 1; let w = windows[i]
        switch cmd {
        case "activate": NSApp.activate(ignoringOtherApps: true); w?.makeKeyAndOrderFront(nil)
        case "deactivate": NSApp.deactivate()
        case "front": w?.orderFrontRegardless()
        case "back": w?.orderBack(nil)
        case "key": w?.makeKey()
        case "minimize": w?.miniaturize(nil)
        case "restore": w?.deminiaturize(nil)
        case "hide": NSApp.hide(nil)
        case "unhide": NSApp.unhideWithoutActivation()
        case "fullscreen": w?.toggleFullScreen(nil)
        case "move": w?.setFrameOrigin(NSPoint(x: Double(p[2])!, y: Double(p[3])!))
        case "size": w?.setContentSize(NSSize(width: Double(p[2])!, height: Double(p[3])!))
        case "close": w?.close()
        case "open": make(i)
        case "clear": fields[i]?.stringValue = ""
        case "sheet":
            let s = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 260, height: 120), styleMask: [.titled], backing: .buffered, defer: false)
            let b = NSButton(title: "Sheet OK", target: self, action: #selector(endSheet)); b.frame = NSRect(x: 80, y: 30, width: 100, height: 30); s.contentView!.addSubview(b)
            sheet = s; w?.beginSheet(s) { _ in log("sheet ended") }
        case "endsheet": endSheet()
        case "state": log("state active=\(NSApp.isActive) hidden=\(NSApp.isHidden) key=\(NSApp.keyWindow?.title ?? "-") field=\(fields[i]?.stringValue ?? "") frame=\(w?.frame ?? .zero) onspace=\(w?.isOnActiveSpace ?? false) visible=\(w?.isVisible ?? false) mini=\(w?.isMiniaturized ?? false)")
        case "quit": NSApp.terminate(nil)
        default: log("unknown \(line)")
        }
        log("did \(line)")
    }
    @objc func endSheet() { log("push sheet"); if let s = sheet { s.sheetParent?.endSheet(s); sheet = nil } }
}
let app = NSApplication.shared
app.setActivationPolicy(.regular)
let d = Fixture(); app.delegate = d; app.run()
