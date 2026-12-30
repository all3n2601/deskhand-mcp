//! Window management through accessibility (R3.6): the windows an app lists under its root, and one write at a
//! time to one of them. No private API and no pointer or key events: `AXRaise`, `AXPosition`, `AXSize`,
//! `AXMinimized`, `AXFullScreen` and a press of the window's own `AXCloseButton`. The sequence around the
//! writes (wait for the person, check which window, read back, compare) is `deskhand_core::apply_window`, shared
//! with the fake backend and tested there; this file only reads and writes attributes.
//!
//! A window id is its position under the app root, so closing a window renumbers the others; the engine tells windows apart by
//! title before acting, and a read-back follows the window-server id. Accessibility lists only the windows on the Space in front:
//! `ax::children` adds those on other Spaces, and one it cannot reach (nothing ever looked at it) is still told of here, under the id
//! `w<window number>`, so that an app is never said to have no window when it has one.
use super::{ax, cgwin, note_unavailable, pid_of, resolve, skylight, yield_to_human};
use core_foundation::base::CFType;
use deskhand_core::{apply_window, child_id, parse_path, Bounds, ErrorCode, Outcome, WindowInfo, WindowOp, WindowSystem};

/// Whether this would close a window listed under a `w` id.
fn unjudged_close(id: &str, op: &WindowOp) -> bool { matches!(op, WindowOp::Close) && id.starts_with('w') }

struct Mac<'a> { app: &'a str }

fn label_of(el: &CFType) -> Option<String> {
    ["AXTitle", "AXDescription"].into_iter().filter_map(|n| ax::string_attr(el, n)).find(|t| !t.is_empty())
}

impl Mac<'_> {
    fn root(&self) -> Result<CFType, ErrorCode> { resolve(self.app, &[]) }

    /// The window at `id`: refuses anything that is not a window, so a window write can never be a press on
    /// some other element.
    fn window(&self, id: &str) -> Result<CFType, ErrorCode> {
        if let Some(n) = id.strip_prefix('w').and_then(|n| n.parse::<u32>().ok()) { return self.introduce(n); }
        let path = parse_path(id).filter(|p| p.len() == 1).ok_or(ErrorCode::InvalidInput)?;
        let el = resolve(self.app, &path)?;
        if ax::string_attr(&el, "AXRole").as_deref() != Some("AXWindow") { return Err(ErrorCode::InvalidInput); }
        Ok(el)
    }
}

impl Mac<'_> {
    /// The window `id` on another Space that accessibility has no element for yet. An app makes one for the window it takes as its key
    /// window, so it is told that this is it (without coming to the front), and from then on the window is listed like the others.
    fn introduce(&self, id: u32) -> Result<CFType, ErrorCode> {
        let pid = pid_of(self.app).ok_or(ErrorCode::NotFound)?;
        if !cgwin::windows_elsewhere(pid).iter().any(|w| w.id == id) { return Err(ErrorCode::NotFound); }
        let _lent = skylight::Loan::lend(pid, id, true);
        if _lent.is_none() { skylight::make_key(pid, id); }
        let root = self.root()?;
        ["AXMainWindow", "AXFocusedWindow"].iter().filter_map(|n| ax::attr(&root, n)).find(|w| skylight::window_of(w) == Some(id)).inspect(|w| skylight::remember(pid, id, w)).ok_or_else(|| {
            note_unavailable(self.app, "that window is on another Space and the app does not tell accessibility about it, so nothing in it can be read or changed. Nothing was done. It can be read once its Space has been in front (activate_app interrupts the person)");
            ErrorCode::Unsupported
        })
    }
}

