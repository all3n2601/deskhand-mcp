import Foundation

// Pure parts of the deep tools (see docs/deep-tools.md): no accessibility or
// window server calls, so the unit tests in Tests/ can exercise every edge.
// The Rust server implements the same rules in windows-linux/src/deep.rs.

// MARK: - Structured results

enum DeskhandErrorCode: String, CaseIterable, Sendable {
    case foregroundRequired = "foreground_required"
    case verificationFailed = "verification_failed"
    case timeout
    case permissionDenied = "permission_denied"
    case policyBlocked = "policy_blocked"
    case staleElement = "stale_element"
    case notFound = "not_found"
    case unsupported
    case invalidArguments = "invalid_arguments"
    case browserDisconnected = "browser_disconnected"
    case cancelled
    case shuttingDown = "shutting_down"
    case conflict
    case failed

    var retryable: Bool {
        switch self {
        case .timeout, .staleElement, .browserDisconnected, .conflict, .failed:
            return true
        case .foregroundRequired, .verificationFailed, .permissionDenied, .policyBlocked,
             .notFound, .unsupported, .invalidArguments, .cancelled, .shuttingDown:
            return false
        }
    }
}

struct DeskhandFailure: Error, Equatable, Sendable {
    let code: DeskhandErrorCode
    let message: String
    let operation: String?
    let sessionID: String?
    let underlying: String?
    let target: String?
    let route: String?
    let background: Bool?
    let changed: Bool?
    let recoveryHint: String?

    init(
        code: DeskhandErrorCode,
        message: String,
        operation: String? = nil,
        sessionID: String? = nil,
        underlying: String? = nil,
        target: String? = nil,
        route: String? = nil,
        background: Bool? = nil,
        changed: Bool? = nil,
        recoveryHint: String? = nil
    ) {
        self.code = code
        self.message = message
        self.operation = operation
        self.sessionID = sessionID
        self.underlying = underlying
        self.target = target
        self.route = route
        self.background = background
        self.changed = changed
        self.recoveryHint = recoveryHint
    }

    var retryable: Bool { code.retryable }
    var text: String { "error: \(code.rawValue): \(message)" }
}

/// The machine-readable failure class of an error text. A text that names its
/// code (`error: not_found: …`) gets that code; otherwise the first rule that
/// matches wins. The order is part of the contract shared with the Rust server.
func errorCode(_ text: String) -> String {
    if text.hasPrefix("error: "), let colon = text.dropFirst(7).firstIndex(of: ":") {
        let named = String(text[text.index(text.startIndex, offsetBy: 7)..<colon])
        if DeskhandErrorCode(rawValue: named) != nil { return named }
    }
    let rules: [(String, [String])] = [
        ("foreground_required", ["foreground_required"]),
        ("verification_failed", ["verification_failed"]),
        ("timeout", ["error: timeout"]),
        ("permission_denied", ["permission is not granted"]),
        ("policy_blocked", ["Computer Use policy", "declined to let the agent"]),
        ("stale_element", ["unknown element_id", "no longer exists", "changed since get_app_state"]),
        ("not_found", ["no running app matching", "not_found", "no installed app matching"]),
        ("unsupported", ["unsupported"]),
        ("invalid_arguments", ["missing required argument", "invalid_arguments", " must be "]),
    ]
    for (code, needles) in rules where needles.contains(where: { text.contains($0) }) {
        return code
    }
    return "failed"
}

func structuredResult(_ failure: DeskhandFailure) -> [String: Any] {
    var out: [String: Any] = [
        "ok": false,
        "text": failure.text,
        "error_code": failure.code.rawValue,
        "retryable": failure.retryable,
    ]
    if let operation = failure.operation { out["operation"] = operation }
    if let sessionID = failure.sessionID { out["session_id"] = sessionID }
    if let underlying = failure.underlying { out["underlying"] = underlying }
    if let target = failure.target { out["target"] = target }
    if let route = failure.route { out["route"] = route }
    if let background = failure.background { out["background"] = background }
    if let changed = failure.changed { out["changed"] = changed }
    out["failure_kind"] = failure.code.rawValue
    if let recoveryHint = failure.recoveryHint { out["recovery_hint"] = recoveryHint }
    return out
}

