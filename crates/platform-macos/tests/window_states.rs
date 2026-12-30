//! The native tools against a real window in every state a person leaves one in (docs/manual-tests.md, "Window states"). Live and
//! ignored by default: it needs a Mac with a desktop session, Accessibility and `swiftc`, and opens windows of a throwaway app.
//!
//! ```text
//! cargo test -p deskhand-platform-macos --test window_states -- --ignored --test-threads=1
//! DESKHAND_LIVE_FRONT=1 cargo test ...   also the states that need the front for some seconds (another Space, full screen)
//! ```
//!
//! What a tool says it did is not believed: the fixture writes a line for everything that reaches it, and every check is on those.
#![cfg(target_os = "macos")]
use deskhand_core::{Action, Button, ElementId, ErrorCode, Node, Outcome, Platform, Pointer, ScrollUnit, Spot};
use deskhand_platform_macos::MacPlatform;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

const APP: &str = "DeskhandFixture";
fn wait(ms: u64) { std::thread::sleep(Duration::from_millis(ms)) }
fn run(cmd: &str, args: &[&str]) -> String { String::from_utf8_lossy(&Command::new(cmd).args(args).output().expect(cmd).stdout).into_owned() }

/// The fixture as two apps, so one can lie over the other: built once per run, into a new folder.
fn bundles() -> &'static Path {
    static DIR: OnceLock<PathBuf> = OnceLock::new();
    DIR.get_or_init(|| {
        let dir = std::env::temp_dir().join("deskhand-fixture");
        std::fs::create_dir_all(&dir).unwrap();
        let bin = dir.join("fixture");
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixture/Fixture.swift");
        assert!(Command::new("swiftc").arg("-O").arg("-o").arg(&bin).arg(src).status().unwrap().success(), "swiftc");
        for name in [APP, "DeskhandCover"] {
            let c = dir.join(format!("{name}.app/Contents"));
            std::fs::create_dir_all(c.join("MacOS")).unwrap();
            std::fs::copy(&bin, c.join("MacOS").join(name)).unwrap();
            std::fs::write(c.join("Info.plist"), format!("<?xml version=\"1.0\" encoding=\"UTF-8\"?><plist version=\"1.0\"><dict><key>CFBundleExecutable</key><string>{name}</string><key>CFBundleIdentifier</key><string>dev.deskhand.{name}</string><key>CFBundleName</key><string>{name}</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>")).unwrap();
        }
        dir
    })
}

/// One running fixture, started in the background through Launch Services and killed when dropped.
struct App { pid: i32, stdin: std::fs::File, log: Arc<Mutex<Vec<String>>> }

impl App {
    fn start(name: &str, args: &[&str]) -> App {
        static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let io = bundles().join(format!("io{}", N.fetch_add(1, std::sync::atomic::Ordering::Relaxed)));
        let (i, o) = (io.with_extension("in"), io.with_extension("out"));
        run("mkfifo", &[i.to_str().unwrap()]);
        std::fs::write(&o, "").unwrap();
        let app = bundles().join(format!("{name}.app"));
        let mut open = Command::new("open");
        open.args(["-g", "-n", "-i"]).arg(&i).arg("-o").arg(&o).arg(app).arg("--args").args(args);
        assert!(open.status().unwrap().success());
        let stdin = std::fs::OpenOptions::new().write(true).open(&i).unwrap();
        let log = Arc::new(Mutex::new(vec![]));
        let (sink, out) = (Arc::clone(&log), std::fs::File::open(&o).unwrap());
        std::thread::spawn(move || {
            let (mut r, mut line) = (BufReader::new(out), String::new());
            loop {
                match r.read_line(&mut line) {
                    Ok(0) => wait(10),
                    Ok(_) if line.ends_with('\n') => { sink.lock().unwrap().push(line.trim_end().to_string()); line.clear(); }
                    Ok(_) => {}
                    Err(_) => return,
                }
            }
        });
        let mut a = App { pid: 0, stdin, log };
        let ready = a.saw(0, "ready pid=", 10_000).expect("the fixture started");
        a.pid = ready.trim_start_matches("ready pid=").parse().unwrap();
        wait(500);
        a
    }
    fn mark(&self) -> usize { self.log.lock().unwrap().len() }
    fn since(&self, mark: usize) -> Vec<String> { self.log.lock().unwrap()[mark..].to_vec() }
    /// The first line since `mark` that starts with `what`.
    fn saw(&self, mark: usize, what: &str, ms: u64) -> Option<String> {
        let t = Instant::now();
        loop {
            if let Some(l) = self.since(mark).into_iter().find(|l| l.starts_with(what)) { return Some(l); }
            if t.elapsed() > Duration::from_millis(ms) { return None; }
            wait(10);
        }
    }
    fn tell(&mut self, cmd: &str, settle: u64) {
        let m = self.mark();
        writeln!(self.stdin, "{cmd}").unwrap();
        self.saw(m, &format!("did {cmd}"), 3000).unwrap_or_else(|| panic!("the fixture did not do {cmd:?}"));
        wait(settle);
    }
    fn state(&mut self) -> String { let m = self.mark(); self.tell("state 1", 0); self.saw(m, "state ", 500).unwrap() }
    fn signal(&self, s: &str) { run("kill", &[s, &self.pid.to_string()]); }
}
impl Drop for App { fn drop(&mut self) { self.signal("-CONT"); self.signal("-KILL"); wait(200); } }