impl WindowSystem for Mac<'_> {
    fn windows(&self) -> Result<Vec<WindowInfo>, ErrorCode> {
        let root = self.root()?;
        let hidden = ax::bool_attr(&root, "AXHidden").unwrap_or(false);
        let focused = ax::attr(&root, "AXFocusedWindow");
        let pid = pid_of(self.app).ok_or(ErrorCode::NotFound)?;
        let mut out: Vec<WindowInfo> = vec![];
        for (i, el) in ax::children(&root).into_iter().enumerate() {
            if ax::string_attr(&el, "AXRole").as_deref() != Some("AXWindow") { continue; }
            let minimized = ax::bool_attr(&el, "AXMinimized").unwrap_or(false);
            let mut w = WindowInfo::new(child_id("", i), ax::string_attr(&el, "AXTitle").unwrap_or_default());
            w.bounds = ax::frame_of(&el).map(|(x, y, ww, h)| Bounds::new(x.round() as i32, y.round() as i32, ww.round() as i32, h.round() as i32));
            w.minimized = minimized;
            w.fullscreen = ax::bool_attr(&el, "AXFullScreen").unwrap_or(false);
            w.main = ax::bool_attr(&el, "AXMain").unwrap_or(false);
            w.focused = focused.as_ref().is_some_and(|f| *f == el);
            w.on_screen = !minimized && !hidden;
            if let Some(n) = skylight::window_of(&el) {
                w.handle = Some(n.to_string());
                w.other_space = w.on_screen && skylight::elsewhere(n) == Some(true);
            }
            w.close_label = ax::attr(&el, "AXCloseButton").and_then(|b| label_of(&b));
            out.push(w);
        }
        // an id that `introduce` takes: `raise` on it makes it an ordinary one
        for w in cgwin::windows_elsewhere(pid) {
            if out.iter().any(|o| o.handle.as_deref() == Some(w.id.to_string().as_str())) { continue; }
            let mut o = WindowInfo::new(format!("w{}", w.id), w.title.clone()).at(w.x.round() as i32, w.y.round() as i32, w.w.round() as i32, w.h.round() as i32);
            o.handle = Some(w.id.to_string());
            o.other_space = true;
            out.push(o);
        }
        Ok(out)
    }

    fn write(&self, id: &str, op: &WindowOp) -> Result<(), ErrorCode> {
        // a window accessibility has no element for was listed without its close button's label, so nothing has judged what closing it does
        if unjudged_close(id, op) {
            note_unavailable(self.app, "that window is on another Space and its close button has not been read yet. Nothing was done. Raise it first (manage_window raise, which leaves the app where it is), then list_windows gives it an ordinary id to close");
            return Err(ErrorCode::Conflict);
        }
        let el = self.window(id)?;
        let ok = match *op {
            WindowOp::Raise => ax::perform(&el, "AXRaise"),
            WindowOp::Move { x, y } => ax::set_pair(&el, "AXPosition", 1, f64::from(x), f64::from(y)),
            WindowOp::Resize { w, h } => ax::set_pair(&el, "AXSize", 2, f64::from(w), f64::from(h)),
            WindowOp::Minimize => ax::set_bool(&el, "AXMinimized", true),
            WindowOp::Restore => ax::set_bool(&el, "AXMinimized", false),
            WindowOp::Fullscreen => ax::set_bool(&el, "AXFullScreen", true),
            WindowOp::ExitFullscreen => ax::set_bool(&el, "AXFullScreen", false),
            WindowOp::Close => {
                // the window's own close button, pressed through accessibility: never a key
                let button = ax::attr(&el, "AXCloseButton").ok_or(ErrorCode::Unsupported)?;
                if ax::bool_attr(&button, "AXEnabled") == Some(false) { return Err(ErrorCode::Conflict); }
                ax::press(&button)
            }
        };
        if ok { Ok(()) } else { Err(ErrorCode::Unsupported) }
    }

    fn pause(&self, ms: u64) { std::thread::sleep(std::time::Duration::from_millis(ms)); }
}

/// The windows of `app`.
pub fn list(app: &str) -> Result<Vec<WindowInfo>, ErrorCode> { Mac { app }.windows() }

/// One window operation, with the person's keyboard and mouse given priority (every operation changes what
/// is on their screen).
pub fn act(app: &str, id: &str, title: Option<&str>, op: &WindowOp) -> Result<Outcome, ErrorCode> {
    apply_window(&Mac { app }, id, title, op, yield_to_human)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_window_whose_close_button_was_never_read_is_not_closed() {
        assert!(unjudged_close("w412", &WindowOp::Close));
        assert!(!unjudged_close("1", &WindowOp::Close), "one that accessibility lists was judged");
        assert!(!unjudged_close("w412", &WindowOp::Raise), "the way to get it listed");
    }
}
