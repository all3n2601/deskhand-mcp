import Foundation
import ApplicationServices
import Testing

@testable import deskhand

@Test(arguments: [
    ("/tmp/deskhand broker-adapter", "broker-adapter"),
    ("/tmp/deskhand broker-daemon", "broker-daemon"),
    ("/tmp/deskhand broker-worker", "broker-worker"),
    ("/tmp/deskhand zen-native-host", "zen-native-host"),
    ("/tmp/deskhand native-host", "native-host"),
    ("/tmp/deskhand doctor", "doctor"),
    ("/tmp/deskhand", "direct-worker"),
])
func classifiesDeskhandProcesses(command: String, role: String) {
    #expect(deskhandProcessRole(command) == role)
}

@Test func identifiesOnlyTheDeskhandServerExecutable() {
    #expect(isDeskhandServerExecutable("/tmp/build/deskhand"))
    #expect(!isDeskhandServerExecutable("/bin/zsh"))
    #expect(!isDeskhandServerExecutable("/tmp/deskhand-helper"))
}

// MARK: - error codes

@Test(arguments: [
    ("error: foreground_required: background-only mode refused to activate an app", "foreground_required"),
    ("error: verification_failed: e3 holds \"a\"", "verification_failed"),
    ("error: timeout: \"Done\" did not appear in Safari within 100 ms (1 read); last read:", "timeout"),
    ("Accessibility permission is not granted to the host app.", "permission_denied"),
    ("error: Safari is blocked by the user's Computer Use policy — do not try", "policy_blocked"),
    ("error: the user declined to let the agent use bank.example", "policy_blocked"),
    ("error: unknown element_id e9 — call get_app_state again to refresh ids", "stale_element"),
    ("error: e4 no longer exists — the app changed; call get_app_state again", "stale_element"),
    ("error: e4 changed since get_app_state (was Button, now Text)", "stale_element"),
    ("error: no running app matching Nope", "not_found"),
    ("error: not_found: no play/pause control in Zen", "not_found"),
    ("error: no installed app matching Nope — pass an app name", "not_found"),
    ("error: unsupported: manage_window is implemented on macOS only so far", "unsupported"),
    ("error: missing required argument 'app'", "invalid_arguments"),
    ("error: invalid_arguments: mode must be replace, append or clear", "invalid_arguments"),
    ("error: click_count must be an integer between 1 and 3", "invalid_arguments"),
    ("error: could not press the close button", "failed"),
])
func classifiesErrors(text: String, code: String) {
    #expect(errorCode(text) == code)
}

@Test func errorCodeOrderPutsForegroundFirst() {
    // A refusal that also mentions an element must still read as foreground_required.
    #expect(errorCode("error: foreground_required: refused to hand e4, a password field, to the user") == "foreground_required")
    // A timeout whose last read says no app matched is still a timeout.
    #expect(errorCode("error: timeout: \"x\" did not appear; last read:\nerror: no running app matching y") == "timeout")
}

@Test func typedFailureKeepsItsCodeWhenTheMessageUsesOtherCodesWords() {
    let message = "not_found after an unsupported policy block"
    let text = fail(
        .staleElement,
        message,
        target: "e4",
        route: "accessibility",
        background: false,
        changed: false,
        recoveryHint: "Call get_app_state again.")
    let result = textResult(text, isError: true)
    let structured = result["structuredContent"] as? [String: Any]
    #expect(structured?["error_code"] as? String == "stale_element")
    #expect(structured?["failure_kind"] as? String == "stale_element")
    #expect(structured?["target"] as? String == "e4")
    #expect(structured?["route"] as? String == "accessibility")
    #expect(structured?["background"] as? Bool == false)
    #expect(structured?["changed"] as? Bool == false)
    #expect(structured?["recovery_hint"] as? String == "Call get_app_state again.")
    #expect(structured?["text"] as? String == "error: stale_element: \(message)")
    #expect(errorCode(message) == "not_found")
    #expect(structured?["state_version"] == nil)
}

@Test func imageResultKeepsTheImageAndNamesATypedFailure() {
    let shot = CaptureShot(
        data: Data([1, 2, 3]),
        mimeType: "image/png",
        frame: CGRect(x: 0, y: 0, width: 10, height: 10),
        pixelWidth: 10,
        pixelHeight: 10,
        title: nil)
    let failure = DeskhandFailure(
        code: .staleElement,
        message: "not_found after an unsupported policy block",
        target: "e4")
    let result = imageResult(shot, label: "display 0", failure: failure)
    let content = result["content"] as? [[String: Any]]
    #expect(content?.first?["type"] as? String == "image")
    #expect(result["isError"] as? Bool == true)
    let structured = result["structuredContent"] as? [String: Any]
    #expect(structured?["ok"] as? Bool == false)
    #expect(structured?["error_code"] as? String == "stale_element")
    #expect(structured?["failure_kind"] as? String == "stale_element")
    #expect(structured?["text"] as? String != nil)
}

@Test func structuredResultCarriesTextAndCodeOnlyOnError() {
    let ok = structuredResult("pressed e1", isError: false)
    #expect(ok["ok"] as? Bool == true)
    #expect(ok["error_code"] == nil)
    #expect(ok["text"] as? String == "pressed e1")
    let bad = structuredResult("error: no running app matching X", isError: true)
    #expect(bad["ok"] as? Bool == false)
    #expect(bad["error_code"] as? String == "not_found")
}

