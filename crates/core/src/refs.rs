//! Short element names for what a model reads (R2.9): `e12` instead of the position `0.4.2.0.12`.
//!
//! A ref is an alias, not a new kind of id: it stands for one `(app, position)` pair for as long as the session
//! lives, so it means exactly what the position would have meant (a self-healing engine treats both alike), and a
//! position still works anywhere a ref does. It names a position, not an element: after a row above it is removed
//! the same ref points at whatever now sits there. A position keeps its ref across reads and deltas, and a number
//! is never given to a second position. Apps are matched exactly (`Foo` and `foo` are two apps). When the table is
//! full it is emptied (the counter is not), so an old ref is refused as unknown rather than re-pointed.
//!
//! For a page in a browser the table also remembers the read each ref was printed from (`note_read`), because there a position does not
//! last: one choice in a form can redraw what is around every control after it. A ref then stands for the element that was at its position
//! in THAT read, and `aim` says where the element is in the newest read, by the rule self-heal uses (`reaim`): found again, or refused,
//! never whatever stands at the old position now. An element the page agent names (`Node::key`) also keeps its ref when it moves.
use crate::{reaim, Base, Node, TreeRead, Views};
use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

/// How many refs one session keeps before the table starts over.
pub const MAX_REFS: usize = 50_000;

/// How many reads of pages are remembered; a ref printed from an older one is refused as stale.
const MAX_FRAMES: usize = 64;

#[derive(Debug, Clone)]
struct Frame {
    menus: bool,
    tree: Arc<Node>,
}

#[derive(Debug, Clone)]
struct Entry {
    app: String,
    path: String,
    /// The read it was last printed from; `None` where none is kept (a desktop app), and then it is only its position.
    frame: Option<u64>,
}

#[derive(Debug, Default)]
pub struct RefTable {
    next: u64,
    by_ref: HashMap<u64, Entry>,
    by_key: HashMap<(String, String), u64>,
    next_frame: u64,
    frames: BTreeMap<u64, Frame>,
    latest: HashMap<String, u64>,
    /// The newest read the model was shown, by app: what a bare position it sends back is a position in.
    shown: HashMap<String, u64>,
    /// The positions of the calls being served were turned already (the steps of a batch): they are positions in the newest read.
    turned: bool,
    /// The refs the call being served used, by the position they were turned into.
    called: HashMap<(String, String), String>,
    /// The numbered reads of pages, and the read each number was kept as. They are numbered here and not by the daemon, so that every
    /// name in "only what changed" comes from a whole read this table has: an element's name is not its position's.
    views: Views,
    numbered: HashMap<(String, u64), u64>,
    /// `forget` was called: a position in a page the model was not shown since is one in a page nobody here remembers.
    forgotten: bool,
}

/// Where the element a ref stands for is now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Aim {
    /// At this position of the newest read.
    At(String),
    /// It is not in the newest read, or cannot be told from others there. `menus`: whether a read has to include menus to look for it;
    /// `role` and `title`: what it was (none when the read it came from is no longer kept).
    Lost { menus: bool, role: String, title: String },
}

/// Why a ref could not be turned back into a position.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RefError {
    /// Never given out in this session, or given out before the table was emptied.
    Unknown,
    /// It names an element of another app.
    OtherApp(String),
}

/// `s` as a ref number, when it is one: `e` and 1 to 9 digits, no sign, no leading zero.
fn number(s: &str) -> Option<u64> {
    let d = s.strip_prefix('e')?;
    (!d.is_empty() && d.len() <= 9 && !d.starts_with('0') && d.bytes().all(|b| b.is_ascii_digit()))
        .then(|| d.parse().ok())?
}

/// Whether `s` is shaped like a ref (positions are digits and dots, so the two cannot be confused).
pub fn is_ref(s: &str) -> bool {
    number(s).is_some()
}

impl RefTable {
    /// The ref for this element, made on first sight.
    pub fn name(&mut self, app: &str, path: &str) -> String {
        let frame = self.latest.get(app).copied();
        self.name_in(app, path, frame)
    }