private let publishedFailureLock = NSLock()
private var publishedFailure: DeskhandFailure?

/// Remember a failure until the next `textResult` for this exact text. The
/// JSON-RPC loop handles one call at a time, so the slot is the result.
func publishFailure(_ failure: DeskhandFailure) -> String {
    publishedFailureLock.lock()
    publishedFailure = failure
    publishedFailureLock.unlock()
    return failure.text
}

func takePublishedFailure(matching text: String) -> DeskhandFailure? {
    publishedFailureLock.lock()
    defer { publishedFailureLock.unlock() }
    let pending = publishedFailure
    publishedFailure = nil
    guard let pending, pending.text == text else { return nil }
    return pending
}

func clearPublishedFailure() {
    publishedFailureLock.lock()
    publishedFailure = nil
    publishedFailureLock.unlock()
}

/// Build a tool error whose code is the one passed here, not one guessed from
/// the message. Unknown context stays absent.
func fail(
    _ code: DeskhandErrorCode,
    _ message: String,
    target: String? = nil,
    route: String? = nil,
    background: Bool? = nil,
    changed: Bool? = nil,
    recoveryHint: String? = nil
) -> String {
    publishFailure(DeskhandFailure(
        code: code,
        message: message,
        target: target,
        route: route,
        background: background,
        changed: changed,
        recoveryHint: recoveryHint))
}

/// The machine-readable outcome of `open_app`, plus window readiness when the
/// caller asked for it. The sentence stays the text the model reads.
struct OpenAppReport {
    var outcome: String?
    var windowReady: Bool?
}

func openAppOutcome(_ text: String) -> OpenAppReport {
    let outcome: String?
    if text.contains("foreground_required") {
        outcome = "foreground_required"
    } else if text.contains("Computer Use policy") || text.contains("policy_blocked") {
        outcome = "policy_blocked"
    } else if text.contains("not_found") || text.contains("no installed app matching") || text.contains("matches several") {
        outcome = "not_found"
    } else if text.contains("already running") {
        outcome = "already_running"
    } else if text.hasPrefix("opened ") {
        outcome = "opened"
    } else {
        outcome = nil
    }
    let windowReady: Bool?
    if text.contains("\na window appeared") {
        windowReady = true
    } else if text.contains("\nno window appeared") {
        windowReady = false
    } else {
        windowReady = nil
    }
    return OpenAppReport(outcome: outcome, windowReady: windowReady)
}

func windowReadyLine(appeared: Bool, waitedMs: Int) -> String {
    appeared ? "\na window appeared" : "\nno window appeared within \(waitedMs) ms"
}

/// A hint, not a lock. Reads bump it only when the outline changes. A
/// successful mutation bumps it and leaves the next read to record the hash.
struct StateVersionBook {
    private var entries: [String: (version: Int, hash: Int?)] = [:]
    private(set) var lastApp: String?

    mutating func observe(_ key: String, outline: String) -> Int {
        if key.hasPrefix("app:") { lastApp = key }
        let hash = outline.hashValue
        var entry = entries[key] ?? (0, nil)
        if entry.version == 0 {
            entry.version = 1
            entry.hash = hash
        } else if entry.hash == nil {
            entry.hash = hash
        } else if entry.hash != hash {
            entry.version += 1
            entry.hash = hash
        }
        entries[key] = entry
        return entry.version
    }

    mutating func mutated(_ key: String) -> Int {
        if key.hasPrefix("app:") { lastApp = key }
        var entry = entries[key] ?? (0, nil)
        entry.version = entry.version == 0 ? 1 : entry.version + 1
        entry.hash = nil
        entries[key] = entry
        return entry.version
    }
}