@Test func typedFailuresCarryStableContextAndRetryability() {
    let failure = DeskhandFailure(
        code: .timeout,
        message: "Safari did not become ready",
        operation: "wait_for_state",
        sessionID: "thread-7",
        underlying: "AXError -25204")
    let result = structuredResult(failure)

    #expect(result["ok"] as? Bool == false)
    #expect(result["error_code"] as? String == "timeout")
    #expect(result["retryable"] as? Bool == true)
    #expect(result["operation"] as? String == "wait_for_state")
    #expect(result["session_id"] as? String == "thread-7")
    #expect(result["underlying"] as? String == "AXError -25204")
    #expect(result["text"] as? String == "error: timeout: Safari did not become ready")
}

@Test func argumentFailuresAreNotRetryable() {
    #expect(DeskhandFailure(code: .invalidArguments, message: "missing app").retryable == false)
    #expect(DeskhandFailure(code: .staleElement, message: "e1 changed").retryable == true)
    #expect(DeskhandFailure(code: .browserDisconnected, message: "bridge down").retryable == true)
}

// MARK: - outline lines

@Test func anEmptyGeckoWindowTellsTheAgentToUseBrowserTools() {
    let message = "error: unsupported: this window has no accessibility elements; read and edit the page with the browser tools"
    #expect(emptyAccessibilityTreeMessage(bundleIdentifier: "app.zen-browser.zen", elementCount: 0) == message)
    #expect(emptyAccessibilityTreeMessage(bundleIdentifier: "org.mozilla.firefox", elementCount: 0) == message)
    #expect(emptyAccessibilityTreeMessage(bundleIdentifier: "com.apple.TextEdit", elementCount: 0) == nil)
    #expect(emptyAccessibilityTreeMessage(bundleIdentifier: "app.zen-browser.zen", elementCount: 4) == nil)
    #expect(emptyAccessibilityTreeMessage(bundleIdentifier: nil, elementCount: 0) == nil)
}

@Test func parsesOutlineLines() {
    #expect(parseOutlineLine("    [e12] Button \"Pause (k)\"") == OutlineElement(id: "e12", role: "Button", label: "Pause (k)", value: nil))
    #expect(parseOutlineLine("  [e3] TextField \"Name\" value=\"Ada \\\"L\\\"\" (focused)")?.value == "Ada \\\"L\\\"")
    #expect(parseOutlineLine("       StaticText \"3:52\"") == OutlineElement(id: nil, role: "StaticText", label: "3:52", value: nil))
    #expect(parseOutlineLine("  [e7] Slider \"Volume\" value=\"0.5\" (disabled)")?.value == "0.5")
    #expect(parseOutlineLine("  [e8] TextField value=\"typed\"") == OutlineElement(id: "e8", role: "TextField", label: nil, value: "typed"))
    #expect(parseOutlineLine("── window 0: \"YouTube\"") == nil)
    #expect(parseOutlineLine("… 4 off-screen elements skipped") == nil)
    #expect(parseOutlineLine("") == nil)
}

// MARK: - media

@Test func youTubePlayingAndMuted() {
    let outline = """
    Zen [app.zen-browser.zen] pid=1 frontmost=false windows=1

    ── window 0: "Big Buck Bunny - YouTube"
        [e40] Button "Pause (k)"
        [e41] Button "Next (SHIFT+n)"
        [e42] Button "Unmute (m)"
        [e43] Slider "Volume" value="0"
             StaticText "3:52"
             StaticText "/"
             StaticText "10:34"
        [e50] Link "Playlist"
    """
    let state = parseMediaState(outline)
    #expect(state.playing == true)
    #expect(state.muted == true)
    #expect(state.time == "3:52")
    #expect(state.duration == "10:34")
    #expect(state.volume == "0")
    #expect(state.playControl == MediaControlRef(id: "e40", label: "Pause (k)"))
    #expect(state.muteControl == MediaControlRef(id: "e42", label: "Unmute (m)"))
    #expect(state.describe(app: "Zen").hasPrefix("media in Zen: playback=playing muted=yes time=3:52 duration=10:34 volume=0"))
}

@Test func pausedAndUnmutedWithCombinedTime() {
    let state = parseMediaState("""
      [e1] Button "Play"
      [e2] Button "Mute"
      [e3] Slider "Seek slider" value="3:52 of 10:34"
    """)
    #expect(state.playing == false)
    #expect(state.muted == false)
    #expect(state.time == "3:52")
    #expect(state.duration == "10:34")
}

@Test func slashTimeInOneLabelAndHourTimes() {
    let state = parseMediaState("       StaticText \"1:02:03 / 2:00:00\"")
    #expect(state.time == "1:02:03")
    #expect(state.duration == "2:00:00")
}

@Test func lookalikeLabelsAreNotControls() {
    let state = parseMediaState("""
      [e1] Link "Playlist"
      [e2] Button "Playback speed"
      [e3] Button "Muted words"
      [e4] Button "Display"
           StaticText "Play"
    """)
    // StaticText "Play" has no id, so it cannot be pressed: not a control.
    #expect(state.playControl == nil)
    #expect(state.muteControl == nil)
    #expect(state.playing == nil)
    #expect(state.muted == nil)
    #expect(state.describe(app: "Music").contains("controls: none found"))
    #expect(state.describe(app: "Music").contains("playback=unknown muted=unknown time=unknown"))
}

@Test func firstPlayControlWins() {
    let state = parseMediaState("""
      [e1] Button "Pause"
      [e2] Button "Play"
    """)
    #expect(state.playControl?.id == "e1")
    #expect(state.playing == true)
}

