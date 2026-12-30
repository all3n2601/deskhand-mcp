//! Private window-server and accessibility calls behind background input, each looked up by name when first needed. None is
//! linked: on a macOS where one is gone its caller gets `None` (or `false`) and falls back to the public way, which needs the app
//! in front. What they give, and nothing public does:
//!
//! - **Mouse events addressed to a window** (`post_mouse`, `post_scroll`): a window id and window-local coordinates are stamped on the event, so the
//!   app hit-tests it in that window even if the window is covered, behind others or on another Space. The event goes to one
//!   process and one of its windows, so it cannot land on another app, and the real cursor is not involved.
//! - **Focus lent to one app** (`Loan`): the target is told it is active, so a view that ignores the first click on an inactive
//!   window takes it. Only the target is told. The app in front is not (the old engine told it that it had lost the keyboard), so
//!   the person's window stays active and their typing stays theirs.
//! - **Windows on another Space** (`window_of`, `remember`, `find_windows`): accessibility leaves them out of an app's list.
//!
//! The approach (event fields, focus records) is the one of trycua/cua's cua-driver and of yabai; see NOTICE.
use super::ax;
use core_foundation::array::CFArray;
use core_foundation::base::{CFType, TCFType};
use core_foundation::data::CFData;
use core_foundation::number::CFNumber;
use std::collections::HashMap;
use std::ffi::{c_char, c_int, c_void, CStr};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

type Ref = *const c_void;

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Psn { high: u32, low: u32 }

/// Every private call, `None` where this macOS does not have it.
struct Sky {
    post_to_pid: Option<unsafe extern "C" fn(c_int, Ref)>,
    set_window_location: Option<unsafe extern "C" fn(Ref, ax::CgPoint)>,
    window_of: Option<unsafe extern "C" fn(Ref, *mut u32) -> i32>,
    token_of: Option<unsafe extern "C" fn(Ref) -> Ref>,
    element_of: Option<unsafe extern "C" fn(Ref) -> Ref>,
    post_record: Option<unsafe extern "C" fn(*const Psn, *const u8) -> i32>,
    psn_of: Option<unsafe extern "C" fn(c_int, *mut Psn) -> i32>,
    connection: Option<unsafe extern "C" fn() -> c_int>,
    spaces_of: Option<unsafe extern "C" fn(c_int, c_int, Ref) -> Ref>,
}

/// `DESKHAND_PRIVATE_API=off` leaves every private call out, which is how the fallback is tried on a macOS that has them.
fn switched_off(v: Option<&str>) -> bool { matches!(v, Some("off" | "0" | "no" | "false")) }

fn sky() -> &'static Sky {
    static SKY: OnceLock<Sky> = OnceLock::new();
    SKY.get_or_init(|| {
        extern "C" {
            fn dlopen(path: *const c_char, mode: c_int) -> *mut c_void;
            fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
        }
        const RTLD_LAZY: c_int = 1;
        let off = switched_off(std::env::var("DESKHAND_PRIVATE_API").ok().as_deref());
        // SAFETY: opening system frameworks by path; a missing one is null, which `find` skips.
        let libs = [
            c"/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight",
            c"/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices",
            c"/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics",
        ].map(|p| unsafe { dlopen(p.as_ptr(), RTLD_LAZY) });
        let find = |name: &CStr| -> Option<*mut c_void> {
            if off { return None; }
            libs.iter().filter(|l| !l.is_null()).map(|l| unsafe { dlsym(*l, name.as_ptr()) }).find(|p| !p.is_null())
        };
        // SAFETY: each symbol, where it exists, has the signature its field declares.
        macro_rules! sym { ($n:literal) => { find($n).map(|p| unsafe { std::mem::transmute(p) }) } }
        Sky {
            post_to_pid: sym!(c"SLEventPostToPid"),
            set_window_location: sym!(c"CGEventSetWindowLocation"),
            window_of: sym!(c"_AXUIElementGetWindow"),
            token_of: sym!(c"_AXUIElementRemoteTokenCreate"),
            element_of: sym!(c"_AXUIElementCreateWithRemoteToken"),
            post_record: sym!(c"SLPSPostEventRecordTo"),
            psn_of: sym!(c"GetProcessForPID"),
            connection: sym!(c"SLSMainConnectionID"),
            spaces_of: sym!(c"SLSCopySpacesForWindows"),
        }
    })
}