func structuredResult(_ text: String, isError: Bool) -> [String: Any] {
    var out: [String: Any] = ["ok": !isError, "text": text]
    if isError {
        let code = DeskhandErrorCode(rawValue: errorCode(text)) ?? .failed
        out["error_code"] = code.rawValue
        out["retryable"] = code.retryable
    }
    return out
}

/// Gecko browsers often expose only a window title to accessibility when they
/// are not frontmost. That is not a page the desktop tools can edit.
func isGeckoBrowser(_ bundleIdentifier: String?) -> Bool {
    guard let id = bundleIdentifier?.lowercased() else { return false }
    return id == "app.zen-browser.zen"
        || id.contains("mozilla.firefox")
        || id.contains("librewolf")
        || id.contains("floorp")
}

func emptyAccessibilityTreeMessage(bundleIdentifier: String?, elementCount: Int) -> String? {
    guard elementCount == 0, isGeckoBrowser(bundleIdentifier) else { return nil }
    return "error: unsupported: this window has no accessibility elements; read and edit the page with the browser tools"
}

// MARK: - Outline lines

/// One element line of a get_app_state outline: `[e12] Button "Pause (k)" value="x"`.
struct OutlineElement: Equatable {
    let id: String?
    let role: String
    let label: String?
    let value: String?
}

func parseOutlineLine(_ raw: String) -> OutlineElement? {
    var rest = Substring(raw.trimmingCharacters(in: .whitespaces))
    guard !rest.isEmpty, !rest.hasPrefix("──"), !rest.hasPrefix("…") else { return nil }
    var id: String?
    if rest.hasPrefix("[e"), let close = rest.firstIndex(of: "]") {
        id = String(rest[rest.index(after: rest.startIndex)..<close])
        rest = rest[rest.index(after: close)...].drop(while: { $0 == " " })
    }
    let roleEnd = rest.firstIndex(of: " ") ?? rest.endIndex
    let role = String(rest[..<roleEnd])
    guard !role.isEmpty, role.first?.isLetter == true else { return nil }
    rest = rest[roleEnd...].drop(while: { $0 == " " })
    var label: String?
    var value: String?
    // value="…" is always the last quoted part; the label is what precedes it.
    if let valueRange = rest.range(of: " value=\"", options: .backwards) ?? (rest.hasPrefix("value=\"") ? rest.range(of: "value=\"") : nil) {
        let after = rest[valueRange.upperBound...]
        if let end = after.lastIndex(of: "\"") { value = String(after[..<end]) }
        rest = rest[..<valueRange.lowerBound]
    }
    if rest.hasPrefix("\""), let end = rest.lastIndex(of: "\""), end > rest.startIndex {
        label = String(rest[rest.index(after: rest.startIndex)..<end])
    }
    return OutlineElement(id: id, role: role, label: label, value: value)
}

// MARK: - Media state

struct MediaControlRef: Equatable {
    let id: String
    let label: String
}

struct MediaState: Equatable {
    var playing: Bool?
    var muted: Bool?
    var time: String?
    var duration: String?
    var volume: String?
    var playControl: MediaControlRef?
    var muteControl: MediaControlRef?

    func describe(app: String) -> String {
        func flag(_ value: Bool?, _ yes: String, _ no: String) -> String { value.map { $0 ? yes : no } ?? "unknown" }
        var lines = ["media in \(app): playback=\(flag(playing, "playing", "paused")) muted=\(flag(muted, "yes", "no")) "
            + "time=\(time ?? "unknown") duration=\(duration ?? "unknown") volume=\(volume ?? "unknown")"]
        var controls: [String] = []
        if let c = playControl { controls.append("play/pause [\(c.id)] \"\(c.label)\"") }
        if let c = muteControl { controls.append("mute [\(c.id)] \"\(c.label)\"") }
        lines.append(controls.isEmpty ? "controls: none found" : "controls: " + controls.joined(separator: ", "))
        return lines.joined(separator: "\n")
    }
}