fn tree() -> Node { MacPlatform.tree_view(APP, false).unwrap() }
fn find(n: &Node, role: &str, title: &str) -> Option<Node> {
    if n.role == role && n.title == title { return Some(n.clone()); }
    n.children.iter().find_map(|c| find(c, role, title))
}
fn el(role: &str, title: &str) -> Node { find(&tree(), role, title).unwrap_or_else(|| panic!("no {role} {title:?}")) }
fn on(n: &Node) -> Spot { Spot::Element(ElementId(n.id.clone())) }
fn click(at: Spot, button: Button, count: u8) -> Action { Action::Pointer(Pointer::Click { at, button, count }) }
fn act(a: &Action) -> Result<Outcome, ErrorCode> { MacPlatform.act(APP, a) }
fn front() -> Option<String> { MacPlatform.frontmost() }

/// Everything a pointer and a keyboard do, on a window that draws. The front app must be the same after each.
fn all_input_lands(f: &mut App, state: &str) {
    let before = front();
    let check = |what: &str, a: Action, want: &str| {
        let m = f.mark();
        let r = act(&a);
        assert!(f.saw(m, want, 1000).is_some(), "{state}: {what}: {r:?}, the app saw {:?}", f.since(m));
        assert_eq!(front(), before, "{state}: {what} moved the front");
    };
    let canvas = el("AXImage", "canvas 1");
    let (x, y) = canvas.bounds.unwrap().center();
    let at = || Spot::Point { x, y };
    check("click on an element", click(on(&el("AXButton", "Push 1")), Button::Left, 1), "push 1");
    check("click on a toggle", click(on(&el("AXCheckBox", "Check 1")), Button::Left, 1), "check 1=");
    check("click at a point", click(at(), Button::Left, 1), "canvas1 down");
    check("double click", click(at(), Button::Left, 2), "canvas1 up 115,150 n=2");
    check("right click", click(at(), Button::Right, 1), "canvas1 right");
    check("drag", Action::Pointer(Pointer::Drag { from: at(), to: Spot::Point { x: x + 40, y: y + 40 } }), "canvas1 up 155,190");
    check("scroll", Action::Pointer(Pointer::Scroll { at: Spot::Point { x: x - 250, y }, dx: 0, dy: 5, unit: ScrollUnit::Lines }), "scrolled1");
    act(&Action::SetValue(ElementId(el("AXTextField", "field 1").id), "hello".into())).unwrap();
    act(&Action::Perform(ElementId(el("AXTextField", "field 1").id), deskhand_core::Verb::Focus)).unwrap();
    act(&Action::Key("cmd+a".into())).unwrap();
    act(&Action::Key("z".into())).unwrap();
    wait(100);
    let s = f.state();
    assert!(s.contains("field=z frame"), "{state}: cmd+a then z must replace the text: {s}");
    assert_eq!(front(), before, "{state}: the keys moved the front");
}

#[test]
#[ignore = "live: opens windows of a throwaway app"]
fn a_window_behind_others_takes_all_input_and_nothing_comes_forward() {
    let mut f = App::start(APP, &[]);
    all_input_lands(&mut f, "behind");
}

#[test]
#[ignore = "live: opens windows of a throwaway app"]
fn a_covered_window_takes_all_input_even_where_views_ignore_a_first_click_and_the_cover_gets_none() {
    let mut f = App::start(APP, &["--no-first-mouse"]);
    let cover = App::start("DeskhandCover", &["--cover"]);
    let m = cover.mark();
    all_input_lands(&mut f, "covered");
    assert_eq!(cover.since(m), Vec::<String>::new(), "nothing reaches the window on top");
}