/// Whether a mouse event can be addressed to one window, which is what lets a pointer action leave its app where it is.
pub fn can_address() -> bool { let s = sky(); s.set_window_location.is_some() && s.window_of.is_some() && can_lend() }

/// Whether an app can be lent focus without coming to the front.
pub fn can_lend() -> bool { let s = sky(); s.post_record.is_some() && s.psn_of.is_some() }

/// The window-server id of the window an element is in (or of a window element itself).
pub fn window_of(el: &CFType) -> Option<u32> {
    let mut id = 0u32;
    // SAFETY: the call writes one u32.
    let err = unsafe { sky().window_of?(el.as_CFTypeRef(), &mut id) };
    (err == 0 && id != 0).then_some(id)
}

/// Whether a window is on any Space: `Some(false)` for the unseen helper windows AppKit keeps, which the window server lists
/// like any other; `None` when it cannot be asked.
pub fn on_a_space(id: u32) -> Option<bool> { on_spaces(id, 7) }

/// Whether a window is on a Space that is not in front, on any display. A window that is on the one in front and is not shown was
/// closed (an app may keep it), minimized or hidden.
pub fn elsewhere(id: u32) -> Option<bool> { Some(on_spaces(id, 6)? && !on_spaces(id, 5)?) }

/// `which`: 5 for the Spaces in front, 6 for the others, 7 for all.
fn on_spaces(id: u32, which: c_int) -> Option<bool> {
    let s = sky();
    let ids = CFArray::from_CFTypes(&[CFNumber::from(id as i32)]);
    // SAFETY: returns an owned CFArray of space ids, or null.
    let raw = unsafe { s.spaces_of?(s.connection?(), which, ids.as_CFTypeRef()) };
    if raw.is_null() { return None; }
    let a = unsafe { CFArray::<Ref>::wrap_under_create_rule(raw as _) };
    Some(!a.is_empty())
}

// ---- events ------------------------------------------------------------------------------------------

/// The window an event is for: its id, its owner and the screen point of its top-left corner.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Dest { pub pid: i32, pub id: u32, pub x: f64, pub y: f64 }

/// Event fields the public header leaves out, by number (`CGEventField`).
const CLICK_STATE: u32 = 1;
const BUTTON: u32 = 3;
const SUBTYPE: u32 = 7;
const TARGET_PID: u32 = 40;
const WINDOW: u32 = 51;
const GESTURE: u32 = 58;
const WINDOW_UNDER_POINTER: u32 = 91;
const WINDOW_THAT_HANDLES: u32 = 92;

/// A number that groups the events of one gesture.
pub fn next_gesture() -> i64 { static N: AtomicI64 = AtomicI64::new(0x4000); N.fetch_add(1, Ordering::Relaxed) }

/// Stamp the window on an event and send it, once. (The old engine sent every event down both paths, the private and the public
/// one, and an AppKit app got both: one click arrived as two.)
fn send(ev: &CFType, d: &Dest, x: f64, y: f64) -> bool {
    let s = sky();
    let Some(set_location) = s.set_window_location else { return false };
    let e = ev.as_CFTypeRef();
    // SAFETY: `e` is a live event for the length of these calls.
    unsafe {
        set_location(e, ax::CgPoint { x: x - d.x, y: y - d.y });
        for f in [WINDOW, WINDOW_UNDER_POINTER, WINDOW_THAT_HANDLES] { ax::set_field(ev, f, i64::from(d.id)); }
        ax::set_field(ev, TARGET_PID, i64::from(d.pid));
        match s.post_to_pid { Some(post) => post(d.pid, e), None => ax::post_event(d.pid, ev) }
    }
    true
}