    /// What an element is remembered by: the name the page agent gave it, else its position.
    fn identity(&self, path: &str, frame: Option<u64>) -> String {
        let key = frame.and_then(|f| self.frames.get(&f)).and_then(|f| f.tree.find_by_id(path)).and_then(|n| n.key.as_deref());
        key.map_or_else(|| path.to_string(), |k| format!("={}", k.split('#').next().unwrap_or(k)))
    }

    fn name_in(&mut self, app: &str, path: &str, frame: Option<u64>) -> String {
        let entry = Entry { app: app.to_string(), path: path.to_string(), frame };
        let key = (app.to_string(), self.identity(path, frame));
        if let Some(n) = self.by_key.get(&key) {
            self.by_ref.insert(*n, entry);
            return format!("e{n}");
        }
        if self.by_key.len() >= MAX_REFS {
            self.by_key.clear();
            self.by_ref.clear();
        }
        self.next += 1;
        self.by_ref.insert(self.next, entry);
        self.by_key.insert(key, self.next);
        format!("e{}", self.next)
    }

    /// Remember a read of `app` (only a browser's: elsewhere a position is all a ref is). Refs named from here on are of this read.
    /// Gives the number the read is kept under.
    pub fn note_read(&mut self, app: &str, menus: bool, tree: &Node) -> Option<u64> {
        if crate::browser_names(app).is_empty() { return None; }
        if let Some(f) = self.latest.get(app).and_then(|n| self.frames.get(n).map(|f| (*n, f))) {
            if f.1.menus == menus && *f.1.tree == *tree { return Some(f.0); }
        }
        self.next_frame += 1;
        self.frames.insert(self.next_frame, Frame { menus, tree: Arc::new(tree.clone()) });
        self.latest.insert(app.to_string(), self.next_frame);
        while self.frames.len() > MAX_FRAMES {
            let Some(old) = self.frames.keys().copied().find(|n| !self.latest.values().chain(self.shown.values()).any(|l| l == n)) else { break };
            self.frames.remove(&old);
        }
        Some(self.next_frame)
    }

    /// The newest read of `app` that is kept: what a position turned from a ref (`aim`) is a position in.
    pub fn latest_tree(&self, app: &str) -> Option<Arc<Node>> { self.latest.get(app).and_then(|n| self.frames.get(n)).map(|f| f.tree.clone()) }

    /// Number a whole read of a page and remember it: the whole of it, or only what changed since the read `since` names (as
    /// `Views::read` decides). The page's hint is said with the first read only, so it is not something that changed.
    pub fn number(&mut self, app: &str, menus: bool, mut tree: Node, since: Option<Base>) -> TreeRead {
        let frame = self.note_read(app, menus, &tree);
        let said = tree.note.clone();
        if let Some(n) = &said {
            let kept = if n.starts_with("hint: ") { "" } else { n.split_once("; hint: ").map_or(n.as_str(), |(before, _)| before) };
            tree.note = (!kept.is_empty()).then(|| kept.to_string());
        }
        let mut read = self.views.read((String::new(), app.to_string()), menus, tree, since);
        let version = match &mut read { TreeRead::Full { version, tree } => { tree.note = said; *version } TreeRead::Delta { version, .. } => Some(*version) };
        if let (Some(v), Some(f)) = (version, frame) {
            self.numbered.insert((app.to_string(), v), f);
            self.numbered.retain(|_, f| self.frames.contains_key(f));
        }
        read
    }

    /// The read that was given this number.
    pub fn read_numbered(&self, app: &str, version: u64) -> Option<u64> { self.numbered.get(&(app.to_string(), version)).copied() }

    /// The ref of an element as it was in an earlier read, for a line that says it is gone: the one it has, never a new meaning for one.
    pub fn name_before(&mut self, app: &str, path: &str, frame: Option<u64>) -> String {
        let key = (app.to_string(), self.identity(path, frame));
        match self.by_key.get(&key) { Some(n) => format!("e{n}"), None => self.name_in(app, path, frame) }
    }

