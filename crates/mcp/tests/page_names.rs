//! What a name (`e12`) of a page's element means after the page drew itself again: the element it was printed for, wherever it is now, or
//! nothing. And that a browser's two names (`Chrome`, `Google Chrome`) are one browser for a caller that mixes them.
use deskhand_core::{Action, CapResult, Capability, ElementId, Engine, ErrorCode, Node, Outcome, Platform, Policy};
use deskhand_mcp::{handle, Local};
use serde_json::{json, Value};
use std::cell::RefCell;
use std::rc::Rc;

/// A page as its controls: (role, label, key).
type Controls = Vec<(&'static str, &'static str, &'static str)>;

#[derive(Default)]
struct World {
    page: Controls,
    /// The page after the next action (a form that draws itself again).
    next: Option<Controls>,
    acted: Vec<(String, String)>,
}

struct Browser(Rc<RefCell<World>>);

fn outline(app: &str, controls: &Controls) -> Node {
    let kids = controls.iter().map(|(r, l, k)| { let n = Node::new("", *r).with_title(*l); let n = if *r == "AXTextField" { n.with_value("") } else { n }; if k.is_empty() { n } else { n.with_key(*k) } }).collect();
    let mut t = Node::new("", "AXApplication").with_title(app).with_children(vec![Node::new("", "AXWebArea").with_title("Apply").with_value("https://a.test/").with_children(kids)]);
    t.assign_ids();
    t
}
/// The browser's own window, under its desktop name.
fn window() -> Node { outline("Google Chrome", &vec![("AXButton", "Back", ""), ("AXTextField", "Address", "")]) }

impl Platform for Browser {
    fn tree(&self, app: &str) -> Result<Node, ErrorCode> {
        match app { "Chrome" => Ok(outline(app, &self.0.borrow().page)), "Google Chrome" => Ok(window()), _ => Err(ErrorCode::NotFound) }
    }
    fn act(&self, app: &str, a: &Action) -> Result<Outcome, ErrorCode> {
        let (Action::Click(ElementId(id)) | Action::SetValue(ElementId(id), _)) = a else { return Err(ErrorCode::Unsupported) };
        let t = self.tree(app)?;
        let n = t.find_by_id(id).ok_or(ErrorCode::NotFound)?;
        let mut w = self.0.borrow_mut();
        w.acted.push((app.to_string(), n.title.clone()));
        if let Some(p) = w.next.take() { w.page = p; }
        Ok(Outcome::new("did it", true))
    }
    fn capability(&self, _: &Capability) -> Result<CapResult, ErrorCode> { Err(ErrorCode::Unsupported) }
}

fn start(page: Controls) -> (Local<Browser>, Rc<RefCell<World>>) {
    let w = Rc::new(RefCell::new(World { page, ..World::default() }));
    (Local(Engine::new(Browser(w.clone()), Policy::deny(vec![])).with_self_heal(true)), w)
}
fn call(b: &mut Local<Browser>, name: &str, args: Value) -> (String, bool) {
    let req = json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args}});
    let v: Value = serde_json::from_str(&handle(b, &req.to_string()).unwrap()).unwrap();
    (v["result"]["content"][0]["text"].as_str().unwrap().to_string(), v["result"]["isError"].as_bool().unwrap())
}
fn named(text: &str, label: &str, nth: usize) -> String {
    text.lines().filter(|l| l.contains(&format!("\"{label}\""))).nth(nth).unwrap_or_else(|| panic!("no {label} in {text}")).split_whitespace().next().unwrap().to_string()
}
fn acted(w: &Rc<RefCell<World>>) -> Vec<String> { w.borrow().acted.iter().map(|(a, t)| format!("{a}: {t}")).collect() }

const FORM: [(&str, &str, &str); 4] = [("AXPopUpButton", "Country", "s.1#phone"), ("AXPopUpButton", "Country", "s.2#home"), ("AXPopUpButton", "Degree", "s.3#degree"), ("AXButton", "Submit", "s.4")];

#[test]
fn names_from_one_read_keep_naming_their_elements_through_reads_nobody_was_shown() {
    let (mut b, w) = start(FORM.to_vec());
    let (t, _) = call(&mut b, "read_tree", json!({"app": "Chrome"}));
    let (home, degree) = (named(&t, "Country", 1), named(&t, "Degree", 0));
    // a press draws a line above everything and makes the first two again (new elements, the same ids in the markup), and `find` reads
    // the page without showing any of it
    w.borrow_mut().next = Some(vec![("AXButton", "Clear", "s.9"), ("AXPopUpButton", "Country", "s.7#phone"), ("AXPopUpButton", "Country", "s.8#home"), ("AXPopUpButton", "Degree", "s.3#degree"), ("AXButton", "Submit", "s.4")]);
    assert!(!call(&mut b, "press", json!({"app": "Chrome", "id": degree})).1);
    call(&mut b, "find", json!({"app": "Chrome", "text": "nothing like it"}));
    let (t, e) = call(&mut b, "press", json!({"app": "Chrome", "id": degree}));
    assert!(!e, "{t}");
    let (t, e) = call(&mut b, "press", json!({"app": "Chrome", "id": home}));
    assert!(!e, "{t}");
    assert_eq!(acted(&w), ["Chrome: Degree", "Chrome: Degree", "Chrome: Country"]);
}