@Test func singleStandaloneTimeHasNoDuration() {
    let state = parseMediaState("       StaticText \"0:07\"")
    #expect(state.time == "0:07")
    #expect(state.duration == nil)
}

@Test func mediaActionsWantTheRightState() {
    #expect(MediaAction.play.wanted(false) == true)
    #expect(MediaAction.pause.wanted(true) == false)
    #expect(MediaAction.mute.wanted(nil) == true)
    #expect(MediaAction.unmute.wanted(true) == false)
    #expect(MediaAction.togglePlay.wanted(true) == false)
    #expect(MediaAction.toggleMute.wanted(nil) == nil)
    #expect(MediaAction(rawValue: "toggle_play") == .togglePlay)
    #expect(MediaAction(rawValue: "stop") == nil)
    #expect(MediaAction.togglePlay.isPlayback && !MediaAction.toggleMute.isPlayback)
}

// MARK: - open_resource

let fakeFiles: Set<String> = ["/Users/me/report.pdf", "/tmp/a b.txt", "/Users/me"]
func resolve(_ raw: String) -> Result<ResourceTarget, String> {
    resolveResource(raw, home: "/Users/me", exists: { fakeFiles.contains($0) })
}

@Test func resolvesWebURLs() throws {
    guard case .success(.web(let url, let host)) = resolve("https://Docs.Google.com/forms/x?y=1") else {
        Issue.record("expected a web URL"); return
    }
    #expect(url.absoluteString == "https://Docs.Google.com/forms/x?y=1")
    #expect(host == "docs.google.com")
    guard case .success(.web(_, let mailHost)) = resolve("mailto:a@b.example") else {
        Issue.record("expected mailto"); return
    }
    #expect(mailHost == nil)
}

@Test(arguments: [
    ("javascript:alert(1)", "unsupported URL scheme 'javascript'"),
    ("ftp://example.com/x", "unsupported URL scheme 'ftp'"),
    ("http://", "has no host"),
    ("https:///path", "has no host"),
    ("", "missing required argument 'resource'"),
    ("   ", "missing required argument 'resource'"),
    ("relative/file.txt", "not a relative one"),
    ("report.pdf", "not a relative one"),
    ("/nope/missing.txt", "not_found: no file or folder at /nope/missing.txt"),
    ("file:///nope/missing.txt", "not_found"),
    ("~/missing.txt", "not_found: no file or folder at /Users/me/missing.txt"),
])
func refusesBadResources(raw: String, message: String) {
    guard case .failure(let error) = resolve(raw) else {
        Issue.record("expected \(raw) to fail"); return
    }
    #expect(error.hasPrefix("error: "))
    #expect(error.contains(message), "\(error)")
}

@Test func resolvesPaths() {
    #expect(resolve("~/report.pdf") == .success(.file(URL(fileURLWithPath: "/Users/me/report.pdf"))))
    #expect(resolve("~") == .success(.file(URL(fileURLWithPath: "/Users/me"))))
    #expect(resolve("/tmp/a b.txt") == .success(.file(URL(fileURLWithPath: "/tmp/a b.txt"))))
    #expect(resolve("file:///tmp/a%20b.txt") == .success(.file(URL(string: "file:///tmp/a%20b.txt")!)))
    #expect(resolve("  /tmp/a b.txt\n") == .success(.file(URL(fileURLWithPath: "/tmp/a b.txt"))))
}

// MARK: - site rules

@Test func sitePatternsAreNormalizedLikeTheExtension() throws {
    // The extension strips a leading "*." and trailing dots; a matcher that did
    // not would let these blocked hosts be opened outside it.
    let json = #"{"sites": {"*.Bank.example": "block", "mail.example.": "block", "*": "allow"}}"#
    guard case .success(let policy) = Policy.parse(Data(json.utf8)) else { Issue.record("parse"); return }
    #expect(policy.siteRule(host: "bank.example") == .block)
    #expect(policy.siteRule(host: "login.bank.example") == .block)
    #expect(policy.siteRule(host: "mail.example") == .block)
    #expect(policy.siteRule(host: "www.mail.example.") == .block)
    #expect(policy.siteRule(host: "notbank.example") == .allow)
    // Only trailing dots go, as in the extension: a leading dot still matches nothing.
    #expect(Policy.sitePattern(".odd.example") == ".odd.example")
}

@Test func siteRulesMatchHostAndSubdomainsMostSpecificFirst() throws {
    let json = #"{"sites": {"google.com": "block", "docs.google.com": "allow", "*": "ask"}}"#
    guard case .success(let policy) = Policy.parse(Data(json.utf8)) else { Issue.record("parse"); return }
    #expect(policy.siteRule(host: "google.com") == .block)
    #expect(policy.siteRule(host: "mail.google.com") == .block)
    #expect(policy.siteRule(host: "docs.google.com") == .allow)
    #expect(policy.siteRule(host: "a.docs.google.com") == .allow)
    #expect(policy.siteRule(host: "notgoogle.com") == .ask)
    #expect(policy.siteRule(host: "GOOGLE.COM.") == .block)
    #expect(Policy().siteRule(host: "anything.example") == .allow)
    var broken = Policy()
    broken.error = "invalid"
    #expect(broken.siteRule(host: "anything.example") == .block)
}

// MARK: - wait_for_state / edit_text arguments