    /// The newest read of `app` was shown to the model.
    pub fn note_shown(&mut self, app: &str) {
        if let Some(n) = self.latest.get(app).copied() { self.shown.insert(app.to_string(), n); }
    }

    /// While `on`, bare positions are taken as positions in the newest read (see `turned`).
    pub fn positions_turned(&mut self, on: bool) { self.turned = on; }

    /// `aim` for a bare position: the element that was there in the newest read the model was shown. One that read has nothing at is left
    /// as it is, for the engine to answer.
    pub fn aim_position(&self, path: &str, app: &str) -> Aim {
        if self.turned { return Aim::At(path.to_string()); }
        if self.forgotten && !self.shown.contains_key(app) && !crate::browser_names(app).is_empty() { return Aim::Lost { menus: false, role: String::new(), title: String::new() }; }
        let at = |m: &HashMap<String, u64>| m.get(app).and_then(|n| self.frames.get(n).map(|f| (*n, f)));
        let (Some((then, a)), Some((now, b))) = (at(&self.shown), at(&self.latest)) else { return Aim::At(path.to_string()) };
        if then == now { return Aim::At(path.to_string()); }
        let Some(n) = a.tree.find_by_id(path) else { return Aim::At(path.to_string()) };
        reaim(&a.tree, path, &b.tree).map_or_else(|| Aim::Lost { menus: a.menus, role: n.role.clone(), title: n.title.clone() }, Aim::At)
    }

    /// Where the element `r` stands for is in the newest read of its app.
    pub fn aim(&self, r: &str, app: Option<&str>) -> Result<Aim, RefError> {
        let path = self.resolve(r, app)?.to_string();
        let Some(e) = number(r).and_then(|n| self.by_ref.get(&n)) else { return Err(RefError::Unknown) };
        let Some(at) = e.frame else { return Ok(Aim::At(path)) };
        let Some(then) = self.frames.get(&at) else { return Ok(Aim::Lost { menus: false, role: String::new(), title: String::new() }) };
        let Some(now) = self.latest.get(&e.app).filter(|n| **n != at).and_then(|n| self.frames.get(n)) else { return Ok(Aim::At(path)) };
        Ok(match reaim(&then.tree, &path, &now.tree) {
            Some(p) => Aim::At(p),
            None => {
                let (role, title) = then.tree.find_by_id(&path).map_or_else(Default::default, |n| (n.role.clone(), n.title.clone()));
                Aim::Lost { menus: then.menus, role, title }
            }
        })
    }

    /// The call now served starts: it has used no ref yet.
    pub fn new_call(&mut self) { self.called.clear(); }
    /// It used `r`, which is at `path`.
    pub fn note_called(&mut self, app: &str, path: &str, r: &str) { self.called.insert((app.to_string(), path.to_string()), r.to_string()); }
    /// The element the call named at `from` is at `to` in the newest read.
    pub fn moved_call(&mut self, app: &str, from: &str, to: &str) {
        if let Some(r) = self.called.get(&(app.to_string(), from.to_string())).cloned() { self.note_called(app, to, &r); }
    }
    /// What to call the element at `path` in an answer: the ref the call named it by, else its position's own.
    pub fn called(&mut self, app: &str, path: &str) -> String {
        match self.called.get(&(app.to_string(), path.to_string())) { Some(r) => r.clone(), None => self.name(app, path) }
    }

    /// The position a ref stands for, as it was printed. `app` (when known) must be the app it was given for.
    pub fn resolve(&self, r: &str, app: Option<&str>) -> Result<&str, RefError> {
        let e = number(r)
            .and_then(|n| self.by_ref.get(&n))
            .ok_or(RefError::Unknown)?;
        match app {
            Some(a) if a != e.app => Err(RefError::OtherApp(e.app.clone())),
            _ => Ok(&e.path),
        }
    }

    /// Drop every name and every remembered read (the counters go on, so no name or number is given out twice): what they stood for was
    /// read in a session that is gone, and an element is not to be looked for by what a tab of that session showed.
    pub fn forget(&mut self) {
        let mut views = std::mem::take(&mut self.views);
        views.forget_kept();
        *self = RefTable { next: self.next, next_frame: self.next_frame, views, forgotten: true, ..Default::default() };
    }