/// One mouse event for a window. `kind` and `button` are the CG numbers; `x`, `y` a screen point.
#[allow(clippy::too_many_arguments)]
pub fn post_mouse(d: &Dest, kind: u32, button: u32, x: f64, y: f64, click_state: i64, gesture: i64, dragging: bool) -> bool {
    let Some(ev) = ax::mouse_event(kind, button, x, y) else { return false };
    ax::set_field(&ev, CLICK_STATE, click_state);
    ax::set_field(&ev, BUTTON, i64::from(button));
    ax::set_field(&ev, SUBTYPE, if dragging { 0 } else { 3 });
    ax::set_field(&ev, GESTURE, gesture);
    send(&ev, d, x, y)
}

/// One wheel event for a window (`units`, `w1`, `w2` as `ax::scroll_event` takes them).
pub fn post_scroll(d: &Dest, units: u32, w1: i32, w2: i32, x: f64, y: f64) -> bool {
    ax::scroll_event(units, w1, w2, x, y).is_some_and(|ev| send(&ev, d, x, y))
}

// ---- focus lent to one app ---------------------------------------------------------------------------

const RECORD_LEN: usize = 0xF8;

/// The window-server record that tells a process its window gained (`true`) or lost the focus.
fn focus_record(id: u32, on: bool) -> [u8; RECORD_LEN] {
    let mut r = [0u8; RECORD_LEN];
    r[0x04] = RECORD_LEN as u8;
    r[0x08] = 0x0D;
    r[0x3C..0x40].copy_from_slice(&id.to_le_bytes());
    r[0x8A] = if on { 1 } else { 2 };
    r
}

/// The pair of records that makes a window its app's key window: a press (1) and a release (2) that are at no point of it.
fn key_record(id: u32, step: u8) -> [u8; RECORD_LEN] {
    let mut r = [0u8; RECORD_LEN];
    r[0x04] = RECORD_LEN as u8;
    r[0x08] = step;
    r[0x20..0x30].fill(0xFF);
    r[0x3A] = 0x10;
    r[0x3C..0x40].copy_from_slice(&id.to_le_bytes());
    r
}

fn post_records(pid: i32, records: &[[u8; RECORD_LEN]]) -> bool {
    let s = sky();
    let (Some(post), Some(psn_of)) = (s.post_record, s.psn_of) else { return false };
    let mut psn = Psn::default();
    // SAFETY: `psn` and each record outlive the calls that read them.
    unsafe { psn_of(pid, &mut psn) == 0 && records.iter().all(|r| post(&psn, r.as_ptr()) == 0) }
}

/// Make a window the key window of its app, which is active (in front, or lent focus).
pub fn make_key(pid: i32, id: u32) -> bool {
    let ok = post_records(pid, &[key_record(id, 1), key_record(id, 2)]);
    std::thread::sleep(Duration::from_millis(50));
    ok
}

/// How many loans each app has had, so that a loan kept open for a menu is not ended in the middle of a later one.
fn loans() -> &'static Mutex<HashMap<i32, u64>> { static L: OnceLock<Mutex<HashMap<i32, u64>>> = OnceLock::new(); L.get_or_init(Default::default) }
fn loan_number(pid: i32) -> u64 { *loans().lock().unwrap_or_else(|p| p.into_inner()).get(&pid).unwrap_or(&0) }

/// An app that has been told it is active, for the length of one action. Given back when dropped.
pub struct Loan { pid: i32, id: u32, number: u64 }

/// The longest a loan is kept for a menu the action opened.
const MENU_WAIT: Duration = Duration::from_secs(120);

impl Loan {
    /// Lend focus to the window `id` of `pid`; with `key`, also make it the app's key window. `None` when it cannot be done, and when
    /// the app is in front, where there is nothing to lend.
    pub fn lend(pid: i32, id: u32, key: bool) -> Option<Loan> {
        if ax::front_pid() == Some(pid) || !post_records(pid, &[focus_record(id, true)]) { return None; }
        let number = { let mut l = loans().lock().unwrap_or_else(|p| p.into_inner()); let n = l.entry(pid).or_insert(0); *n += 1; *n };
        std::thread::sleep(Duration::from_millis(50));
        if key { make_key(pid, id); }
        Some(Loan { pid, id, number })
    }