@Test func waitPlanDefaultsAndClamps() throws {
    #expect(try planWait(["app": "Safari", "query": "Done"]).get() == WaitPlan(query: "Done", appears: true, timeoutMs: 5000, intervalMs: 250))
    #expect(try planWait(["app": "S", "query": " x ", "condition": "DISAPPEARS", "timeout_ms": 5, "interval_ms": 1]).get()
        == WaitPlan(query: "x", appears: false, timeoutMs: 100, intervalMs: 50))
    #expect(try planWait(["app": "S", "query": "x", "timeout_ms": 999_999, "interval_ms": 999_999]).get()
        == WaitPlan(query: "x", appears: true, timeoutMs: 30_000, intervalMs: 5000))
}

@Test(arguments: [
    (["query": "x"] as [String: Any], "missing required argument 'app'"),
    (["app": "S"], "missing required argument 'query'"),
    (["app": "S", "query": "   "], "missing required argument 'query'"),
    (["app": "S", "query": "x", "condition": "changes"], "condition must be appears or disappears"),
])
func waitPlanRefusesBadArguments(args: [String: Any], message: String) {
    guard case .failure(let error) = planWait(args) else { Issue.record("expected failure"); return }
    #expect(error.contains(message))
}

@Test func countsFilteredMatches() {
    #expect(filteredMatchCount("Safari [x] pid=1\nfilter: \"Submit\" — 2 matching elements\n\n[e1] Button \"Submit\"") == 2)
    #expect(filteredMatchCount("Safari\nfilter: \"Submit\" — 0 matching elements\n\n(no elements match)") == 0)
    #expect(filteredMatchCount("Safari\nfilter: \"a — b\" — 1 matching element") == 1)
    #expect(filteredMatchCount("Safari [x] pid=1 windows=0\n\n(this process has no accessibility windows)") == nil)
}

@Test func editPlans() throws {
    let replace = try planEdit(["element_id": "e1", "text": "hi"]).get()
    #expect(replace.mode == .replace && replace.text == "hi" && replace.verify)
    let clear = try planEdit(["element_id": "e1", "mode": "clear", "text": "ignored"]).get()
    #expect(clear.mode == .clear && clear.text == "")
    let noVerify = try planEdit(["element_id": "e1", "mode": "Append", "text": "!", "verify": false]).get()
    #expect(noVerify.mode == .append && !noVerify.verify)
    #expect(try planEdit(["element_id": "e1", "text": ""]).get().text == "")
}

@Test(arguments: [
    (["text": "x"] as [String: Any], "missing required argument 'element_id'"),
    (["element_id": "", "text": "x"], "missing required argument 'element_id'"),
    (["element_id": "e1"], "missing required argument 'text'"),
    (["element_id": "e1", "mode": "prepend", "text": "x"], "mode must be replace, append or clear"),
])
func editPlanRefusesBadArguments(args: [String: Any], message: String) {
    guard case .failure(let error) = planEdit(args) else { Issue.record("expected failure"); return }
    #expect(error.contains(message))
}

@Test func editTargets() {
    #expect(editTarget(.replace, current: "old", text: "new") == "new")
    #expect(editTarget(.append, current: "old", text: "+") == "old+")
    #expect(editTarget(.clear, current: "old", text: "x") == "")
    #expect(editTarget(.append, current: "", text: "é🙂") == "é🙂")
}

@Test func aNamedCodeWinsOverTheRules() {
    // "unsupported" appears in the message, but the text names its own code.
    #expect(errorCode("error: invalid_arguments: unsupported URL scheme 'ftp'") == "invalid_arguments")
    #expect(errorCode("error: not_found: window 3 is out of range") == "not_found")
    // An unknown name before a colon is not a code.
    #expect(errorCode("error: cannot type: the window is gone") == "failed")
}

@Test(arguments: [
    #"https://bank.example\@allowed.example/"#,
    "https://%62ank.example/",
    "https://allowed.example%2ebank.example/",
    "https://bänk.example/",
    #"https://allowed.example/path\x"#,
    "https://user@%62ank.example/",
    "https:bank.example/?x=://allowed.example",
    "https:/bank.example/x://allowed.example/",
    "http:bank.example",
])
func refusesURLsABrowserCouldReadAsAnotherHost(raw: String) {
    guard case .failure(let error) = resolve(raw) else { Issue.record("expected \(raw) to fail"); return }
    #expect(error.contains("invalid_arguments"), "\(error)")
}

@Test func acceptsUnusualButUnambiguousURLs() {
    #expect(resolve("https://user:p%40ss@example.com:8443/x") == .success(.web(URL(string: "https://user:p%40ss@example.com:8443/x")!, host: "example.com")))
    #expect(resolve("http://[::1]:8080/") == .success(.web(URL(string: "http://[::1]:8080/")!, host: "::1")))
    #expect(resolve("https://example.com/a(b)~c!d") == .success(.web(URL(string: "https://example.com/a(b)~c!d")!, host: "example.com")))
}

// MARK: - menu_action

@Test func menuPathsSplitAndTrim() {
    #expect(parseMenuPath("File > Close Tab") == ["File", "Close Tab"])
    #expect(parseMenuPath("  Format>Font >  Bold ") == ["Format", "Font", "Bold"])
    #expect(parseMenuPath("File >  > Save") == ["File", "Save"])
    #expect(parseMenuPath("") == [])
    #expect(parseMenuPath(" > ") == [])
}