#[test]
#[ignore = "live: opens windows of a throwaway app"]
fn a_window_that_is_not_drawn_is_used_through_accessibility_or_refused_with_a_reason() {
    for (cmd, word) in [("minimize 1", "minimized"), ("hide", "hidden")] {
        let mut f = App::start(APP, &[]);
        f.tell(cmd, 1200);
        let m = f.mark();
        act(&click(on(&el("AXButton", "Push 1")), Button::Left, 1)).unwrap();
        assert!(f.saw(m, "push 1", 500).is_some(), "{word}");
        let (x, y) = el("AXImage", "canvas 1").bounds.unwrap().center();
        let m = f.mark();
        assert_eq!(act(&click(Spot::Point { x, y }, Button::Left, 1)).unwrap_err(), ErrorCode::Conflict, "{word}");
        let why = MacPlatform.unavailable_detail(APP).unwrap();
        assert!(why.contains(word) && why.contains("Nothing was sent"), "{why}");
        let r = act(&Action::Pointer(Pointer::Scroll { at: Spot::Point { x: x - 250, y }, dx: 0, dy: 5, unit: ScrollUnit::Lines })).unwrap();
        assert!(r.verified && f.saw(m, "scrolled1", 500).is_some(), "{word}: {r:?}");
        assert!(!f.since(m).iter().any(|l| l.starts_with("canvas")), "{word}");
    }
}

#[test]
#[ignore = "live: opens windows of a throwaway app"]
fn each_of_several_windows_is_told_from_the_others_and_a_closed_one_is_gone() {
    let mut f = App::start(APP, &["--windows", "3"]);
    for i in 1..=3 {
        let m = f.mark();
        act(&click(on(&el("AXButton", &format!("Push {i}"))), Button::Left, 1)).unwrap();
        assert!(f.saw(m, &format!("push {i}"), 1000).is_some(), "window {i}: {:?}", f.since(m));
    }
    let stale = el("AXButton", "Push 2");
    f.tell("close 2", 300);
    assert!(find(&tree(), "AXButton", "Push 2").is_none());
    let m = f.mark();
    let _ = act(&click(on(&stale), Button::Left, 1));
    wait(300);
    assert!(!f.since(m).iter().any(|l| l == "push 2"), "a closed window is not clicked");
}

#[test]
#[ignore = "live: opens windows of a throwaway app"]
fn a_window_that_moved_is_hit_where_it_is_and_a_sheet_takes_clicks() {
    let mut f = App::start(APP, &[]);
    let push = el("AXButton", "Push 1");
    let old = push.bounds.unwrap().center();
    f.tell("move 1 700 100", 200);
    let m = f.mark();
    act(&click(on(&push), Button::Left, 1)).unwrap();
    assert!(f.saw(m, "push 1", 1000).is_some());
    let m = f.mark();
    assert_eq!(act(&click(Spot::Point { x: old.0, y: old.1 }, Button::Left, 1)).unwrap_err(), ErrorCode::InvalidInput, "where it was");
    f.tell("sheet", 600);
    act(&click(on(&el("AXButton", "Sheet OK")), Button::Left, 1)).unwrap();
    assert!(f.saw(m, "push sheet", 1000).is_some(), "{:?}", f.since(m));
}

#[test]
#[ignore = "live: opens windows of a throwaway app"]
fn a_hung_app_is_sent_nothing_that_it_would_do_later() {
    let f = App::start(APP, &[]);
    let (x, y) = el("AXImage", "canvas 1").bounds.unwrap().center();
    f.signal("-STOP");
    wait(200);
    let m = f.mark();
    for a in [click(Spot::Point { x, y }, Button::Left, 1), Action::Key("x".into())] { assert_eq!(act(&a).unwrap_err(), ErrorCode::Unavailable); }
    f.signal("-CONT");
    wait(1000);
    assert_eq!(f.since(m), Vec::<String>::new());
    act(&click(Spot::Point { x, y }, Button::Left, 1)).unwrap();
    assert!(f.saw(m, "canvas1 down", 1000).is_some(), "it works again once it answers");
}

#[test]
#[ignore = "live: takes the front for some seconds; only with DESKHAND_LIVE_FRONT=1"]
fn a_window_on_another_space_takes_all_input_and_the_space_in_front_stays() {
    if std::env::var("DESKHAND_LIVE_FRONT").as_deref() != Ok("1") { eprintln!("skipped: DESKHAND_LIVE_FRONT=1 is not set"); return; }
    let was = front().unwrap();
    let mut f = App::start(APP, &[]);
    let mut cover = App::start("DeskhandCover", &["--cover", "--x", "700"]);
    MacPlatform.act("DeskhandCover", &Action::Activate).unwrap();
    cover.tell("fullscreen 1", 2000);
    let m = cover.mark();
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        assert!(cover.state().contains("onspace=true") && f.state().contains("onspace=false"));
        all_input_lands(&mut f, "another Space");
        assert!(!cover.since(m).iter().any(|l| l == "inactive"), "{:?}", cover.since(m));
    }));
    cover.tell("fullscreen 1", 2000);
    drop((f, cover));
    MacPlatform.hand_front_back(&was);
    if let Err(e) = result { std::panic::resume_unwind(e); }
}
