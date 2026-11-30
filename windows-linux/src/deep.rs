//! Pure parts of the deep tools (see docs/deep-tools.md): no accessibility or
//! window server calls, so the unit tests below can exercise every edge. The
//! macOS server implements the same rules in macos/Sources/DeepLogic.swift.
//!
//! Messages here carry no `error: ` prefix; `call_tool` adds it, as it does to
//! every other `DesktopError`.

use serde_json::{Value, json};

// ------------------------------------------------------------ structured results

/// The machine-readable failure class of an error text. First match wins; the
/// order is part of the contract shared with the macOS server.
pub fn error_code(text: &str) -> &'static str {
    // A text that names its own code (`error: not_found: …`) gets that code.
    if let Some(rest) = text.strip_prefix("error: ")
        && let Some((named, _)) = rest.split_once(':')
        && let Some(code) = ERROR_CODES.iter().find(|code| **code == named)
    {
        return code;
    }
    const RULES: [(&str, &[&str]); 9] = [
        ("foreground_required", &["foreground_required"]),
        ("verification_failed", &["verification_failed"]),
        ("timeout", &["error: timeout"]),
        ("permission_denied", &["permission is not granted"]),
        (
            "policy_blocked",
            &["Computer Use policy", "declined to let the agent"],
        ),
        (
            "stale_element",
            &[
                "unknown element_id",
                "no longer exists",
                "changed since get_app_state",
            ],
        ),
        (
            "not_found",
            &[
                "no running app matching",
                "not_found",
                "no installed app matching",
            ],
        ),
        ("unsupported", &["unsupported"]),
        (
            "invalid_arguments",
            &[
                "missing required argument",
                "invalid_arguments",
                " must be ",
            ],
        ),
    ];
    RULES
        .iter()
        .find(|(_, needles)| needles.iter().any(|needle| text.contains(needle)))
        .map_or("failed", |(code, _)| code)
}

const ERROR_CODES: [&str; 14] = [
    "foreground_required",
    "verification_failed",
    "timeout",
    "permission_denied",
    "policy_blocked",
    "stale_element",
    "not_found",
    "unsupported",
    "invalid_arguments",
    "browser_disconnected",
    "cancelled",
    "shutting_down",
    "conflict",
    "failed",
];

pub fn error_is_retryable(code: &str) -> bool {
    matches!(
        code,
        "timeout" | "stale_element" | "browser_disconnected" | "conflict" | "failed"
    )
}

/// The `structuredContent` of a text result.
pub fn structured_result(text: &str, is_error: bool) -> Value {
    let mut out = json!({ "ok": !is_error, "text": text });
    if is_error {
        let code = error_code(text);
        out["error_code"] = json!(code);
        out["retryable"] = json!(error_is_retryable(code));
    }
    out
}

// ------------------------------------------------------------ outline lines

/// One element line of a get_app_state outline: `[e12] Button "Pause (k)"`,
/// with its value as `value="x"` (macOS) or ` = "x"` (Windows).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutlineElement {
    pub id: Option<String>,
    pub role: String,
    pub label: Option<String>,
    pub value: Option<String>,
}

pub fn parse_outline_line(raw: &str) -> Option<OutlineElement> {
    let mut rest = raw.trim();
    if rest.is_empty() || rest.starts_with("──") || rest.starts_with('…') {
        return None;
    }
    let mut id = None;
    if rest.starts_with("[e")
        && let Some(close) = rest.find(']')
    {
        id = Some(rest[1..close].to_string());
        rest = rest[close + 1..].trim_start_matches(' ');
    }
    let role_end = rest.find(' ').unwrap_or(rest.len());
    let role = &rest[..role_end];
    if !role.chars().next().is_some_and(char::is_alphabetic) {
        return None;
    }
    rest = rest[role_end..].trim_start_matches(' ');
    // The value is always the last quoted part; the label is what precedes it.
    let mut value = None;
    let marker = [" value=\"", " = \""]
        .iter()
        .filter_map(|marker| rest.rfind(marker).map(|at| (at, at + marker.len())))
        .max()
        .or_else(|| {
            ["value=\"", "= \""]
                .iter()
                .find(|marker| rest.starts_with(**marker))
                .map(|marker| (0, marker.len()))
        });
    if let Some((start, after)) = marker {
        if let Some(end) = rest[after..].rfind('"') {
            value = Some(rest[after..after + end].to_string());
        }
        rest = &rest[..start];
    }
    let label = match (rest.starts_with('"'), rest.rfind('"')) {
        (true, Some(end)) if end > 0 => Some(rest[1..end].to_string()),
        _ => None,
    };
    Some(OutlineElement {
        id,
        role: role.to_string(),
        label,
        value,
    })
}