@Test func menuTitlesMatchIgnoringCaseSpacingAndEllipsis() {
    let titles = ["New Window", "Open File…", "Save As...", "Close Tab", "Export as PDF…"]
    #expect(matchMenuTitle("open file", in: titles) == 1)
    #expect(matchMenuTitle("Open File...", in: titles) == 1)
    #expect(matchMenuTitle("Open File…", in: titles) == 1)
    #expect(matchMenuTitle("save as…", in: titles) == 2)
    #expect(matchMenuTitle("close  tab", in: titles) == 3)
    #expect(matchMenuTitle("Close", in: titles) == nil, "a prefix is not a match")
    #expect(matchMenuTitle("Export", in: titles) == nil)
    #expect(matchMenuTitle("", in: titles) == nil)
}

@Test func shortcutsPrintLikeMenus() {
    #expect(shortcutLabel(char: "w", modifiers: 0) == "⌘W")
    #expect(shortcutLabel(char: "W", modifiers: MenuShortcut.shift) == "⇧⌘W")
    #expect(shortcutLabel(char: "n", modifiers: MenuShortcut.control | MenuShortcut.option) == "⌃⌥⌘N")
    #expect(shortcutLabel(char: "\u{F704}", modifiers: MenuShortcut.noCommand) == "F1")
    #expect(shortcutLabel(char: "\u{8}", modifiers: 0) == "⌘⌫")
    #expect(shortcutLabel(char: "\u{F701}", modifiers: MenuShortcut.option) == "⌥⌘↓")
    #expect(shortcutLabel(char: nil, modifiers: 0) == nil)
    #expect(shortcutLabel(char: "", modifiers: 0) == nil)
}

@Test func menuEntriesListTheirState() {
    #expect(MenuEntry(title: "Close Tab", shortcut: "⌘W", enabled: true, checked: false, submenu: false).line == "  Close Tab  ⌘W")
    #expect(MenuEntry(title: "Font", shortcut: nil, enabled: true, checked: false, submenu: true).line == "  Font ▸")
    #expect(MenuEntry(title: "Wrap", shortcut: nil, enabled: false, checked: true, submenu: false).line == "  Wrap  (checked)  (disabled)")
}

@Test func shortcutsIntoMenusThatSwapVariantsAreFlagged() {
    let any = AXUIElementCreateApplication(getpid())
    let safari = MenuShortcut.Found(element: any, path: ["File", "Close Window"], enabled: false,
                                    siblings: ["New Tab", "Close Window", "Close Window", "Close Tab"])
    #expect(safari.swapsVariants)
    let textEdit = MenuShortcut.Found(element: any, path: ["File", "Close"], enabled: true,
                                      siblings: ["New", "Open…", "Close", "Save…"])
    #expect(!textEdit.swapsVariants)
    let ellipsis = MenuShortcut.Found(element: any, path: ["File", "Save As…"], enabled: true,
                                      siblings: ["Save As…", "Save As..."])
    #expect(ellipsis.swapsVariants)
}

@Test func openAppNamesItsOutcomeAndRefusesAnAmbiguousName() {
    #expect(openAppOutcome("opened TextEdit in the background (pid 1)").outcome == "opened")
    #expect(openAppOutcome("TextEdit is already running in the background (pid 1)").outcome == "already_running")
    #expect(openAppOutcome("error: foreground_required: background-only mode refused to open and activate an app").outcome == "foreground_required")
    #expect(openAppOutcome("error: Notes is blocked by the user's Computer Use policy — do not try to reach it another way").outcome == "policy_blocked")
    #expect(openAppOutcome("error: no installed app matching Zed — pass an app name, bundle id, or .app path").outcome == "not_found")
    let ready = openAppOutcome("opened TextEdit in the background (pid 1)\na window appeared")
    #expect(ready.outcome == "opened")
    #expect(ready.windowReady == true)
    #expect(openAppOutcome("opened TextEdit in the background (pid 1)\nno window appeared within 200 ms").windowReady == false)
    #expect(openAppOutcome("TextEdit is already running").windowReady == nil)

    let notes = OpenCandidate(name: "Notes", bundleID: "com.apple.Notes", pid: 1, windows: 1, frontmost: true)
    let notepad = OpenCandidate(name: "Notepad", bundleID: "com.example.Notepad", pid: 2, windows: 0, frontmost: false)
    let chromeA = OpenCandidate(name: "Google Chrome", bundleID: "com.google.Chrome", pid: 3, windows: 2, frontmost: false)
    let chromeB = OpenCandidate(name: "Google Chrome", bundleID: "com.google.Chrome", pid: 4, windows: 1, frontmost: true)
    if case .none = chooseOpenTarget("Zed", [notes, notepad]) {
    } else {
        Issue.record("an unknown name matches nothing running")
    }
    if case .several(let matches) = chooseOpenTarget("note", [notes, notepad]) {
        #expect(matches.map(\.pid) == [1, 2])
        #expect(ambiguousOpenMessage("note", matches).contains("not_found"))
        #expect(ambiguousOpenMessage("note", matches).contains("Notes (pid 1)"))
    } else {
        Issue.record("a shared fragment must list both apps")
    }
    var versions = StateVersionBook()
    #expect(versions.observe("app:TextEdit", outline: "one") == 1)
    #expect(versions.observe("app:TextEdit", outline: "one") == 1)
    #expect(versions.observe("app:TextEdit", outline: "two") == 2)
    #expect(versions.mutated("app:TextEdit") == 3)
    #expect(versions.observe("app:TextEdit", outline: "three") == 3)
    #expect(versions.observe("tab:4", outline: "page") == 1)
    #expect(versions.mutated("tab:4") == 2)

    if case .one(let chosen) = chooseOpenTarget("chrome", [chromeA, chromeB]) {
        #expect(chosen.pid == 4)
    } else {
        Issue.record("two processes of one app are that app")
    }
}