    /// End the loan, unless the person brought the app to the front meanwhile (the focus is theirs then) or a later loan has begun.
    fn end(pid: i32, id: u32, number: u64) {
        if ax::front_pid() != Some(pid) && loan_number(pid) == number { post_records(pid, &[focus_record(id, false)]); }
    }
}

impl Drop for Loan {
    fn drop(&mut self) {
        let (pid, id, number) = (self.pid, self.id, self.number);
        // the app takes what was posted while it still has the focus; a menu opens a moment after the click that opens it
        std::thread::sleep(Duration::from_millis(60));
        let menu = (0..6).any(|i| { if i > 0 { std::thread::sleep(Duration::from_millis(15)); } super::cgwin::menu_open(pid) });
        if !menu { return Loan::end(pid, id, number); }
        // an app closes its menus when it loses the focus, so the loan lasts until the menu is gone
        std::thread::spawn(move || {
            let t = Instant::now();
            while t.elapsed() < MENU_WAIT && loan_number(pid) == number && super::cgwin::menu_open(pid) { std::thread::sleep(Duration::from_millis(100)); }
            Loan::end(pid, id, number);
        });
    }
}

// ---- windows on another Space ------------------------------------------------------------------------

/// What names an element across processes: the app's pid, a tag and the element's number in the app.
const TOKEN_LEN: usize = 20;
type Token = [u8; TOKEN_LEN];

fn token(pid: i32, element: u64) -> Token {
    let mut t = [0u8; TOKEN_LEN];
    t[0..4].copy_from_slice(&pid.to_le_bytes());
    t[8..12].copy_from_slice(&0x636f_636fu32.to_le_bytes());
    t[12..20].copy_from_slice(&element.to_le_bytes());
    t
}

fn element_of(t: &Token) -> Option<CFType> {
    let data = CFData::from_buffer(t);
    // SAFETY: returns an owned element, or null.
    let raw = unsafe { sky().element_of?(data.as_CFTypeRef()) };
    (!raw.is_null()).then(|| unsafe { CFType::wrap_under_create_rule(raw) })
}

#[derive(Default)]
struct Seen {
    /// Where each window was found, by (pid, window id).
    tokens: HashMap<(i32, u32), Token>,
    /// Windows a search did not find: when they are looked for again, and how many searches missed them.
    missed: HashMap<(i32, u32), (Instant, u32)>,
}
fn seen() -> &'static Mutex<Seen> { static S: OnceLock<Mutex<Seen>> = OnceLock::new(); S.get_or_init(Default::default) }

/// Keep the way back to a window the app lists now, for when its Space is not the one in front.
pub fn remember(pid: i32, id: u32, el: &CFType) {
    let mut s = seen().lock().unwrap_or_else(|p| p.into_inner());
    if s.tokens.contains_key(&(pid, id)) { return; }
    let Some(make) = sky().token_of else { return };
    // SAFETY: returns an owned CFData, or null.
    let raw = unsafe { make(el.as_CFTypeRef()) };
    if raw.is_null() { return; }
    let data = unsafe { CFData::wrap_under_create_rule(raw as _) };
    if let Ok(t) = Token::try_from(data.bytes()) {
        if s.tokens.len() > 4096 { s.tokens.clear(); } // windows come and go for as long as the daemon runs
        s.tokens.insert((pid, id), t);
    }
}

/// How long a search of an app's elements may take, and how many it looks at.
const SEARCH_TIME: Duration = Duration::from_millis(150);
const SEARCH_ELEMENTS: u64 = 20_000;

/// How long a window that `misses` searches did not find is left alone: some apps keep a window accessibility never names, and a
/// search on every read of such an app would be paid for nothing.
fn search_again(misses: u32) -> Duration { Duration::from_secs(3 * 4u64.pow(misses.saturating_sub(1).min(4))) }