    /// Whether what was known of the page of `app` was dropped (`forget`) and it has not been read since: where an element of it is now cannot
    /// be told, and its old position says nothing.
    pub fn is_forgotten(&self, app: &str) -> bool { self.forgotten && !self.latest.contains_key(app) && !crate::browser_names(app).is_empty() }

    pub fn len(&self) -> usize {
        self.by_key.len()
    }
    pub fn is_empty(&self) -> bool {
        self.by_key.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn after_a_forget_nothing_is_looked_for_in_a_read_from_before_and_no_name_or_number_comes_back() {
        let mut t = RefTable::default();
        let list = [("School", "s"), ("Degree", "d")];
        let TreeRead::Full { version: Some(v), .. } = t.number("Chrome", false, page(None, &list), None) else { panic!("a whole read") };
        t.note_shown("Chrome");
        let old = t.name("Chrome", "0.0");
        t.forget();
        assert_eq!(t.aim(&old, Some("Chrome")), Err(RefError::Unknown));
        assert!(t.latest_tree("Chrome").is_none());
        assert!(t.is_forgotten("Chrome") && !t.is_forgotten("Finder"), "a desktop app's position is all its name ever was");
        assert_eq!(t.aim_position("0.0", "Finder"), Aim::At("0.0".into()));
        // the same page, one control fewer: the old number is no base, and a position from before is not one in it until the model is shown it
        let TreeRead::Full { version: Some(w), .. } = t.number("Chrome", false, page(None, &list[1..]), Some(Base::Version(v))) else { panic!("a whole read again") };
        assert!(w > v);
        assert!(!t.is_forgotten("Chrome"));
        assert!(matches!(t.aim_position("0.0", "Chrome"), Aim::Lost { .. }), "read, but by a tool for itself");
        t.note_shown("Chrome");
        assert_eq!(t.aim_position("0.0", "Chrome"), Aim::At("0.0".into()));
        assert_ne!(t.name("Chrome", "0.0"), old);
    }

    #[test]
    fn refs_are_numbered_in_order_and_stay_the_same_for_the_same_element() {
        let mut t = RefTable::default();
        assert_eq!(
            (
                t.name("Finder", "0.1"),
                t.name("Finder", ""),
                t.name("Finder", "0.1")
            ),
            ("e1".into(), "e2".into(), "e1".into())
        );
        assert_ne!(
            t.name("finder", "0.1"),
            "e1",
            "an app name is matched exactly: `finder` is not `Finder`"
        );
        assert_ne!(
            t.name("TextEdit", "0.1"),
            "e1",
            "the same position in another app is another element"
        );
    }

    #[test]
    fn a_ref_resolves_to_its_position_and_only_for_its_app() {
        let mut t = RefTable::default();
        let r = t.name("Finder", "0.4.2");
        assert_eq!(t.resolve(&r, Some("Finder")), Ok("0.4.2"));
        assert_eq!(
            t.resolve(&r, Some("FINDER")),
            Err(RefError::OtherApp("Finder".into()))
        );
        assert_eq!(t.resolve(&r, None), Ok("0.4.2"));
        assert_eq!(
            t.resolve(&r, Some("TextEdit")),
            Err(RefError::OtherApp("Finder".into()))
        );
        assert_eq!(t.resolve("e99", None), Err(RefError::Unknown));
        assert_eq!(
            t.resolve("0.4.2", None),
            Err(RefError::Unknown),
            "a position is not a ref"
        );
    }

    #[test]
    fn only_e_and_a_plain_number_is_a_ref() {
        for ok in ["e1", "e12", "e999999999"] {
            assert!(is_ref(ok), "{ok}");
        }
        for bad in [
            "",
            "e",
            "e0",
            "e01",
            "e-1",
            "e+1",
            "E1",
            "e1.2",
            "e1 ",
            " e1",
            "e1000000000",
            "0.1",
            "ee1",
            "o1",
            "e१",
        ] {
            assert!(!is_ref(bad), "{bad:?}");
        }
    }

    #[test]
    fn a_full_table_starts_over_without_ever_reusing_a_number() {
        let mut t = RefTable::default();
        let first = t.name("A", "x");
        for i in 0..MAX_REFS {
            t.name("A", &format!("p{i}"));
        }
        assert!(t.len() <= MAX_REFS);
        assert_eq!(
            t.resolve(&first, None),
            Err(RefError::Unknown),
            "an old ref is refused, not re-pointed"
        );
        let again = t.name("A", "x");
        assert_ne!(again, first);
    }

    /// A page with one text above its dropdowns when `note` is given, and dropdowns by (label, key).
    fn page(note: Option<&str>, drops: &[(&str, &str)]) -> Node {
        let mut kids: Vec<Node> = note.iter().map(|t| Node::new("", "AXStaticText").with_value(*t)).collect();
        kids.extend(drops.iter().map(|(l, k)| { let n = Node::new("", "AXPopUpButton").with_title(*l); if k.is_empty() { n } else { n.with_key(*k) } }));
        let mut root = Node::new("", "AXApplication").with_title("Chrome").with_children(vec![Node::new("", "AXWebArea").with_title("Apply").with_value("https://a.test/").with_children(kids)]);
        root.assign_ids();
        root
    }
    fn at(p: &str) -> Result<Aim, RefError> { Ok(Aim::At(p.into())) }

    #[test]
    fn a_ref_of_a_page_follows_its_element_through_reads_nobody_was_shown() {
        let mut t = RefTable::default();
        t.note_read("Chrome", false, &page(None, &[("School", ""), ("Degree", "")]));
        let (school, degree) = (t.name("Chrome", "0.0"), t.name("Chrome", "0.1"));
        // a choice in School drew a line above both: the read made along the way was not printed
        t.note_read("Chrome", false, &page(Some("1 chosen"), &[("School", ""), ("Degree", "")]));
        assert_eq!(t.aim(&school, Some("Chrome")), at("0.1"));
        assert_eq!(t.aim(&degree, Some("Chrome")), at("0.2"), "not School, which now stands where Degree was");
        // and it is refused, not re-pointed, when it is gone
        t.note_read("Chrome", false, &page(Some("1 chosen"), &[("School", "")]));
        assert_eq!(t.aim(&degree, None), Ok(Aim::Lost { menus: false, role: "AXPopUpButton".into(), title: "Degree".into() }));
    }

    #[test]
    fn look_alikes_are_told_apart_by_the_element_then_by_its_id_in_the_markup_and_never_guessed() {
        let mut t = RefTable::default();
        t.note_read("Chrome", false, &page(None, &[("Country", "a#phone"), ("Country", "b#home"), ("Country", "c")]));
        let (phone, home, third) = (t.name("Chrome", "0.0"), t.name("Chrome", "0.1"), t.name("Chrome", "0.2"));
        // the first was removed, the second drawn again (a new element, the same id), the third is untouched, and one was added
        t.note_read("Chrome", false, &page(None, &[("Country", "d#home"), ("Country", "c"), ("Country", "e")]));
        assert_eq!(t.aim(&third, None), at("0.1"));
        assert_eq!(t.aim(&home, None), at("0.0"));
        assert!(matches!(t.aim(&phone, None), Ok(Aim::Lost { .. })), "three before and three after is not the same three");
        // all of them drawn again with nothing to tell them by: the order is all there is, and it is enough
        t.note_read("Chrome", false, &page(None, &[("Country", "x"), ("Country", "y"), ("Country", "z")]));
        assert_eq!(t.aim(&third, None), at("0.2"));
    }

    #[test]
    fn an_element_the_page_names_keeps_its_ref_when_it_moves_and_its_place_gets_another() {
        let mut t = RefTable::default();
        t.note_read("Chrome", false, &page(None, &[("School", "s"), ("Degree", "d")]));
        let (school, degree) = (t.name("Chrome", "0.0"), t.name("Chrome", "0.1"));
        t.note_read("Chrome", false, &page(None, &[("New", "n"), ("School", "s"), ("Degree", "d")]));
        assert_eq!(t.name("Chrome", "0.1"), school);
        assert_eq!(t.name("Chrome", "0.2"), degree);
        assert!(![school, degree].contains(&t.name("Chrome", "0.0")));
    }

    #[test]
    fn a_ref_from_a_read_too_old_to_be_kept_is_refused() {
        let mut t = RefTable::default();
        t.note_read("Chrome", false, &page(None, &[("School", "")]));
        let r = t.name("Chrome", "0.0");
        for i in 0..(MAX_FRAMES + 1) { t.note_read("Chrome", false, &page(Some(&format!("{i}")), &[("School", "")])); }
        assert!(matches!(t.aim(&r, None), Ok(Aim::Lost { .. })));
        assert!(t.frames.len() <= MAX_FRAMES);
    }

    #[test]
    fn a_desktop_app_keeps_no_reads_and_its_refs_are_positions() {
        let mut t = RefTable::default();
        assert_eq!(t.note_read("Finder", false, &page(None, &[("A", "")])), None);
        let r = t.name("Finder", "0.0");
        assert_eq!(t.aim(&r, Some("Finder")), at("0.0"));
    }

    #[test]
    fn an_answer_calls_an_element_what_the_call_did() {
        let mut t = RefTable::default();
        t.new_call();
        t.note_called("Chrome", "0.7", "e3");
        assert_eq!(t.called("Chrome", "0.7"), "e3");
        t.new_call();
        assert_ne!(t.called("Chrome", "0.7"), "e3");
    }

    #[test]
    fn a_bare_position_is_one_of_the_read_that_was_shown() {
        let mut t = RefTable::default();
        t.note_read("Chrome", false, &page(None, &[("School", "s"), ("Degree", "d")]));
        assert_eq!(t.aim_position("0.1", "Chrome"), Aim::At("0.1".into()), "nothing was shown yet: as it is");
        t.note_shown("Chrome");
        t.note_read("Chrome", false, &page(Some("1 chosen"), &[("School", "s"), ("Degree", "d")]));
        assert_eq!(t.aim_position("0.1", "Chrome"), Aim::At("0.2".into()));
        t.positions_turned(true);
        assert_eq!(t.aim_position("0.1", "Chrome"), Aim::At("0.1".into()), "turned already");
        t.positions_turned(false);
        t.note_read("Chrome", false, &page(None, &[("School", "s")]));
        assert!(matches!(t.aim_position("0.1", "Chrome"), Aim::Lost { .. }));
        assert_eq!(t.aim_position("0.7", "Chrome"), Aim::At("0.7".into()), "never shown: the engine says what is there");
    }

    #[test]
    fn what_changed_on_a_page_is_told_against_the_read_the_number_was_given_to() {
        let mut t = RefTable::default();
        let many: Vec<(String, String)> = (0..30).map(|i| (format!("Question number {i}"), format!("k{i}"))).collect();
        let list = |skip: usize| many.iter().enumerate().filter(|(i, _)| *i != skip).map(|(_, (l, k))| (l.as_str(), k.as_str())).collect::<Vec<_>>();
        let mut first = page(None, &list(99));
        first.note = Some("hint: this app is a browser".into());
        let TreeRead::Full { version: Some(v), tree } = t.number("Chrome", false, first, None) else { panic!("a whole read") };
        assert_eq!(tree.note.as_deref(), Some("hint: this app is a browser"), "said with the read");
        t.note_read("Chrome", false, &page(Some("on the way"), &list(99))); // a read nobody was shown changes no number
        let TreeRead::Delta { base, delta, .. } = t.number("Chrome", false, page(None, &list(3)), Some(Base::Version(v))) else { panic!("only what changed") };
        assert_eq!((base, delta.removed.len(), delta.changed.len(), delta.added.len()), (v, 1, 0, 0), "{delta:?}");
        assert!(t.read_numbered("Chrome", v).is_some());
    }
}