// MARK: - get_app_state query: full text, shown as an excerpt around the match

/// 307 characters with "native Deskhand binary" starting at character 196.
private let longDocument: String =
    String(repeating: "Lorem ipsum dolor sit amet. ", count: 7) + "native Deskhand binary"
    + String(repeating: " filler", count: 12) + "tail."

private func facts(_ role: String, subrole: String? = nil, description: String? = nil, value: String?) -> AXFacts {
    AXFacts(role: role, subrole: subrole, title: nil, description: description, value: value, enabled: true,
            focused: nil, modal: false, frame: nil, children: [])
}

@Test func excerptCentresOnAMatchPastTheLimit() {
    #expect(longDocument.count == 307)
    let shown = excerpt(longDocument, around: "native Deskhand binary", limit: 120)
    #expect(shown.contains("native Deskhand binary"), "\(shown)")
    #expect(shown.hasPrefix("…"), "\(shown)")
    #expect(shown.hasSuffix("…"), "\(shown)")
    #expect(shown.count <= 122, "\(shown.count)")
    // The match sits near the middle, not at an edge.
    if let native = shown.range(of: "native") {
        let at = shown.distance(from: shown.startIndex, to: native.lowerBound)
        #expect(at > 30 && at < 90, "\(at)")
    }
}

@Test func excerptWithoutQueryEqualsTruncate() {
    #expect(excerpt(longDocument, around: nil, limit: 120) == truncate(longDocument, 120))
    #expect(excerpt(longDocument, around: "", limit: 120) == truncate(longDocument, 120))
    #expect(excerpt(longDocument, around: "not in there", limit: 120) == truncate(longDocument, 120))
    // A match inside the first `limit` characters changes nothing either.
    #expect(excerpt(longDocument, around: "lorem", limit: 120) == truncate(longDocument, 120))
    #expect(excerpt("short\ntext", around: "text", limit: 120) == "short text")
}

@Test func excerptMatchesAcrossNewlines() {
    let text = String(repeating: "padding words ", count: 20) + "the native Deskhand\nbinary runs"
        + String(repeating: " more padding", count: 10)
    #expect(textMatches(text, "deskhand binary"))
    let shown = excerpt(text, around: "deskhand binary", limit: 80)
    #expect(shown.contains("Deskhand binary"), "\(shown)")
    #expect(shown.hasPrefix("…") && shown.hasSuffix("…"), "\(shown)")
}

@Test func excerptSurvivesCaseFoldingThatChangesLength() {
    // "İ" lowercases to two scalars and "ß" folds to "ss": an index taken from
    // a folded copy would land far from the match in the original.
    let text = String(repeating: "İ", count: 150) + " Straße nach Hause " + String(repeating: "ß", count: 150)
    let shown = excerpt(text, around: "NACH HAUSE", limit: 40)
    #expect(shown.contains("nach Hause"), "\(shown)")
    #expect(shown.count <= 42, "\(shown.count)")
    #expect(excerpt(text, around: "i̇i̇ straße", limit: 40).contains("Straße"))
}

@Test func filterAppStateFindsTextPastTheDisplayLimit() {
    let document = facts("AXTextArea", value: longDocument)
    let query = "native Deskhand binary"
    let lines = ["── window 0: \"Untitled\"", "  [e3] " + outlineBody(document, query: query), "  [e4] Button \"OK\""]
    let out = filterAppState(lines, query: query, limit: 800, incomplete: false, skippedOffscreen: false)
    #expect(filteredMatchCount(out) == 1, "\(out)")
    #expect(out.contains("[e3] TextArea \"…"), "\(out)")
    #expect(out.contains(query), "\(out)")
    // The same rule matches across a line break in the text.
    let wrapped = facts("AXTextArea", value: longDocument.replacingOccurrences(of: "Deskhand binary", with: "Deskhand\nbinary"))
    let across = filterAppState(["  [e3] " + outlineBody(wrapped, query: "deskhand binary")], query: "deskhand binary",
                                limit: 800, incomplete: false, skippedOffscreen: false)
    #expect(filteredMatchCount(across) == 1, "\(across)")
    // Without a query the line is what it always was.
    #expect(outlineBody(document, query: nil) == "TextArea \"\(truncate(longDocument, 120))\"")
    // A long value under a separate label is excerpted the same way.
    let field = facts("AXTextField", description: "Notes", value: longDocument)
    #expect(outlineBody(field, query: query).contains(query))
    #expect(outlineBody(field, query: nil) == "TextField \"Notes\" value=\"\(truncate(longDocument, 80))\"")
}

@Test func secureFieldBodyShowsNoValue() {
    #expect(isSecureField(role: "AXSecureTextField", subrole: nil))
    #expect(isSecureField(role: "AXTextField", subrole: "AXSecureTextField"))
    #expect(!isSecureField(role: "AXTextField", subrole: nil))
    #expect(!isSecureField(role: "AXTextField", subrole: "AXSearchField"))
    for (role, subrole) in [("AXSecureTextField", nil), ("AXTextField", "AXSecureTextField")] as [(String, String?)] {
        let labelled = facts(role, subrole: subrole, description: "Password", value: "hunter2")
        for query in [nil, "hunter", "password"] as [String?] {
            let body = outlineBody(labelled, query: query)
            #expect(!body.contains("hunter"), "\(body)")
            #expect(body.contains("\"Password\""), "\(body)")
        }
        // With no title or description the value must not stand in as the label.
        let bare = facts(role, subrole: subrole, value: "hunter2")
        #expect(bare.label == nil)
        #expect(!outlineBody(bare, query: "hunter").contains("hunter"))
    }
}

