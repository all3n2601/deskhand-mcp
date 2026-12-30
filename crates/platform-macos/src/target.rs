//! Which window a pointer action is for, decided from what the window server says (pure, tested on every OS). The event is then
//! addressed to that window of that process, so what lies on top of it on screen, and which Space is in front, do not matter:
//! only whether the window is one that can take a click at all.
use super::{Rect, CURSOR_LEVEL};

/// A window of the target app.
#[derive(Debug, Clone, PartialEq)]
pub struct AppWin {
    pub id: u32,
    pub layer: i32,
    pub rect: Rect,
    pub alpha: f64,
    /// Drawn on the Space in front (it may be covered).
    pub on_screen: bool,
    pub minimized: bool,
    /// Not on screen for a reason a person knows: another Space, minimized, hidden. Not so for the helper windows AppKit keeps and
    /// never shows, and for a window that was closed and that its app keeps.
    pub real: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Undrawn { Minimized, Hidden }

impl Undrawn {
    pub fn why(self) -> &'static str {
        match self {
            Undrawn::Minimized => "the window is minimized, and an app takes no pointer there. Nothing was sent. press, set_value, append_text, scroll by id, menu_action and screenshot work on it as it is; for a click or drag at a point, bring it back first (manage_window restore)",
            Undrawn::Hidden => "the app is hidden, and an app takes no pointer then. Nothing was sent. press, set_value, append_text, type_text, press_key, scroll by id, menu_action and screenshot work on it as it is; for a click or drag at a point, it has to be shown first (activate_app brings it to the front, which interrupts the person)",
        }
    }
}

/// Where a pointer action goes.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Aim {
    /// This window, which draws and takes events: `on_screen` false means it is on another Space.
    Window { id: u32, x: f64, y: f64, layer: i32, on_screen: bool },
    Undrawn(Undrawn),
    /// No window of the app is there.
    Nowhere,
}

fn takes_points(w: &AppWin) -> bool { w.layer < CURSOR_LEVEL && w.alpha > 0.0 && w.rect.has_area() && (w.on_screen || w.real) }

fn aim_at(w: &AppWin, hidden: bool) -> Aim {
    if w.on_screen { return Aim::Window { id: w.id, x: w.rect.x, y: w.rect.y, layer: w.layer, on_screen: true }; }
    if w.minimized { return Aim::Undrawn(Undrawn::Minimized); }
    if hidden { return Aim::Undrawn(Undrawn::Hidden); }
    Aim::Window { id: w.id, x: w.rect.x, y: w.rect.y, layer: w.layer, on_screen: false }
}

/// The window for a point. `wins`: the app's windows, those on screen first and front to back. `within`: the window the element
/// aimed at is in, when an element was named, which settles it (its point need only be inside). For a bare point it is the app's
/// frontmost window on screen there, else its window on another Space (`main` first), else one that is minimized or hidden.
pub fn aim(wins: &[AppWin], hidden: bool, main: Option<u32>, within: Option<u32>, x: f64, y: f64) -> Aim {
    let here = |w: &&AppWin| takes_points(w) && w.rect.contains(x, y);
    if let Some(id) = within { return wins.iter().filter(here).find(|w| w.id == id).map_or(Aim::Nowhere, |w| aim_at(w, hidden)); }
    let on = wins.iter().filter(here).find(|w| w.on_screen);
    // on another Space the order says nothing about which is on top; the app's main window is the best guess there is
    let elsewhere = || { let mut l: Vec<&AppWin> = wins.iter().filter(here).filter(|w| !w.on_screen && w.layer == 0).collect(); l.sort_by_key(|w| (w.minimized, Some(w.id) != main)); l.first().copied() };
    on.or_else(elsewhere).map_or(Aim::Nowhere, |w| aim_at(w, hidden))
}

/// What is drawn in a menu and not in the window the menu belongs to.
pub const MENU_ROLES: [&str; 3] = ["AXMenuItem", "AXMenu", "AXMenuBarItem"];
/// The window level of an open menu (`kCGPopUpMenuWindowLevel`).
pub const MENU_LEVEL: i32 = 101;

/// The open menu at a point.
pub fn menu_at(wins: &[AppWin], x: f64, y: f64) -> Option<u32> {
    wins.iter().find(|w| w.layer == MENU_LEVEL && takes_points(w) && w.rect.contains(x, y)).map(|w| w.id)
}

/// Whether a drag may end at a point: inside some window of the app. The events of a drag all go to the window it began in, as a real
/// one's do, so nothing reaches another app wherever it ends; an end outside every window of the app is a mistake.
pub fn may_end_at(wins: &[AppWin], x: f64, y: f64) -> bool { wins.iter().any(|w| takes_points(w) && !w.minimized && w.rect.contains(x, y)) }