/// The accessibility elements of windows `ids` of `pid`, in that order, for those that can be reached: the ones seen before by
/// what was kept of them, the others by asking the app for its elements by number (an app makes one for a window the first time
/// anything asks for it, so a window no one ever looked at has none).
pub fn find_windows(pid: i32, ids: &[u32]) -> Vec<(u32, CFType)> {
    if ids.is_empty() || sky().element_of.is_none() { return vec![]; }
    let mut out: Vec<(u32, CFType)> = vec![];
    let is_window = |el: &CFType, id: u32| window_of(el) == Some(id) && ax::string_attr(el, "AXRole").as_deref() == Some("AXWindow");
    let mut left: Vec<u32> = vec![];
    {
        let mut s = seen().lock().unwrap_or_else(|p| p.into_inner());
        for &id in ids {
            match s.tokens.get(&(pid, id)).and_then(element_of) {
                Some(el) if { ax::limit(&el, ax::MESSAGING_TIMEOUT_SECS); is_window(&el, id) } => out.push((id, el)),
                _ => {
                    s.tokens.remove(&(pid, id));
                    if s.missed.get(&(pid, id)).is_none_or(|(at, _)| Instant::now() >= *at) { left.push(id); }
                }
            }
        }
    }
    if !left.is_empty() {
        let t0 = Instant::now();
        for n in 1..SEARCH_ELEMENTS {
            if left.is_empty() || t0.elapsed() > SEARCH_TIME { break; }
            let t = token(pid, n);
            let Some(el) = element_of(&t) else { break };
            ax::limit(&el, 0.25);
            match ax::role_status(&el) {
                Ok(r) if r == "AXWindow" => {}
                Err(ax::CANNOT_COMPLETE) => break, // the app does not answer: every other number would wait as long
                _ => continue,
            }
            let Some(id) = window_of(&el) else { continue };
            if let Some(i) = left.iter().position(|w| *w == id) {
                left.remove(i);
                ax::limit(&el, ax::MESSAGING_TIMEOUT_SECS);
                seen().lock().unwrap_or_else(|p| p.into_inner()).tokens.insert((pid, id), t);
                out.push((id, el));
            }
        }
        let mut s = seen().lock().unwrap_or_else(|p| p.into_inner());
        if s.missed.len() > 4096 { s.missed.clear(); }
        for id in left {
            let misses = s.missed.get(&(pid, id)).map_or(0, |(_, n)| *n) + 1;
            s.missed.insert((pid, id), (Instant::now() + search_again(misses), misses));
        }
    }
    out.sort_by_key(|(id, _)| ids.iter().position(|w| w == id));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_records_name_the_window_and_say_what_happened_to_it() {
        let on = focus_record(0x0102_0304, true);
        assert_eq!((on[0x04], on[0x08], on[0x8A]), (0xF8, 0x0D, 1));
        assert_eq!(on[0x3C..0x40], [4, 3, 2, 1]);
        assert_eq!(focus_record(7, false)[0x8A], 2, "2 takes the focus away");
        let k = key_record(7, 1);
        assert_eq!((k[0x08], k[0x3A], k[0x3C]), (1, 0x10, 7));
        assert!(k[0x20..0x30].iter().all(|b| *b == 0xFF), "the press is at no point of the window");
    }

    #[test]
    fn a_token_is_the_pid_the_tag_and_the_element_number() {
        assert_eq!(token(0x20d3, 0x2b), [0xd3, 0x20, 0, 0, 0, 0, 0, 0, 0x6f, 0x63, 0x6f, 0x63, 0x2b, 0, 0, 0, 0, 0, 0, 0]);
    }

    #[test]
    fn a_window_that_is_never_found_is_looked_for_less_and_less() {
        let secs: Vec<u64> = (1..=7).map(|n| search_again(n).as_secs()).collect();
        assert_eq!(secs, [3, 12, 48, 192, 768, 768, 768]);
    }

    #[test]
    fn the_private_calls_can_be_switched_off() {
        for v in ["off", "0", "no", "false"] { assert!(switched_off(Some(v))); }
        for v in [None, Some(""), Some("on"), Some("1")] { assert!(!switched_off(v)); }
    }

    #[test]
    fn nothing_is_found_for_a_process_that_does_not_exist_and_it_does_not_take_long() {
        let t = Instant::now();
        assert!(find_windows(999_999, &[1, 2]).is_empty());
        assert!(t.elapsed() < Duration::from_secs(2));
        assert!(find_windows(999_999, &[]).is_empty());
    }
}