/// Whether `label` starts with one of `words` as a whole word ("Pause (k)" yes, "Playlist" no).
func startsWithWord(_ label: String, _ words: [String]) -> String? {
    let lowered = label.lowercased().trimmingCharacters(in: .whitespaces)
    for word in words where lowered.hasPrefix(word) {
        let next = lowered.dropFirst(word.count).first
        if next == nil || !(next!.isLetter || next!.isNumber) { return word }
    }
    return nil
}

let timePattern = "\\d{1,2}(?::\\d{2}){1,2}"

func parseMediaState(_ outline: String) -> MediaState {
    var state = MediaState()
    var standaloneTimes: [String] = []
    let pair = try! NSRegularExpression(pattern: "(\(timePattern))\\s*(?:/|of)\\s*(\(timePattern))")
    let alone = try! NSRegularExpression(pattern: "^\(timePattern)$")
    for line in outline.split(separator: "\n", omittingEmptySubsequences: true) {
        guard let element = parseOutlineLine(String(line)) else { continue }
        if let id = element.id, let label = element.label {
            if state.playControl == nil, let word = startsWithWord(label, ["pause", "play"]) {
                state.playControl = MediaControlRef(id: id, label: label)
                state.playing = word == "pause"
            }
            if state.muteControl == nil, let word = startsWithWord(label, ["unmute", "mute"]) {
                state.muteControl = MediaControlRef(id: id, label: label)
                state.muted = word == "unmute"
            }
        }
        if state.volume == nil, element.role.contains("Slider"),
           element.label?.lowercased().contains("volume") == true, let value = element.value
        {
            state.volume = value
        }
        if state.time == nil {
            for text in [element.label, element.value].compactMap({ $0 }) {
                let range = NSRange(text.startIndex..., in: text)
                if let match = pair.firstMatch(in: text, range: range),
                   let t = Range(match.range(at: 1), in: text), let d = Range(match.range(at: 2), in: text)
                {
                    state.time = String(text[t])
                    state.duration = String(text[d])
                    break
                }
                let trimmed = text.trimmingCharacters(in: .whitespaces)
                if alone.firstMatch(in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed)) != nil {
                    standaloneTimes.append(trimmed)
                    break
                }
            }
        }
    }
    if state.time == nil, let first = standaloneTimes.first {
        state.time = first
        state.duration = standaloneTimes.count > 1 ? standaloneTimes[1] : nil
    }
    return state
}

enum MediaAction: String, CaseIterable {
    case play, pause, togglePlay = "toggle_play", mute, unmute, toggleMute = "toggle_mute"

    var isPlayback: Bool { [.play, .pause, .togglePlay].contains(self) }

    /// The playing (or muted) state the action asks for, given the current one;
    /// nil for a toggle whose current state is unknown.
    func wanted(_ current: Bool?) -> Bool? {
        switch self {
        case .play, .mute: return true
        case .pause, .unmute: return false
        case .togglePlay, .toggleMute: return current.map { !$0 }
        }
    }
}

// MARK: - open_resource

enum ResourceTarget: Equatable {
    case web(URL, host: String?)
    case file(URL)
}