// ------------------------------------------------------------ media state

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MediaControlRef {
    pub id: String,
    pub label: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MediaState {
    pub playing: Option<bool>,
    pub muted: Option<bool>,
    pub time: Option<String>,
    pub duration: Option<String>,
    pub volume: Option<String>,
    pub play_control: Option<MediaControlRef>,
    pub mute_control: Option<MediaControlRef>,
}

impl MediaState {
    /// The `media in …` line alone.
    pub fn state_line(&self, app: &str) -> String {
        let flag = |value: Option<bool>, yes: &str, no: &str| match value {
            Some(true) => yes.to_string(),
            Some(false) => no.to_string(),
            None => "unknown".to_string(),
        };
        let field = |value: &Option<String>| value.clone().unwrap_or_else(|| "unknown".to_string());
        format!(
            "media in {app}: playback={} muted={} time={} duration={} volume={}",
            flag(self.playing, "playing", "paused"),
            flag(self.muted, "yes", "no"),
            field(&self.time),
            field(&self.duration),
            field(&self.volume)
        )
    }

    pub fn describe(&self, app: &str) -> String {
        let mut controls = Vec::new();
        if let Some(control) = &self.play_control {
            controls.push(format!("play/pause [{}] \"{}\"", control.id, control.label));
        }
        if let Some(control) = &self.mute_control {
            controls.push(format!("mute [{}] \"{}\"", control.id, control.label));
        }
        let controls = if controls.is_empty() {
            "controls: none found".to_string()
        } else {
            format!("controls: {}", controls.join(", "))
        };
        format!("{}\n{controls}", self.state_line(app))
    }
}

/// Which of `words` `label` starts with as a whole word ("Pause (k)" yes,
/// "Playlist" no). `words` are lowercase.
pub fn starts_with_word(label: &str, words: &[&'static str]) -> Option<&'static str> {
    let lowered = label.trim().to_lowercase();
    words.iter().copied().find(|word| {
        lowered
            .strip_prefix(word)
            .is_some_and(|tail| !tail.chars().next().is_some_and(char::is_alphanumeric))
    })
}

/// The end of a time (`H:MM` or `H:MM:SS`, one or two leading digits)
/// starting at byte `at`, if one does.
fn time_at(text: &[u8], at: usize) -> Option<usize> {
    let digit = |index: usize| text.get(index).is_some_and(u8::is_ascii_digit);
    if !digit(at) {
        return None;
    }
    let mut end = if digit(at + 1) { at + 2 } else { at + 1 };
    let group = |from: usize| {
        (text.get(from) == Some(&b':') && digit(from + 1) && digit(from + 2)).then_some(from + 3)
    };
    end = group(end)?;
    if let Some(next) = group(end) {
        end = next;
    }
    Some(end)
}

/// The first `time (/|of) time` in `text`.
fn time_pair(text: &str) -> Option<(String, String)> {
    let bytes = text.as_bytes();
    let skip_spaces = |mut index: usize| {
        while bytes.get(index).is_some_and(u8::is_ascii_whitespace) {
            index += 1;
        }
        index
    };
    for start in 0..bytes.len() {
        let Some(first_end) = time_at(bytes, start) else {
            continue;
        };
        let separator = skip_spaces(first_end);
        let after = if bytes.get(separator) == Some(&b'/') {
            separator + 1
        } else if bytes[separator..].starts_with(b"of") {
            separator + 2
        } else {
            continue;
        };
        let second = skip_spaces(after);
        if let Some(second_end) = time_at(bytes, second) {
            return Some((
                text[start..first_end].to_string(),
                text[second..second_end].to_string(),
            ));
        }
    }
    None
}

fn is_standalone_time(text: &str) -> bool {
    time_at(text.as_bytes(), 0) == Some(text.len())
}

pub fn parse_media_state(outline: &str) -> MediaState {
    let mut state = MediaState::default();
    let mut standalone: Vec<String> = Vec::new();
    for element in outline.lines().filter_map(parse_outline_line) {
        if let (Some(id), Some(label)) = (&element.id, &element.label) {
            if state.play_control.is_none()
                && let Some(word) = starts_with_word(label, &["pause", "play"])
            {
                state.play_control = Some(MediaControlRef {
                    id: id.clone(),
                    label: label.clone(),
                });
                state.playing = Some(word == "pause");
            }
            if state.mute_control.is_none()
                && let Some(word) = starts_with_word(label, &["unmute", "mute"])
            {
                state.mute_control = Some(MediaControlRef {
                    id: id.clone(),
                    label: label.clone(),
                });
                state.muted = Some(word == "unmute");
            }
        }
        if state.volume.is_none()
            && element.role.contains("Slider")
            && element
                .label
                .as_deref()
                .is_some_and(|label| label.to_lowercase().contains("volume"))
            && let Some(value) = &element.value
        {
            state.volume = Some(value.clone());
        }
        if state.time.is_none() {
            for text in [&element.label, &element.value].into_iter().flatten() {
                if let Some((time, duration)) = time_pair(text) {
                    state.time = Some(time);
                    state.duration = Some(duration);
                    break;
                }
                let trimmed = text.trim();
                if is_standalone_time(trimmed) {
                    standalone.push(trimmed.to_string());
                    break;
                }
            }
        }
    }
    if state.time.is_none()
        && let Some(first) = standalone.first()
    {
        state.time = Some(first.clone());
        state.duration = standalone.get(1).cloned();
    }
    state
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaAction {
    Play,
    Pause,
    TogglePlay,
    Mute,
    Unmute,
    ToggleMute,
}

impl MediaAction {
    pub fn parse(raw: Option<&str>) -> Result<Self, String> {
        let Some(raw) = raw else {
            return Err("missing required argument 'action'".to_string());
        };
        Ok(match raw.trim().to_lowercase().as_str() {
            "play" => Self::Play,
            "pause" => Self::Pause,
            "toggle_play" => Self::TogglePlay,
            "mute" => Self::Mute,
            "unmute" => Self::Unmute,
            "toggle_mute" => Self::ToggleMute,
            _ => {
                return Err(
                    "invalid_arguments: action must be play, pause, toggle_play, mute, unmute or toggle_mute".to_string(),
                );
            }
        })
    }

    pub fn is_playback(self) -> bool {
        matches!(self, Self::Play | Self::Pause | Self::TogglePlay)
    }

    /// The playing (or muted) state the action asks for, given the current
    /// one; `None` for a toggle whose current state is unknown.
    pub fn wanted(self, current: Option<bool>) -> Option<bool> {
        match self {
            Self::Play | Self::Mute => Some(true),
            Self::Pause | Self::Unmute => Some(false),
            Self::TogglePlay | Self::ToggleMute => current.map(|value| !value),
        }
    }

    /// The word for a state of this action's kind: playing/paused or muted/unmuted.
    pub fn state_word(self, on: bool) -> &'static str {
        match (self.is_playback(), on) {
            (true, true) => "playing",
            (true, false) => "paused",
            (false, true) => "muted",
            (false, false) => "unmuted",
        }
    }
}

// ------------------------------------------------------------ open_resource

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResourceTarget {
    /// An http(s) or mailto URL; `host` is set for http(s).
    Web { url: String, host: Option<String> },
    /// An existing local file or folder.
    File { path: String },
}

impl ResourceTarget {
    /// What to hand the OS opener.
    pub fn argument(&self) -> &str {
        match self {
            Self::Web { url, .. } => url,
            Self::File { path } => path,
        }
    }
}

/// `^[A-Za-z][A-Za-z0-9+.-]*:` — the scheme, lowercased, without the colon.
fn url_scheme(value: &str) -> Option<String> {
    let colon = value.find(':')?;
    let scheme = &value[..colon];
    let mut chars = scheme.chars();
    let first = chars.next()?;
    (first.is_ascii_alphabetic()
        && chars.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '+' | '.' | '-')))
    .then(|| scheme.to_ascii_lowercase())
}

/// The host of `//authority/...` after a scheme, without userinfo or port.
/// `Err` when the authority holds characters RFC 3986 does not allow there:
/// browsers read `\` as `/` and decode `%` in hosts, so the host checked
/// against the site policy could differ from the one actually opened.
fn url_host(after_scheme: &str) -> Result<Option<String>, ()> {
    let Some(authority) = after_scheme.strip_prefix("//") else {
        return Ok(None);
    };
    let authority = &authority[..authority
        .find(['/', '?', '#', '\\'])
        .unwrap_or(authority.len())];
    let allowed = |ch: char| ch.is_ascii_alphanumeric() || "-._~!$&'()*+,;=:@[]%".contains(ch);
    if after_scheme.contains('\\') || !authority.chars().all(allowed) {
        return Err(());
    }
    let host_port = authority.rsplit('@').next().unwrap_or(authority);
    if host_port.contains('%') {
        return Err(());
    }
    let host = if let Some(bracketed) = host_port.strip_prefix('[') {
        bracketed.split(']').next().unwrap_or_default()
    } else {
        host_port.split(':').next().unwrap_or_default()
    };
    let host = host.trim_matches('.').to_lowercase();
    Ok((!host.is_empty()).then_some(host))
}

fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        let hex = |at: usize| bytes.get(at).and_then(|byte| (*byte as char).to_digit(16));
        if bytes[index] == b'%'
            && let (Some(high), Some(low)) = (hex(index + 1), hex(index + 2))
        {
            out.push((high * 16 + low) as u8);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// A POSIX absolute path, a UNC path, or a Windows drive path.
fn is_absolute_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    path.starts_with('/')
        || path.starts_with("\\\\")
        || (bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && matches!(bytes[2], b'\\' | b'/'))
}

/// The local path a `file:` URL names: `file:///x`, `file://localhost/x`,
/// `file:/x`; `/C:/x` becomes `C:/x`.
fn file_url_path(after_scheme: &str) -> String {
    let path = match after_scheme.strip_prefix("//") {
        Some(rest) => {
            let slash = rest.find('/').unwrap_or(rest.len());
            &rest[slash..]
        }
        None => after_scheme,
    };
    let path = &path[..path.find(['?', '#']).unwrap_or(path.len())];
    let path = percent_decode(path);
    let bytes = path.as_bytes();
    if bytes.len() >= 3 && bytes[0] == b'/' && bytes[1].is_ascii_alphabetic() && bytes[2] == b':' {
        path[1..].to_string()
    } else {
        path
    }
}

/// Classify and check `open_resource`'s argument. `home` expands `~`;
/// `exists` says whether a path names a file or folder.
pub fn resolve_resource(
    raw: &str,
    home: &str,
    exists: impl Fn(&str) -> bool,
) -> Result<ResourceTarget, String> {
    let value = raw.trim();
    if value.is_empty() {
        return Err("missing required argument 'resource'".to_string());
    }
    // A Windows drive letter is a path, not a scheme.
    if let Some(scheme) = url_scheme(value).filter(|scheme| scheme.len() > 1) {
        if !matches!(scheme.as_str(), "http" | "https" | "mailto" | "file") {
            return Err(format!(
                "invalid_arguments: unsupported URL scheme '{scheme}' — open_resource opens http, https, mailto and file URLs"
            ));
        }
        if value
            .chars()
            .any(|ch| ch.is_whitespace() || ch.is_control())
        {
            return Err(format!("invalid_arguments: {value} is not a valid URL"));
        }
        let after = &value[scheme.len() + 1..];
        return match scheme.as_str() {
            "file" => {
                let path = file_url_path(after);
                if exists(&path) {
                    Ok(ResourceTarget::File { path })
                } else {
                    Err(format!("not_found: no file or folder at {path}"))
                }
            }
            "mailto" => Ok(ResourceTarget::Web {
                url: value.to_string(),
                host: None,
            }),
            _ => match url_host(after) {
                Ok(Some(host)) => Ok(ResourceTarget::Web {
                    url: value.to_string(),
                    host: Some(host),
                }),
                Ok(None) => Err(format!("invalid_arguments: {value} has no host")),
                Err(()) => Err(format!("invalid_arguments: {value} is not a valid URL")),
            },
        };
    }
    let path = if value == "~" {
        home.to_string()
    } else if let Some(rest) = value
        .strip_prefix("~/")
        .or_else(|| value.strip_prefix("~\\"))
    {
        format!("{}/{rest}", home.trim_end_matches(['/', '\\']))
    } else {
        value.to_string()
    };
    if !is_absolute_path(&path) {
        return Err(
            "invalid_arguments: pass an absolute or ~ path, not a relative one".to_string(),
        );
    }
    if !exists(&path) {
        return Err(format!("not_found: no file or folder at {path}"));
    }
    Ok(ResourceTarget::File { path })
}

// ------------------------------------------------------------ wait_for_state / edit_text

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WaitPlan {
    pub query: String,
    pub appears: bool,
    pub timeout_ms: u64,
    pub interval_ms: u64,
}

fn clamped_ms(args: &Value, key: &str, default: f64, low: f64, high: f64) -> u64 {
    args.get(key)
        .and_then(Value::as_f64)
        .unwrap_or(default)
        .clamp(low, high) as u64
}

pub fn plan_wait(args: &Value) -> Result<WaitPlan, String> {
    if !args.get("app").is_some_and(Value::is_string) {
        return Err("missing required argument 'app'".to_string());
    }
    let query = args
        .get("query")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim();
    if query.is_empty() {
        return Err("missing required argument 'query'".to_string());
    }
    let condition = args
        .get("condition")
        .and_then(Value::as_str)
        .unwrap_or("appears")
        .to_lowercase();
    if condition != "appears" && condition != "disappears" {
        return Err("invalid_arguments: condition must be appears or disappears".to_string());
    }
    Ok(WaitPlan {
        query: query.to_string(),
        appears: condition == "appears",
        timeout_ms: clamped_ms(args, "timeout_ms", 5000.0, 100.0, 30_000.0),
        interval_ms: clamped_ms(args, "interval_ms", 250.0, 50.0, 5000.0),
    })
}

/// Number of matches a filtered outline reports, from its `filter:` line.
pub fn filtered_match_count(outline: &str) -> Option<usize> {
    let tail = &outline[outline.find("filter: \"")? + "filter: \"".len()..];
    let tail = &tail[tail.find("\" — ")? + "\" — ".len()..];
    let digits: String = tail.chars().take_while(char::is_ascii_digit).collect();
    digits.parse().ok()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EditMode {
    Replace,
    Append,
    Clear,
}

impl EditMode {
    pub fn verb(self) -> &'static str {
        match self {
            Self::Replace => "replaced",
            Self::Append => "appended to",
            Self::Clear => "cleared",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EditPlan {
    pub id: String,
    pub mode: EditMode,
    pub text: String,
    /// When false the write is reported without a read-back.
    pub verify: bool,
}

pub fn plan_edit(args: &Value) -> Result<EditPlan, String> {
    let id = args
        .get("element_id")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if id.is_empty() {
        return Err("missing required argument 'element_id'".to_string());
    }
    let mode = match args
        .get("mode")
        .and_then(Value::as_str)
        .unwrap_or("replace")
        .to_lowercase()
        .as_str()
    {
        "replace" => EditMode::Replace,
        "append" => EditMode::Append,
        "clear" => EditMode::Clear,
        _ => return Err("invalid_arguments: mode must be replace, append or clear".to_string()),
    };
    let text = match mode {
        EditMode::Clear => String::new(),
        _ => args
            .get("text")
            .and_then(Value::as_str)
            .ok_or_else(|| "missing required argument 'text'".to_string())?
            .to_string(),
    };
    let verify = match args.get("verify") {
        Some(Value::Bool(value)) => *value,
        Some(_) => return Err("invalid_arguments: verify must be a boolean".to_string()),
        None => true,
    };
    Ok(EditPlan {
        id: id.to_string(),
        mode,
        text,
        verify,
    })
}

// ------------------------------------------------------------ windows

/// Check manage_window's arguments; the window index on success.
pub fn plan_manage_window(args: &Value) -> Result<usize, String> {
    if !args.get("app").is_some_and(Value::is_string) {
        return Err("missing required argument 'app'".to_string());
    }
    let Some(action) = args.get("action").and_then(Value::as_str) else {
        return Err("missing required argument 'action'".to_string());
    };
    let number = |key: &str| {
        args.get(key)
            .and_then(Value::as_f64)
            .filter(|value| value.is_finite())
    };
    match action {
        "minimize" | "restore" | "close" => {}
        "move" => {
            if number("x").is_none() || number("y").is_none() {
                return Err("invalid_arguments: move needs finite x and y".to_string());
            }
        }
        "resize" => {
            let positive = |key: &str| number(key).is_some_and(|value| value > 0.0);
            if !positive("width") || !positive("height") {
                return Err(
                    "invalid_arguments: resize needs finite positive width and height".to_string(),
                );
            }
        }
        _ => {
            return Err(
                "invalid_arguments: action must be minimize, restore, move, resize or close"
                    .to_string(),
            );
        }
    }
    match args.get("window") {
        None | Some(Value::Null) => Ok(0),
        Some(value) => value.as_u64().map(|index| index as usize).ok_or_else(|| {
            "invalid_arguments: window must be an index from list_windows (0 or more)".to_string()
        }),
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct WindowLine {
    pub title: String,
    pub x: i64,
    pub y: i64,
    pub width: u64,
    pub height: u64,
    pub minimized: bool,
    pub main: bool,
    pub focused: bool,
}

/// `window 0: "Google Forms" at (0, 25) size 1440×875 main focused`
pub fn format_window_line(index: usize, window: &WindowLine) -> String {
    let mut line = format!(
        "window {index}: \"{}\" at ({}, {}) size {}×{}",
        window.title, window.x, window.y, window.width, window.height
    );
    for (on, flag) in [
        (window.minimized, "minimized"),
        (window.main, "main"),
        (window.focused, "focused"),
    ] {
        if on {
            line.push(' ');
            line.push_str(flag);
        }
    }
    line
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn error_codes_follow_the_documented_rules() {
        let cases = [
            (
                "error: foreground_required: background-only mode refused",
                "foreground_required",
            ),
            (
                "error: verification_failed: e3 holds \"a\"",
                "verification_failed",
            ),
            ("error: timeout: \"Done\" did not appear", "timeout"),
            (
                "error: Accessibility permission is not granted",
                "permission_denied",
            ),
            (
                "error: Messages is blocked by the user's Computer Use policy — do not",
                "policy_blocked",
            ),
            (
                "error: the user declined to let the agent use Notes",
                "policy_blocked",
            ),
            ("error: unknown element_id e9", "stale_element"),
            ("error: e4 no longer exists — read again", "stale_element"),
            ("error: e4 changed since get_app_state", "stale_element"),
            ("error: no running app matching 'Zen'", "not_found"),
            ("error: not_found: no file or folder at /x", "not_found"),
            ("error: no installed app matching 'Zen'", "not_found"),
            (
                "error: unsupported: manage_window is implemented on macOS only so far",
                "unsupported",
            ),
            (
                "error: missing required argument 'app'",
                "invalid_arguments",
            ),
            (
                "error: invalid_arguments: mode must be replace, append or clear",
                "invalid_arguments",
            ),
            (
                "error: seconds must be a positive number",
                "invalid_arguments",
            ),
            ("error: something odd happened", "failed"),
        ];
        for (text, code) in cases {
            assert_eq!(error_code(text), code, "{text}");
        }
    }

    #[test]
    fn error_code_rules_apply_in_order() {
        assert_eq!(
            error_code("error: not_found: window 3 is out of range"),
            "not_found"
        );
        assert_eq!(
            error_code("error: cannot type: the window is gone"),
            "failed"
        );
        // Earlier rules win when a text matches several.
        assert_eq!(
            error_code("foreground_required: … timeout must be"),
            "foreground_required"
        );
        assert_eq!(
            error_code("verification_failed: not_found"),
            "verification_failed"
        );
        assert_eq!(error_code("error: timeout: unsupported"), "timeout");
        assert_eq!(
            error_code("permission is not granted by Computer Use policy"),
            "permission_denied"
        );
        assert_eq!(
            error_code("Computer Use policy: no longer exists"),
            "policy_blocked"
        );
        assert_eq!(error_code("no longer exists — not_found"), "stale_element");
        assert_eq!(error_code("not_found: unsupported"), "not_found");
        assert_eq!(error_code("unsupported: x must be y"), "unsupported");
        // A text that names its code gets it, ahead of the rules.
        assert_eq!(
            error_code(
                "error: invalid_arguments: unsupported URL scheme 'javascript' — open_resource opens http"
            ),
            "invalid_arguments"
        );
        // `timeout` needs the error prefix; a bare word is not a timeout.
        assert_eq!(
            error_code("timeout_ms must be a number"),
            "invalid_arguments"
        );
    }

    #[test]
    fn structured_results_carry_a_code_only_on_error() {
        assert_eq!(
            structured_result("done", false),
            json!({ "ok": true, "text": "done" })
        );
        assert_eq!(
            structured_result("error: e4 no longer exists", true),
            json!({
                "ok": false,
                "error_code": "stale_element",
                "retryable": true,
                "text": "error: e4 no longer exists"
            })
        );
    }

    #[test]
    fn retryability_is_stable() {
        for code in [
            "timeout",
            "stale_element",
            "browser_disconnected",
            "conflict",
            "failed",
        ] {
            assert!(error_is_retryable(code), "{code}");
        }
        for code in [
            "foreground_required",
            "verification_failed",
            "permission_denied",
            "policy_blocked",
            "not_found",
            "unsupported",
            "invalid_arguments",
            "cancelled",
            "shutting_down",
        ] {
            assert!(!error_is_retryable(code), "{code}");
        }
    }

    #[test]
    fn outline_lines_parse_in_every_platform_shape() {
        let mac = parse_outline_line("    [e12] Button \"Pause (k)\" value=\"x\"").unwrap();
        assert_eq!(mac.id.as_deref(), Some("e12"));
        assert_eq!(mac.role, "Button");
        assert_eq!(mac.label.as_deref(), Some("Pause (k)"));
        assert_eq!(mac.value.as_deref(), Some("x"));

        let windows = parse_outline_line("  [e3] Slider \"Volume\" = \"40\" (disabled)").unwrap();
        assert_eq!(
            (windows.label.as_deref(), windows.value.as_deref()),
            (Some("Volume"), Some("40"))
        );

        let unnamed = parse_outline_line("[e4] Slider = \"7\"").unwrap();
        assert_eq!((unnamed.label, unnamed.value.as_deref()), (None, Some("7")));

        let linux = parse_outline_line("  [e5] PushButton \"Play\" @(10,20)").unwrap();
        assert_eq!(linux.label.as_deref(), Some("Play"));

        let text = parse_outline_line("      StaticText \"3:52\"").unwrap();
        assert_eq!((text.id, text.label.as_deref()), (None, Some("3:52")));

        assert!(parse_outline_line("── window 0: \"Main\"").is_none());
        assert!(parse_outline_line("… 12 off-screen elements skipped").is_none());
        assert!(parse_outline_line("").is_none());
        assert!(parse_outline_line("[e1] \"no role\"").is_none());
    }

    fn outline(lines: &[&str]) -> String {
        format!(
            "App (pid 1)\n\n── window 0: \"Video\"\n{}",
            lines.join("\n")
        )
    }

    #[test]
    fn media_controls_are_read_from_their_labels() {
        let state = parse_media_state(&outline(&[
            "  [e1] Button \"Playlist\"",
            "  [e2] Button \"Pause (k)\"",
            "  [e3] Button \"Unmute (m)\"",
            "  [e4] Button \"Play next\"",
        ]));
        assert_eq!(state.playing, Some(true));
        assert_eq!(
            state.play_control,
            Some(MediaControlRef {
                id: "e2".into(),
                label: "Pause (k)".into()
            })
        );
        assert_eq!(state.muted, Some(true));
        assert_eq!(
            state.mute_control.as_ref().map(|c| c.id.as_str()),
            Some("e3")
        );

        let paused = parse_media_state(&outline(&[
            "  [e1] Button \"Play (k)\"",
            "  [e2] Button \"Mute (m)\"",
        ]));
        assert_eq!((paused.playing, paused.muted), (Some(false), Some(false)));
    }

    #[test]
    fn words_must_stand_alone() {
        assert_eq!(starts_with_word("Playlist", &["pause", "play"]), None);
        assert_eq!(starts_with_word("Playback speed", &["pause", "play"]), None);
        assert_eq!(starts_with_word("Muted words", &["unmute", "mute"]), None);
        assert_eq!(starts_with_word("  PLAY", &["pause", "play"]), Some("play"));
        assert_eq!(
            starts_with_word("Unmute (m)", &["unmute", "mute"]),
            Some("unmute")
        );
    }

    #[test]
    fn a_control_needs_an_id_to_count() {
        let state = parse_media_state(&outline(&["  StaticText \"Pause\""]));
        assert_eq!((state.playing, state.play_control), (None, None));
    }

    #[test]
    fn times_come_from_a_pair_in_a_label_or_value() {
        let slash = parse_media_state(&outline(&["  StaticText \"3:52 / 10:34\""]));
        assert_eq!(
            (slash.time.as_deref(), slash.duration.as_deref()),
            (Some("3:52"), Some("10:34"))
        );

        let of = parse_media_state(&outline(&[
            "  [e9] Slider \"Seek\" value=\"3:52 of 10:34\"",
        ]));
        assert_eq!(
            (of.time.as_deref(), of.duration.as_deref()),
            (Some("3:52"), Some("10:34"))
        );

        let long = parse_media_state(&outline(&[
            "  StaticText \"elapsed 1:02:03/2:00:00 total\"",
        ]));
        assert_eq!(
            (long.time.as_deref(), long.duration.as_deref()),
            (Some("1:02:03"), Some("2:00:00"))
        );
    }

    #[test]
    fn standalone_times_fill_in_when_no_pair_exists() {
        let state = parse_media_state(&outline(&[
            "  StaticText \"0:41\"",
            "  StaticText \"Title\"",
            "  StaticText \"4:05\"",
        ]));
        assert_eq!(
            (state.time.as_deref(), state.duration.as_deref()),
            (Some("0:41"), Some("4:05"))
        );

        let one = parse_media_state(&outline(&["  StaticText \"0:41\""]));
        assert_eq!((one.time.as_deref(), one.duration), (Some("0:41"), None));

        // A pair anywhere beats standalone times seen earlier.
        let pair = parse_media_state(&outline(&[
            "  StaticText \"0:41\"",
            "  StaticText \"1:00 / 2:00\"",
        ]));
        assert_eq!(
            (pair.time.as_deref(), pair.duration.as_deref()),
            (Some("1:00"), Some("2:00"))
        );

        let not_times = parse_media_state(&outline(&[
            "  StaticText \"12:5\"",
            "  StaticText \"at 3:52\"",
        ]));
        assert_eq!(not_times.time, None);
    }

    #[test]
    fn volume_comes_from_a_volume_slider() {
        let state = parse_media_state(&outline(&[
            "  [e1] Slider \"Seek\" value=\"12\"",
            "  [e2] Slider \"Volume\" value=\"80%\"",
        ]));
        assert_eq!(state.volume.as_deref(), Some("80%"));
        let windows = parse_media_state(&outline(&["  [e2] Slider \"Volume\" = \"0.5\""]));
        assert_eq!(windows.volume.as_deref(), Some("0.5"));
        let button = parse_media_state(&outline(&["  [e2] Button \"Volume\" value=\"80%\""]));
        assert_eq!(button.volume, None);
    }

    #[test]
    fn a_player_without_controls_is_all_unknown() {
        let state = parse_media_state(&outline(&["  [e1] Button \"Save\""]));
        assert_eq!(state, MediaState::default());
        assert_eq!(
            state.describe("Notes"),
            "media in Notes: playback=unknown muted=unknown time=unknown duration=unknown volume=unknown\ncontrols: none found"
        );
    }

    #[test]
    fn media_state_text_names_the_controls() {
        let state = parse_media_state(&outline(&[
            "  [e2] Button \"Pause (k)\"",
            "  [e3] Button \"Mute (m)\"",
            "  StaticText \"3:52 / 10:34\"",
            "  [e4] Slider \"Volume\" value=\"100\"",
        ]));
        assert_eq!(
            state.describe("Safari"),
            "media in Safari: playback=playing muted=no time=3:52 duration=10:34 volume=100\n\
             controls: play/pause [e2] \"Pause (k)\", mute [e3] \"Mute (m)\""
        );
    }

    #[test]
    fn media_actions_parse_and_know_what_they_want() {
        assert_eq!(
            MediaAction::parse(Some("toggle_play")),
            Ok(MediaAction::TogglePlay)
        );
        assert!(
            MediaAction::parse(None)
                .unwrap_err()
                .contains("missing required argument")
        );
        assert!(
            MediaAction::parse(Some("stop"))
                .unwrap_err()
                .starts_with("invalid_arguments")
        );
        assert_eq!(MediaAction::Play.wanted(Some(true)), Some(true));
        assert_eq!(MediaAction::Unmute.wanted(None), Some(false));
        assert_eq!(MediaAction::TogglePlay.wanted(Some(true)), Some(false));
        assert_eq!(MediaAction::ToggleMute.wanted(None), None);
        assert_eq!(MediaAction::Mute.state_word(true), "muted");
        assert_eq!(MediaAction::Pause.state_word(true), "playing");
    }

    fn resolve(raw: &str) -> Result<ResourceTarget, String> {
        resolve_resource(raw, "/home/u", |path| {
            [
                "/home/u",
                "/home/u/notes.txt",
                "/tmp/a b.pdf",
                "C:/Users/u/x.txt",
            ]
            .contains(&path)
        })
    }

    #[test]
    fn web_urls_need_a_known_scheme_and_a_host() {
        assert_eq!(
            resolve("https://Mail.Google.com:443/x?y#z"),
            Ok(ResourceTarget::Web {
                url: "https://Mail.Google.com:443/x?y#z".into(),
                host: Some("mail.google.com".into())
            })
        );
        assert_eq!(
            resolve("http://user:pw@example.com/").unwrap(),
            ResourceTarget::Web {
                url: "http://user:pw@example.com/".into(),
                host: Some("example.com".into())
            }
        );
        assert_eq!(
            resolve("mailto:a@b.example"),
            Ok(ResourceTarget::Web {
                url: "mailto:a@b.example".into(),
                host: None
            })
        );
        assert_eq!(
            resolve("javascript:alert(1)").unwrap_err(),
            "invalid_arguments: unsupported URL scheme 'javascript' — open_resource opens http, https, mailto and file URLs"
        );
        assert!(
            resolve("FTP://x.example")
                .unwrap_err()
                .contains("scheme 'ftp'")
        );
        assert_eq!(
            resolve("https://").unwrap_err(),
            "invalid_arguments: https:// has no host"
        );
        assert!(
            resolve("http:example.com")
                .unwrap_err()
                .contains("has no host")
        );
        assert!(
            resolve("https://a b.example")
                .unwrap_err()
                .contains("not a valid URL")
        );
        // Hosts a browser would read differently from this parser are refused,
        // so the host the site policy checks is the host that opens.
        for tricky in [
            "https://bank.example\\@allowed.example/",
            "https://allowed.example\\.bank.example/",
            "https://%62ank.example/",
            "https://user@%62ank.example/",
            "https://bank.example^/",
            "https://bänk.example/",
        ] {
            assert!(
                resolve(tricky).unwrap_err().contains("not a valid URL"),
                "{tricky}"
            );
        }
        // Ordinary userinfo, ports, IPv6 and paths with odd characters still pass.
        assert!(resolve("https://u:p%40w@a.example:8443/").is_ok());
        assert_eq!(
            resolve("http://[::1]:8080/x").unwrap(),
            ResourceTarget::Web {
                url: "http://[::1]:8080/x".into(),
                host: Some("::1".into())
            }
        );
        assert!(resolve("https://a.example/path%20with^odd|chars").is_ok());
    }

    #[test]
    fn file_urls_must_point_at_something() {
        assert_eq!(
            resolve("file:///tmp/a%20b.pdf"),
            Ok(ResourceTarget::File {
                path: "/tmp/a b.pdf".into()
            })
        );
        assert_eq!(
            resolve("file://localhost/home/u"),
            Ok(ResourceTarget::File {
                path: "/home/u".into()
            })
        );
        assert_eq!(
            resolve("file:///C:/Users/u/x.txt"),
            Ok(ResourceTarget::File {
                path: "C:/Users/u/x.txt".into()
            })
        );
        assert_eq!(
            resolve("file:///nope").unwrap_err(),
            "not_found: no file or folder at /nope"
        );
    }

    #[test]
    fn paths_must_be_absolute_and_exist() {
        assert_eq!(
            resolve("~"),
            Ok(ResourceTarget::File {
                path: "/home/u".into()
            })
        );
        assert_eq!(
            resolve("~/notes.txt"),
            Ok(ResourceTarget::File {
                path: "/home/u/notes.txt".into()
            })
        );
        assert_eq!(
            resolve("  /tmp/a b.pdf "),
            Ok(ResourceTarget::File {
                path: "/tmp/a b.pdf".into()
            })
        );
        assert_eq!(
            resolve("notes.txt").unwrap_err(),
            "invalid_arguments: pass an absolute or ~ path, not a relative one"
        );
        assert!(
            resolve("./notes.txt")
                .unwrap_err()
                .contains("not a relative one")
        );
        assert!(
            resolve("~other/x")
                .unwrap_err()
                .contains("not a relative one")
        );
        assert_eq!(
            resolve("/home/u/missing").unwrap_err(),
            "not_found: no file or folder at /home/u/missing"
        );
        assert_eq!(
            resolve("~/missing").unwrap_err(),
            "not_found: no file or folder at /home/u/missing"
        );
        // A drive letter is a path, not a one-letter scheme.
        assert_eq!(
            resolve("C:/Users/u/x.txt"),
            Ok(ResourceTarget::File {
                path: "C:/Users/u/x.txt".into()
            })
        );
        assert!(
            resolve("C:\\Users\\u\\gone.txt")
                .unwrap_err()
                .starts_with("not_found")
        );
        assert!(
            resolve("   ")
                .unwrap_err()
                .contains("missing required argument 'resource'")
        );
    }

    #[test]
    fn wait_arguments_are_clamped_and_checked() {
        let plan = plan_wait(&json!({ "app": "Safari", "query": " Done " })).unwrap();
        assert_eq!(
            plan,
            WaitPlan {
                query: "Done".into(),
                appears: true,
                timeout_ms: 5000,
                interval_ms: 250
            }
        );
        let clamped =
            plan_wait(&json!({ "app": "a", "query": "q", "timeout_ms": 5, "interval_ms": 1 }))
                .unwrap();
        assert_eq!((clamped.timeout_ms, clamped.interval_ms), (100, 50));
        let high = plan_wait(&json!({ "app": "a", "query": "q", "timeout_ms": 999999, "interval_ms": 999999, "condition": "Disappears" })).unwrap();
        assert_eq!(
            (high.timeout_ms, high.interval_ms, high.appears),
            (30_000, 5000, false)
        );
        assert_eq!(
            plan_wait(&json!({ "app": "a", "query": "q", "condition": "changes" })).unwrap_err(),
            "invalid_arguments: condition must be appears or disappears"
        );
        assert!(
            plan_wait(&json!({ "app": "a", "query": "  " }))
                .unwrap_err()
                .contains("'query'")
        );
        assert!(
            plan_wait(&json!({ "query": "q" }))
                .unwrap_err()
                .contains("'app'")
        );
    }

    #[test]
    fn match_counts_come_from_the_filter_line() {
        assert_eq!(
            filtered_match_count("App\nfilter: \"save\" — 3 matching elements\n\n…"),
            Some(3)
        );
        assert_eq!(
            filtered_match_count("App\nfilter: \"x\" — 0 matching elements"),
            Some(0)
        );
        assert_eq!(filtered_match_count("App\n\n[e1] Button"), None);
    }

    #[test]
    fn edit_modes_are_checked() {
        let plan = plan_edit(&json!({ "element_id": "e3", "text": "hi" })).unwrap();
        assert_eq!(
            plan,
            EditPlan {
                id: "e3".into(),
                mode: EditMode::Replace,
                text: "hi".into(),
                verify: true
            }
        );
        let clear = plan_edit(
            &json!({ "element_id": "e3", "mode": "CLEAR", "text": "ignored", "verify": false }),
        )
        .unwrap();
        assert_eq!(
            (clear.mode, clear.text.as_str(), clear.verify),
            (EditMode::Clear, "", false)
        );
        assert_eq!(
            plan_edit(&json!({ "element_id": "e3", "mode": "prepend", "text": "x" })).unwrap_err(),
            "invalid_arguments: mode must be replace, append or clear"
        );
        assert!(
            plan_edit(&json!({ "element_id": "e3", "mode": "append" }))
                .unwrap_err()
                .contains("'text'")
        );
        assert!(
            plan_edit(&json!({ "text": "x" }))
                .unwrap_err()
                .contains("'element_id'")
        );
        assert_eq!(EditMode::Append.verb(), "appended to");
    }

    #[test]
    fn manage_window_arguments_are_checked() {
        assert_eq!(
            plan_manage_window(&json!({ "app": "a", "action": "minimize" })),
            Ok(0)
        );
        assert_eq!(
            plan_manage_window(&json!({ "app": "a", "action": "close", "window": 2 })),
            Ok(2)
        );
        assert!(
            plan_manage_window(&json!({ "app": "a", "action": "move", "x": 1 }))
                .unwrap_err()
                .contains("finite x and y")
        );
        assert_eq!(
            plan_manage_window(&json!({ "app": "a", "action": "move", "x": 1, "y": -5.5 })),
            Ok(0)
        );
        assert!(
            plan_manage_window(&json!({ "app": "a", "action": "resize", "width": 0, "height": 4 }))
                .is_err()
        );
        assert!(
            plan_manage_window(&json!({ "app": "a", "action": "fullscreen" }))
                .unwrap_err()
                .starts_with("invalid_arguments")
        );
        assert!(
            plan_manage_window(&json!({ "app": "a", "action": "close", "window": -1 }))
                .unwrap_err()
                .contains("window must be")
        );
        assert!(
            plan_manage_window(&json!({ "action": "close" }))
                .unwrap_err()
                .contains("'app'")
        );
        assert!(
            plan_manage_window(&json!({ "app": "a" }))
                .unwrap_err()
                .contains("'action'")
        );
    }

    #[test]
    fn window_lines_match_the_documented_shape() {
        let line = |minimized, main, focused| WindowLine {
            title: "Google Forms".into(),
            x: 0,
            y: 25,
            width: 1440,
            height: 875,
            minimized,
            main,
            focused,
        };
        assert_eq!(
            format_window_line(0, &line(false, true, true)),
            "window 0: \"Google Forms\" at (0, 25) size 1440×875 main focused"
        );
        assert_eq!(
            format_window_line(1, &line(true, false, false)),
            "window 1: \"Google Forms\" at (0, 25) size 1440×875 minimized"
        );
    }
}