/// The part of an element that shows: its frame cut by the window and every scroll area it is in. `None` when nothing of it does.
pub fn visible_part(frame: Rect, around: &[Rect]) -> Option<Rect> {
    let r = around.iter().fold(frame, |r, a| r.intersection(a));
    r.has_area().then_some(r)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn win(id: u32, x: f64, y: f64) -> AppWin { AppWin { id, layer: 0, rect: Rect { x, y, w: 100.0, h: 100.0 }, alpha: 1.0, on_screen: true, minimized: false, real: true } }
    fn off(id: u32) -> AppWin { AppWin { on_screen: false, ..win(id, 0.0, 0.0) } }
    fn id_of(a: Aim) -> Option<(u32, bool)> { if let Aim::Window { id, on_screen, .. } = a { Some((id, on_screen)) } else { None } }

    #[test]
    fn a_point_goes_to_the_apps_frontmost_window_there() {
        let wins = [win(1, 0.0, 0.0), win(2, 50.0, 50.0)];
        assert_eq!(id_of(aim(&wins, false, Some(2), None, 60.0, 60.0)), Some((1, true)), "front to back, whichever is main");
        assert_eq!(id_of(aim(&wins, false, None, None, 120.0, 120.0)), Some((2, true)));
        assert_eq!(aim(&wins, false, None, None, 500.0, 500.0), Aim::Nowhere);
        let menu = AppWin { layer: 101, ..win(9, 0.0, 0.0) };
        assert_eq!(id_of(aim(&[menu, win(1, 0.0, 0.0)], false, None, None, 5.0, 5.0)), Some((9, true)), "an open menu is a window of the app");
    }

    #[test]
    fn an_element_settles_which_window_it_is() {
        let wins = [win(1, 0.0, 0.0), win(2, 50.0, 50.0)];
        assert_eq!(id_of(aim(&wins, false, None, Some(2), 60.0, 60.0)), Some((2, true)), "even under another window of the app");
        assert_eq!(aim(&wins, false, None, Some(2), 10.0, 10.0), Aim::Nowhere, "a point outside its window is not clicked");
        assert_eq!(aim(&wins, false, None, Some(7), 10.0, 10.0), Aim::Nowhere, "a window that closed");
    }

    #[test]
    fn a_window_on_another_space_is_used_when_none_is_here() {
        assert_eq!(id_of(aim(&[off(1), off(2)], false, Some(2), None, 5.0, 5.0)), Some((2, false)), "the main one first");
        assert_eq!(id_of(aim(&[win(3, 0.0, 0.0), off(1)], false, Some(1), None, 5.0, 5.0)), Some((3, true)), "what shows here comes first");
        let stub = AppWin { real: false, ..off(4) };
        assert_eq!(aim(&[stub], false, None, None, 5.0, 5.0), Aim::Nowhere, "a helper window on no Space is not one");
    }

    #[test]
    fn a_window_that_is_not_drawn_takes_no_pointer() {
        let mini = AppWin { minimized: true, ..off(1) };
        assert_eq!(aim(std::slice::from_ref(&mini), false, None, None, 5.0, 5.0), Aim::Undrawn(Undrawn::Minimized));
        assert_eq!(aim(std::slice::from_ref(&mini), false, None, Some(1), 5.0, 5.0), Aim::Undrawn(Undrawn::Minimized));
        assert_eq!(aim(&[off(1)], true, None, None, 5.0, 5.0), Aim::Undrawn(Undrawn::Hidden));
        assert_eq!(id_of(aim(&[mini, off(2)], false, None, None, 5.0, 5.0)), Some((2, false)), "one that draws comes first");
    }

    #[test]
    fn what_cannot_be_seen_or_has_no_size_is_not_hit() {
        let clear = AppWin { alpha: 0.0, ..win(1, 0.0, 0.0) };
        let cursor = AppWin { layer: CURSOR_LEVEL, ..win(2, 0.0, 0.0) };
        let flat = AppWin { rect: Rect { x: 0.0, y: 0.0, w: 100.0, h: 0.0 }, ..win(3, 0.0, 0.0) };
        assert_eq!(aim(&[clear, cursor, flat], false, None, None, 5.0, 0.0), Aim::Nowhere);
    }

    #[test]
    fn a_menu_item_is_in_its_menu_and_only_while_that_is_open() {
        let menu = AppWin { layer: MENU_LEVEL, ..win(9, 0.0, 0.0) };
        assert_eq!(menu_at(&[menu.clone(), win(1, 0.0, 0.0)], 5.0, 5.0), Some(9));
        assert_eq!(menu_at(&[win(1, 0.0, 0.0)], 5.0, 5.0), None, "what is under a closed menu is not the item");
        assert_eq!(menu_at(std::slice::from_ref(&menu), 500.0, 5.0), None);
        assert_eq!(menu_at(&[AppWin { on_screen: false, ..menu.clone() }], 5.0, 5.0), Some(9), "open on another Space");
        assert_eq!(menu_at(&[AppWin { on_screen: false, real: false, ..menu }], 5.0, 5.0), None, "the empty one AppKit keeps");
    }

    #[test]
    fn a_drag_ends_in_a_window_of_the_app() {
        let wins = [win(1, 0.0, 0.0), win(2, 200.0, 0.0)];
        assert!(may_end_at(&wins, 250.0, 50.0));
        assert!(!may_end_at(&wins, 150.0, 50.0), "between them there is only the desktop or another app");
        assert!(!may_end_at(&[AppWin { minimized: true, ..off(1) }], 5.0, 5.0));
    }

    #[test]
    fn the_part_that_shows_is_cut_by_what_holds_it() {
        let r = |x, y, w, h| Rect { x, y, w, h };
        let long = r(20.0, -900.0, 200.0, 3000.0); // a document scrolled half way
        assert_eq!(visible_part(long, &[r(20.0, 100.0, 200.0, 300.0), r(0.0, 50.0, 500.0, 400.0)]), Some(r(20.0, 100.0, 200.0, 300.0)));
        assert_eq!(visible_part(r(0.0, 900.0, 10.0, 10.0), &[r(0.0, 0.0, 100.0, 100.0)]), None, "scrolled out of view");
        assert_eq!(visible_part(r(1.0, 2.0, 3.0, 4.0), &[]), Some(r(1.0, 2.0, 3.0, 4.0)));
    }
}