func resolveResource(_ raw: String, home: String = NSHomeDirectory(),
                     exists: (String) -> Bool = { FileManager.default.fileExists(atPath: $0) }) -> Result<ResourceTarget, String> {
    let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !value.isEmpty else { return .failure("error: missing required argument 'resource'") }
    if let match = value.range(of: "^[A-Za-z][A-Za-z0-9+.-]*:", options: .regularExpression) {
        let scheme = value[match].dropLast().lowercased()
        // A Windows drive letter is a path, not a scheme.
        if scheme.count > 1 {
            guard ["http", "https", "mailto", "file"].contains(scheme) else {
                return .failure("error: invalid_arguments: unsupported URL scheme '\(scheme)' — open_resource opens http, https, mailto and file URLs")
            }
            guard let url = URL(string: value) else {
                return .failure("error: invalid_arguments: \(value) is not a valid URL")
            }
            if scheme == "file" {
                guard exists(url.path) else { return .failure("error: not_found: no file or folder at \(url.path)") }
                return .success(.file(url))
            }
            if scheme == "mailto" { return .success(.web(url, host: nil)) }
            // The host the policy checks must be the host a browser opens.
            // Browsers read "\\" as "/" and decode %-escapes in hosts, which
            // Foundation does not, so refuse anything they could read apart.
            guard let host = strictHost(value), !host.isEmpty else {
                return .failure(strictHost(value) == ""
                    ? "error: invalid_arguments: \(value) has no host"
                    : "error: invalid_arguments: \(value) is not a valid URL")
            }
            return .success(.web(url, host: host))
        }
    }
    var path = value
    if path == "~" { path = home } else if path.hasPrefix("~/") { path = home + path.dropFirst(1) }
    guard path.hasPrefix("/") else {
        return .failure("error: invalid_arguments: pass an absolute or ~ path, not a relative one")
    }
    guard exists(path) else { return .failure("error: not_found: no file or folder at \(path)") }
    return .success(.file(URL(fileURLWithPath: path)))
}

/// The host of an http(s) URL as a browser reads it, "" when it has none, or
/// nil when the URL could be read as pointing at another host. Same rule as
/// the Rust server's `url_host`.
func strictHost(_ value: String) -> String? {
    // The authority starts right after "scheme:", never at a later "://".
    guard let colon = value.firstIndex(of: ":") else { return nil }
    let afterScheme = value[value.index(after: colon)...]
    guard afterScheme.hasPrefix("//") else { return nil }
    let rest = afterScheme.dropFirst(2)
    let authority = rest.prefix { !"/?#\\".contains($0) }
    let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~!$&'()*+,;=:@[]%")
    guard !value.contains("\\"), authority.unicodeScalars.allSatisfy({ allowed.contains($0) }) else { return nil }
    let hostPort = authority.split(separator: "@", omittingEmptySubsequences: false).last.map(String.init) ?? ""
    guard !hostPort.contains("%") else { return nil }
    let host: Substring
    if hostPort.hasPrefix("[") {
        host = hostPort.dropFirst().prefix { $0 != "]" }
    } else {
        host = hostPort.prefix { $0 != ":" }
    }
    let normalized = host.trimmingCharacters(in: CharacterSet(charactersIn: ".")).lowercased()
    // Foundation opens the URL, so it must read the same host.
    let foundation = URL(string: value)?.host?.trimmingCharacters(in: CharacterSet(charactersIn: ".[]")).lowercased() ?? ""
    return foundation == normalized ? normalized : nil
}

// MARK: - Site rules

extension Policy {
    /// The rule for a host: a pattern matches the host and its subdomains, the
    /// longest matching pattern wins, and "*" is the default (otherwise allow).
    func siteRule(host: String) -> PolicyRule {
        if error != nil { return .block }
        let host = host.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "."))
        let matching = sites.filter { rule in
            rule.pattern != "*" && (host == rule.pattern || host.hasSuffix("." + rule.pattern))
        }
        if let best = matching.max(by: { $0.pattern.count < $1.pattern.count }) { return best.rule }
        return sites.first(where: { $0.pattern == "*" })?.rule ?? .allow
    }
}

// MARK: - wait_for_state / edit_text arguments

struct WaitPlan: Equatable {
    let query: String
    let appears: Bool
    let timeoutMs: Int
    let intervalMs: Int
}