// MARK: - password fields refuse input

@Test func refusesInputIntoBothKindsOfPasswordField() {
    // NSSecureTextField reports AXTextField with the subrole AXSecureTextField
    // (checked live against an AppKit window); only the role was checked before.
    #expect(secureInputDecision(role: "AXTextField", subrole: "AXSecureTextField", listedSecure: false, allowed: false) == .handBack)
    #expect(secureInputDecision(role: "AXSecureTextField", subrole: nil, listedSecure: false, allowed: false) == .handBack)
    #expect(secureInputDecision(role: "AXTextField", subrole: nil, listedSecure: false, allowed: false) == .allow)
    #expect(secureInputDecision(role: "AXTextArea", subrole: nil, listedSecure: false, allowed: false) == .allow)
    // COMPUTER_USE_ALLOW_SECURE_FIELD_INPUT=1 lets the agent type throwaway credentials.
    #expect(secureInputDecision(role: "AXTextField", subrole: "AXSecureTextField", listedSecure: false, allowed: true) == .allow)
}

@Test func refusesInputWhenTheRoleCannotBeRead() {
    // A role that could not be read says nothing about a password field: fail closed.
    for role in [nil, "", "AXUnknown"] as [String?] {
        #expect(secureInputDecision(role: role, subrole: nil, listedSecure: false, allowed: false) == .refuseUnconfirmed)
        // The opt-in covers password fields, so it covers not knowing too.
        #expect(secureInputDecision(role: role, subrole: nil, listedSecure: false, allowed: true) == .allow)
    }
    // A readable subrole that says password is still a password field.
    #expect(secureInputDecision(role: nil, subrole: "AXSecureTextField", listedSecure: false, allowed: false) == .handBack)
    let message = unconfirmedSecureFieldRefusal("e7")
    #expect(message.hasPrefix("error: "))
    #expect(message.contains("could not confirm that e7 is not a password field"))
    #expect(message.contains("try again"))
}

@Test func refusesInputIntoAFieldTheSnapshotListedAsAPassword() {
    // The last get_app_state saw a password field; now it reads as plain text.
    #expect(secureInputDecision(role: "AXTextField", subrole: nil, listedSecure: true, allowed: false) == .handBack)
    #expect(secureInputDecision(role: "AXTextField", subrole: nil, listedSecure: true, allowed: true) == .allow)
}

@Test func typingChecksTheFieldThatActuallyHasFocus() {
    // No focused element reported: nothing to judge, the keys go to the app.
    #expect(focusedFieldDecision(focused: nil, allowed: false) == .allow)
    #expect(focusedFieldDecision(focused: (role: "AXTextArea", subrole: nil), allowed: false) == .allow)
    #expect(focusedFieldDecision(focused: (role: "AXTextField", subrole: "AXSecureTextField"), allowed: false) == .handBack)
    #expect(focusedFieldDecision(focused: (role: "AXSecureTextField", subrole: nil), allowed: true) == .allow)
    // A focused element whose role cannot be read is not assumed safe.
    #expect(focusedFieldDecision(focused: (role: nil, subrole: nil), allowed: false) == .refuseUnconfirmed)
}

// MARK: - read_text

@Test func readTextPaging() throws {
    let text = String(repeating: "abcdefghij", count: 2500)
    let first = readTextFromValue(id: "e3", role: "AXTextArea", value: text, try planReadText(["element_id": "e3"]).get())
    #expect(first.hasPrefix("e3 TextArea: 25000 characters\n\n" + String(repeating: "abcdefghij", count: 2000) + "\n\n"))
    #expect(first.hasSuffix("\n\n… truncated: showing characters 0–20000 of 25000; continue with offset=20000"), "\(first.suffix(120))")
    let rest = readTextFromValue(id: "e3", role: "AXTextArea", value: text,
                                 try planReadText(["element_id": "e3", "offset": 20000]).get())
    #expect(rest == "e3 TextArea: 25000 characters\n\n" + String(repeating: "abcdefghij", count: 500))
    let middle = readTextFromValue(id: "e3", role: "AXTextArea", value: text,
                                   try planReadText(["element_id": "e3", "offset": 5, "max_chars": 10]).get())
    #expect(middle == "e3 TextArea: 25000 characters\n\nfghijabcde\n\n… truncated: showing characters 5–15 of 25000; continue with offset=15")
    let past = readTextFromValue(id: "e3", role: "AXTextArea", value: text, try planReadText(["element_id": "e3", "offset": 30000]).get())
    #expect(past == "e3 TextArea: 25000 characters\n\n(offset 30000 is past the end of the text)")
    #expect(readTextFromValue(id: "e2", role: "AXTextField", value: "", try planReadText(["element_id": "e2"]).get())
        == "e2 TextField: 0 characters")
    #expect(readTextFromValue(id: "e2", role: "AXTextField", value: "a\nb", try planReadText(["element_id": "e2"]).get())
        == "e2 TextField: 3 characters\n\na\nb")
    // Offsets count UTF-16 units, as select_text's do; a page never ends
    // inside a surrogate pair.
    let emoji = String(repeating: "a", count: 9) + "😀" + "bc"
    let cut = readTextFromValue(id: "e1", role: "AXTextArea", value: emoji, try planReadText(["element_id": "e1", "max_chars": 10]).get())
    #expect(cut == "e1 TextArea: 13 characters\n\naaaaaaaaa\n\n… truncated: showing characters 0–9 of 13; continue with offset=9")
    let next = readTextFromValue(id: "e1", role: "AXTextArea", value: emoji, try planReadText(["element_id": "e1", "offset": 9, "max_chars": 1]).get())
    #expect(next.hasPrefix("e1 TextArea: 13 characters\n\n😀\n\n… truncated: showing characters 9–11 of 13"), "\(next)")
}