#[test]
fn a_name_whose_element_is_gone_or_cannot_be_told_is_refused_and_nothing_is_done() {
    let (mut b, w) = start(FORM.to_vec());
    let (t, _) = call(&mut b, "read_tree", json!({"app": "Chrome"}));
    let (phone, degree) = (named(&t, "Country", 0), named(&t, "Degree", 0));
    // one Country is left, and nothing says which: made again, with no id
    w.borrow_mut().page = vec![("AXPopUpButton", "Country", "s.7"), ("AXButton", "Submit", "s.4")];
    for id in [&degree, &phone] {
        let (t, e) = call(&mut b, "press", json!({"app": "Chrome", "id": id}));
        assert!(e && t.starts_with("error: not_found"), "{t}");
        // and the same once the session has read the page again without showing it
        call(&mut b, "find", json!({"app": "Chrome", "text": "nothing like it"}));
        let (t, e) = call(&mut b, "press", json!({"app": "Chrome", "id": id}));
        assert!(e && t.starts_with("error: not_found") && t.contains("Read the page again"), "{t}");
    }
    assert!(w.borrow().acted.is_empty(), "{:?}", acted(&w));
}

#[test]
fn a_bare_position_means_what_stood_there_in_the_read_that_was_shown() {
    let (mut b, w) = start(FORM.to_vec());
    call(&mut b, "read_tree", json!({"app": "Chrome"}));
    w.borrow_mut().page.insert(0, ("AXButton", "Clear", "s.9"));
    call(&mut b, "find", json!({"app": "Chrome", "text": "nothing like it"}));
    let (t, e) = call(&mut b, "press", json!({"app": "Chrome", "id": "0.2"}));
    assert!(!e, "{t}");
    assert_eq!(acted(&w), ["Chrome: Degree"], "not the Country that stands at 0.2 now");
}

#[test]
fn a_step_after_one_that_moved_the_page_acts_on_the_element_it_named() {
    let (mut b, w) = start(FORM.to_vec());
    let (t, _) = call(&mut b, "read_tree", json!({"app": "Chrome"}));
    let (phone, degree) = (named(&t, "Country", 0), named(&t, "Degree", 0));
    w.borrow_mut().next = Some(vec![("AXButton", "Clear", "s.9"), FORM[0], FORM[1], FORM[2], FORM[3]]);
    // the first step's `expect` reads the page as it is after it
    let (t, e) = call(&mut b, "run_steps", json!({"app": "Chrome", "steps": [
        {"tool": "press", "id": phone, "expect": {"element_exists": {"role": "Button", "title": "Clear"}}}, {"tool": "press", "id": degree}]}));
    assert!(!e, "{t}");
    assert_eq!(acted(&w), ["Chrome: Country", "Chrome: Degree"]);
    // and a step whose element went with the one before it stops the batch
    let (t, _) = call(&mut b, "read_tree", json!({"app": "Chrome"}));
    let (phone, degree) = (named(&t, "Country", 0), named(&t, "Degree", 0));
    w.borrow_mut().next = Some(vec![FORM[0], FORM[1], FORM[3]]);
    w.borrow_mut().acted.clear();
    let (t, e) = call(&mut b, "run_steps", json!({"app": "Chrome", "steps": [
        {"tool": "press", "id": phone, "expect": {"element_absent": {"role": "Button", "title": "Clear"}}}, {"tool": "press", "id": degree}]}));
    assert!(e && t.contains("stopped at step 2") && t.contains("not_found"), "{t}");
    assert_eq!(acted(&w), ["Chrome: Country"]);
}

#[test]
fn an_element_read_under_one_name_of_a_browser_is_pressed_under_the_other() {
    let (mut b, w) = start(FORM.to_vec());
    let (t, _) = call(&mut b, "read_tree", json!({"app": "Chrome"}));
    let (t, e) = call(&mut b, "press", json!({"app": "Google Chrome", "id": named(&t, "Degree", 0)}));
    assert!(!e, "{t}");
    let (t, _) = call(&mut b, "read_tree", json!({"app": "Google Chrome"}));
    let back = named(&t, "Back", 0);
    let (t, e) = call(&mut b, "press", json!({"app": "Chrome", "id": back}));
    assert!(!e, "{t}");
    assert_eq!(acted(&w), ["Chrome: Degree", "Google Chrome: Back"], "each in the app it was read in");
    // a tool for pages has nothing to do with the window's own controls, and says so
    let (t, e) = call(&mut b, "browser_fill", json!({"app": "Chrome", "id": back, "text": "x"}));
    assert!(e && t.starts_with("error: invalid_input") && t.contains("browser's own window"), "{t}");
    // another app is still another app
    let (t, e) = call(&mut b, "press", json!({"app": "TextEdit", "id": back}));
    assert!(e && t.contains("names an element of Google Chrome, not of TextEdit"), "{t}");
    assert_eq!(w.borrow().acted.len(), 2);
}

#[test]
fn what_the_browsers_window_does_not_have_is_looked_for_in_its_page() {
    let (mut b, w) = start(FORM.to_vec());
    let (t, e) = call(&mut b, "press", json!({"app": "Google Chrome", "role": "PopUpButton", "title": "Degree"}));
    assert!(!e && t.contains("in the page, which is app \"Chrome\""), "{t}");
    let (t, _) = call(&mut b, "find", json!({"app": "Google Chrome", "text": "Degree"}));
    assert!(t.contains("PopUpButton \"Degree\"") && t.contains("app \"Chrome\""), "{t}");
    // the window's own control stays the window's, and what neither has is not found
    assert!(!call(&mut b, "press", json!({"app": "Google Chrome", "role": "Button", "title": "Back"})).1);
    let (t, e) = call(&mut b, "press", json!({"app": "Google Chrome", "role": "Button", "title": "Nope"}));
    assert!(e && t.starts_with("error: not_found"), "{t}");
    assert_eq!(acted(&w), ["Chrome: Degree", "Google Chrome: Back"]);
}