func planWait(_ args: [String: Any]) -> Result<WaitPlan, String> {
    guard args["app"] is String else { return .failure("error: missing required argument 'app'") }
    let query = ((args["query"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    guard !query.isEmpty else { return .failure("error: missing required argument 'query'") }
    let condition = ((args["condition"] as? String) ?? "appears").lowercased()
    guard condition == "appears" || condition == "disappears" else {
        return .failure("error: invalid_arguments: condition must be appears or disappears")
    }
    let timeout = min(max((args["timeout_ms"] as? Int) ?? 5000, 100), 30_000)
    let interval = min(max((args["interval_ms"] as? Int) ?? 250, 50), 5000)
    return .success(WaitPlan(query: query, appears: condition == "appears", timeoutMs: timeout, intervalMs: interval))
}

/// Number of matches a filtered outline reports, from its `filter:` line.
func filteredMatchCount(_ outline: String) -> Int? {
    guard let range = outline.range(of: "filter: \"") else { return nil }
    let tail = outline[range.upperBound...]
    guard let dash = tail.range(of: "\" — ") else { return nil }
    let digits = tail[dash.upperBound...].prefix(while: { $0.isNumber })
    return Int(digits)
}

enum EditMode: String {
    case replace, append, clear

    var verb: String { self == .replace ? "replaced" : self == .append ? "appended to" : "cleared" }
}

func planEdit(_ args: [String: Any]) -> Result<(id: String, mode: EditMode, text: String, verify: Bool), String> {
    guard let id = args["element_id"] as? String, !id.isEmpty else {
        return .failure("error: missing required argument 'element_id'")
    }
    guard let mode = EditMode(rawValue: ((args["mode"] as? String) ?? "replace").lowercased()) else {
        return .failure("error: invalid_arguments: mode must be replace, append or clear")
    }
    let text: String
    if mode == .clear {
        text = ""
    } else {
        guard let given = args["text"] as? String else { return .failure("error: missing required argument 'text'") }
        text = given
    }
    return .success((id, mode, text, (args["verify"] as? Bool) ?? true))
}

func editTarget(_ mode: EditMode, current: String, text: String) -> String {
    switch mode {
    case .replace: return text
    case .append: return current + text
    case .clear: return ""
    }
}

// MARK: - outline text matching and excerpts

/// Line breaks as spaces, one scalar for one, so a query can span a break and
/// what is printed reads as one line.
func flattenLines(_ text: String) -> String {
    String(String.UnicodeScalarView(text.unicodeScalars.map { $0 == "\n" || $0 == "\r" ? " " : $0 }))
}

/// Where `query` first occurs in `text` (already flattened), ignoring case.
/// The range is taken in `text` itself, so it stays valid when case folding
/// changes a string's length ("İ", "ß"). get_app_state's filter and the
/// excerpt around a match both use this one rule.
func matchRange(_ text: String, _ query: String) -> Range<String.Index>? {
    let needle = flattenLines(query)
    guard !needle.isEmpty else { return nil }
    return text.range(of: needle, options: .caseInsensitive)
}

/// Whether `query` occurs in `text`, by the rule get_app_state's `query` uses.
func textMatches(_ text: String, _ query: String) -> Bool {
    matchRange(flattenLines(text), query) != nil
}

/// `text` shortened to about `limit` characters for an outline line. With a
/// query that matches past the first `limit` characters, the part shown is
/// centred on the match, with "…" on each cut end, so a long document's line
/// still contains what was searched for. Otherwise it is `truncate`.
func excerpt(_ text: String, around query: String?, limit: Int) -> String {
    // Most reads have no query: skip straight to the plain cut.
    guard let query, !query.isEmpty else { return truncate(text, limit) }
    let flat = flattenLines(text)
    guard flat.count > limit, let match = matchRange(flat, query) else { return truncate(text, limit) }
    let start = flat.distance(from: flat.startIndex, to: match.lowerBound)
    let length = flat.distance(from: match.lowerBound, to: match.upperBound)
    guard start + length > limit else { return truncate(text, limit) }
    let total = flat.count
    let width = max(limit, length)
    let from = max(0, min(start + length / 2 - width / 2, total - width))
    let lower = flat.index(flat.startIndex, offsetBy: from)
    let upper = flat.index(lower, offsetBy: width)
    return (from > 0 ? "…" : "") + String(flat[lower..<upper]) + (from + width < total ? "…" : "")
}

/// Whether an element is a password field. AppKit gives an NSSecureTextField
/// the role AXSecureTextField, but other toolkits (and web password inputs)
/// report AXTextField with the subrole AXSecureTextField, so both are checked.
func isSecureField(role: String, subrole: String?) -> Bool {
    role == "AXSecureTextField" || subrole == "AXSecureTextField"
}

/// Whether an element's role could not be read: nil, empty, or the
/// placeholder the tools use for a role an app did not answer with.
func isUnreadableRole(_ role: String?) -> Bool {
    guard let role else { return true }
    return role.isEmpty || role == "AXUnknown"
}

/// What type_text, set_value and edit_text do with a field before writing.
enum SecureInputDecision: Equatable {
    /// Not a password field (or the user opted in): write.
    case allow
    /// A password field: give it to the user to type into.
    case handBack
    /// Its role could not be read, so it may be a password field: refuse.
    case refuseUnconfirmed
}

/// Whether a field may be written into. A password field is handed to the
/// user; so is one the last snapshot listed as a password field
/// (`listedSecure`), whatever it reads as now. A field whose role cannot be
/// read is refused rather than assumed safe. `allowed` is
/// COMPUTER_USE_ALLOW_SECURE_FIELD_INPUT=1, which lets all of these through.
func secureInputDecision(role: String?, subrole: String?, listedSecure: Bool, allowed: Bool) -> SecureInputDecision {
    if allowed { return .allow }
    if listedSecure || isSecureField(role: role ?? "", subrole: subrole) { return .handBack }
    return isUnreadableRole(role) ? .refuseUnconfirmed : .allow
}

/// The same decision for the element that actually has keyboard focus in the
/// target app when type_text sends its keys: the element named by
/// element_id may not be where the keys land. An app that reports no focused
/// element leaves nothing to judge.
func focusedFieldDecision(focused: (role: String?, subrole: String?)?, allowed: Bool) -> SecureInputDecision {
    guard let focused else { return .allow }
    return secureInputDecision(role: focused.role, subrole: focused.subrole, listedSecure: false, allowed: allowed)
}

/// The refusal for a field whose role could not be read.
func unconfirmedSecureFieldRefusal(_ what: String) -> String {
    "error: could not confirm that \(what) is not a password field (its accessibility role could not be read), "
        + "so nothing was written; try again"
}

/// How edit_text shows a field's value in its result. A password field
/// (written only with COMPUTER_USE_ALLOW_SECURE_FIELD_INPUT=1) is never echoed.
func editTextShownValue(_ value: String, secure: Bool) -> String {
    secure ? "hidden (a password field)" : "\"\(truncate(value, 80))\""
}

// MARK: - read_text

/// read_text's arguments. Offsets and lengths count UTF-16 code units, the
/// unit of accessibility text ranges, which select_text's start and length
/// use too.
struct ReadTextPlan: Equatable {
    let id: String
    let offset: Int
    let maxChars: Int
}

let readTextDefaultChars = 20_000
let readTextMaxChars = 200_000

func planReadText(_ args: [String: Any]) -> Result<ReadTextPlan, String> {
    guard let id = args["element_id"] as? String, !id.isEmpty else {
        return .failure("error: missing required argument 'element_id'")
    }
    let offset: Int
    switch args["offset"] {
    case nil: offset = 0
    case let given as Int where given >= 0: offset = given
    default: return .failure("error: invalid_arguments: offset must be an integer of 0 or more")
    }
    let maxChars: Int
    switch args["max_chars"] {
    case nil: maxChars = readTextDefaultChars
    case let given as Int where (1...readTextMaxChars).contains(given): maxChars = given
    default: return .failure("error: invalid_arguments: max_chars must be an integer from 1 to \(readTextMaxChars)")
    }
    return .success(ReadTextPlan(id: id, offset: offset, maxChars: maxChars))
}

/// Where a page that starts at `offset` and may hold `maxChars` units ends,
/// in text of `total` units. It never ends between the two halves of a
/// surrogate pair: it stops before the pair, or takes the whole pair when the
/// page would otherwise be empty. `isLead` says whether a unit starts a pair.
func readTextPageEnd(offset: Int, maxChars: Int, total: Int, isLead: (Int) -> Bool) -> Int {
    let end = min(total, offset + maxChars)
    guard end < total, end > offset, isLead(end - 1) else { return end }
    return end - 1 > offset ? end - 1 : end + 1
}

/// A page read through AXStringForRange: `returned` is what the first
/// request (for up to `maxChars` units from `start`) answered. An app may
/// answer fewer units than asked for; the page then ends where the answer
/// does, so the offset to continue from never skips text. A page never ends
/// between the halves of a surrogate pair; when one unit was asked for at a
/// pair, `refetch(2)` reads the whole pair. Nil when this route gave nothing.
func readTextRangePage(
    start: Int, maxChars: Int, total: Int, returned: [UInt16], refetch: (Int) -> [UInt16]?
) -> (page: String, end: Int)? {
    let requested = min(total, start + maxChars) - start
    var units = Array(returned.prefix(max(0, requested)))
    guard !units.isEmpty else { return nil }
    if units.count < requested {
        if start + units.count < total, let last = units.last, UTF16.isLeadSurrogate(last) {
            guard units.count > 1 else { return nil }
            units.removeLast()
        }
        return (String(decoding: units, as: UTF16.self), start + units.count)
    }
    let end = readTextPageEnd(offset: start, maxChars: maxChars, total: total) {
        UTF16.isLeadSurrogate(units[$0 - start])
    }
    if end - start <= units.count {
        return (String(decoding: units[..<(end - start)], as: UTF16.self), end)
    }
    guard let whole = refetch(end - start), whole.count == end - start else { return nil }
    return (String(decoding: whole, as: UTF16.self), end)
}

/// read_text's answer: a header naming the element and its length, the
/// page, and how to read on when the page stops before the end.
func readTextReport(id: String, role: String, total: Int, offset: Int, page: String, end: Int) -> String {
    var out = "\(id) \(role.replacingOccurrences(of: "AX", with: "")): \(total) characters"
    if total == 0 { return out }
    if offset >= total { return out + "\n\n(offset \(offset) is past the end of the text)" }
    out += "\n\n" + page
    if end < total {
        out += "\n\n… truncated: showing characters \(offset)–\(end) of \(total); continue with offset=\(end)"
    }
    return out
}

/// read_text over a value already in hand (an element's AXValue).
func readTextFromValue(id: String, role: String, value: String, _ plan: ReadTextPlan) -> String {
    let units = Array(value.utf16)
    let total = units.count
    let start = min(plan.offset, total)
    let end = readTextPageEnd(offset: start, maxChars: plan.maxChars, total: total) {
        UTF16.isLeadSurrogate(units[$0])
    }
    let page = String(decoding: units[start..<end], as: UTF16.self)
    return readTextReport(id: id, role: role, total: total, offset: plan.offset, page: page, end: end)
}

/// read_text never reads a password field, whatever
/// COMPUTER_USE_ALLOW_SECURE_FIELD_INPUT says: that flag is about typing. A
/// field the last snapshot listed as one counts, and so does a field whose
/// role cannot be read.
func readTextRefusal(id: String, role: String?, subrole: String?, listedSecure: Bool) -> String? {
    if listedSecure || isSecureField(role: role ?? "", subrole: subrole) {
        return "error: unsupported: \(id) is a password field, and read_text never reads one"
    }
    guard isUnreadableRole(role) else { return nil }
    return "error: could not confirm that \(id) is not a password field (its accessibility role could not be read), "
        + "so it was not read; try again"
}