@Test(arguments: [
    ([:] as [String: Any], "missing required argument 'element_id'"),
    (["element_id": ""], "missing required argument 'element_id'"),
    (["element_id": "e3", "offset": -1], "invalid_arguments: offset must be an integer of 0 or more"),
    (["element_id": "e3", "offset": "10"], "invalid_arguments: offset must be an integer of 0 or more"),
    (["element_id": "e3", "max_chars": 0], "invalid_arguments: max_chars must be an integer from 1 to 200000"),
    (["element_id": "e3", "max_chars": 200_001], "invalid_arguments: max_chars must be an integer from 1 to 200000"),
])
func readTextRefusesBadArguments(args: [String: Any], message: String) {
    guard case .failure(let error) = planReadText(args) else { Issue.record("expected failure"); return }
    #expect(error.contains(message), "\(error)")
    #expect(errorCode(error) == "invalid_arguments")
}

@Test func readTextRefusesPasswordFields() {
    for (role, subrole) in [("AXSecureTextField", nil), ("AXTextField", "AXSecureTextField")] as [(String, String?)] {
        let refusal = readTextRefusal(id: "e4", role: role, subrole: subrole, listedSecure: false)
        #expect(refusal?.contains("e4 is a password field") == true, "\(refusal ?? "nil")")
        #expect(refusal.map(errorCode) == "unsupported")
    }
    #expect(readTextRefusal(id: "e4", role: "AXTextArea", subrole: nil, listedSecure: false) == nil)
    // Listed as a password field by the last snapshot: refused even if it now reads otherwise.
    #expect(readTextRefusal(id: "e4", role: "AXTextField", subrole: nil, listedSecure: true)?
        .contains("e4 is a password field") == true)
}

@Test func readTextRefusesWhenTheRoleCannotBeRead() {
    for role in [nil, "", "AXUnknown"] as [String?] {
        let refusal = readTextRefusal(id: "e4", role: role, subrole: nil, listedSecure: false)
        #expect(refusal?.contains("could not confirm that e4 is not a password field") == true, "\(refusal ?? "nil")")
    }
}

@Test func readTextRangePageEndsWhereAShortReadEnds() {
    // AXStringForRange answered 30 of the 50 units asked for: the page ends
    // there, so continuing from its end skips nothing.
    let short = Array(String(repeating: "a", count: 30).utf16)
    let page = readTextRangePage(start: 10, maxChars: 50, total: 100, returned: short) { _ in nil }
    #expect(page?.end == 40)
    #expect(page?.page == String(repeating: "a", count: 30))
    // A short read never ends between the halves of a surrogate pair.
    let split = Array(("abc" + "😀").utf16.dropLast())
    let trimmed = readTextRangePage(start: 0, maxChars: 50, total: 100, returned: split) { _ in nil }
    #expect(trimmed?.page == "abc")
    #expect(trimmed?.end == 3)
    // Nothing came back: no page from this route.
    #expect(readTextRangePage(start: 0, maxChars: 50, total: 100, returned: []) { _ in nil } == nil)
}

@Test func readTextRangePageKeepsAFullReadAndItsSurrogateRule() {
    let full = Array(String(repeating: "b", count: 50).utf16)
    let page = readTextRangePage(start: 0, maxChars: 50, total: 100, returned: full) { _ in nil }
    #expect(page?.end == 50 && page?.page.count == 50)
    // The page would end inside a pair: it stops before it.
    let pair = Array((String(repeating: "x", count: 9) + "😀").utf16)
    let cut = readTextRangePage(start: 0, maxChars: 10, total: 20, returned: pair) { _ in nil }
    #expect(cut?.page == String(repeating: "x", count: 9))
    #expect(cut?.end == 9)
    // One unit asked for at a pair: the whole pair is read again.
    let lead = Array("😀".utf16.prefix(1))
    let whole = readTextRangePage(start: 0, maxChars: 1, total: 5, returned: lead) { length in
        length == 2 ? Array("😀".utf16) : nil
    }
    #expect(whole?.page == "😀")
    #expect(whole?.end == 2)
}

// MARK: - password values stay out of results and history

@Test func editTextNeverEchoesAPasswordFieldsValue() {
    #expect(editTextShownValue("hello", secure: false) == "\"hello\"")
    let hidden = editTextShownValue("hunter2", secure: true)
    #expect(!hidden.contains("hunter2"))
    #expect(hidden.contains("password field"))
}

@Test func historyRecordsNoValueOfAPasswordField() {
    #expect(historyRecordsFieldValue(role: "AXTextArea", subrole: nil))
    #expect(!historyRecordsFieldValue(role: "AXTextField", subrole: "AXSecureTextField"))
    #expect(!historyRecordsFieldValue(role: "AXSecureTextField", subrole: nil))
    // A role that could not be read is not assumed safe.
    #expect(!historyRecordsFieldValue(role: nil, subrole: nil))
    #expect(!historyRecordsFieldValue(role: "AXUnknown", subrole: nil))
}
