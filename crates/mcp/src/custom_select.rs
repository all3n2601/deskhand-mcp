//! `browser_select_option` on a dropdown the page built (a React-style combobox, a `ul`/`li` list behind a button, a typeahead): there
//! is no `<select>` to set, so it is chosen the way a person would, in steps that are each an ordinary engine action:
//!
//! 1. press the control (`press`: the risky-label check, approvals, budgets, the stop and the audit log, as for any press), and take
//!    the option from the list that shows, if it is there;
//! 2. if it is not and the control takes typing, put the label in it (`set_value`: the secret guard refuses a password, a code or a
//!    card field) so the list filters to it, and wait for a list that is fetched; a label the list's own filter finds nothing for is
//!    tried by its beginning ("Master's" by "Master": the page may write another apostrophe). The option must fit the whole label asked
//!    for, whatever was typed. If no list shows at all, press Down (`press_key`) as a keyboard user would;
//! 3. read the options the list shows (`BrowserOp::Dropdown`, read-only), pick one by its whole visible label here, find it again by
//!    that label in the list as it is right before the press (`pin`: exactly one option must have it, still enabled), and press it
//!    (`press`, judged by the option's own whole label; the page agent refuses the press if, as it is made, the element is not the
//!    pinned option, still in the list, saying the same words);
//! 4. read what the control shows, close the list with Escape if it stayed open, and say whether the choice took. A control that shows a
//!    shorter form of the label ("+1" for "United States +1") is opened once more to see which option the list marks as chosen.
//!
//! The page redraws itself at every one of these steps, so the control and the options are followed as elements (`key`, a name the page
//! agent gives an element for as long as it exists), never as positions remembered from an earlier step.
//!
//! A rule that would ask a person about one of the steps makes the call refuse before anything is done (as `browser_press_key` with
//! an `id` does): the steps are then made one at a time, each asked about on its own. Nothing here submits a form: a control or an
//! option that is a submit button is never pressed, and no step presses Enter.
use crate::backend::Backend;
use crate::tools::{run_action_plain, view, where_now, ToolResult};
use deskhand_core::{quote, Node, token, Action, BrowserOp, CapResult, Capability, DropdownOption, DropdownState, ElementId, ErrorCode, PlanVerdict};

/// How long to wait for a list to show after a step, in milliseconds.
const LIST_WAIT_MS: u32 = 1500;
/// How long a list is given to change into one that has the option: from the last change seen in it, and in all, while it says it is
/// loading. In a background tab the page's own timers run once a second at best, so a filter that waits for a pause in the typing is late.
const STILL_MS: u64 = 1200;
const STILL_HIDDEN_MS: u64 = 3500;
const LOADING_MS: u64 = 12_000;
/// Between two looks at a list that is being waited for.
const LOOK_MS: u64 = 250;
/// The most labels a refusal lists.
const SHOWN_IN_ERROR: usize = 20;
/// The most characters of a label shown to the model (a label is matched and judged whole; only what is shown is shortened).
const SHOWN_LABEL: usize = 120;

/// A label as shown to the model: quoted, and shortened past `SHOWN_LABEL` characters.
pub(crate) fn said(label: &str) -> String {
    if label.chars().count() <= SHOWN_LABEL { return quote(label); }
    quote(&format!("{}…", label.chars().take(SHOWN_LABEL - 1).collect::<String>()))
}

/// Which option a label names.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Pick<'a> {
    One(&'a DropdownOption),
    /// More than one option fits at the first tier that has any.
    Ambiguous(Vec<&'a DropdownOption>),
    Missing,
}

/// Case, runs of white space, and which of the alike quotes and dashes a page writes do not matter.
fn norm(s: &str) -> String {
    let same: String = s.chars().map(|c| match c {
        '\u{2018}' | '\u{2019}' | '\u{02BC}' | '\u{2032}' | '`' | '\u{00B4}' => '\'',
        '\u{201C}' | '\u{201D}' | '\u{2033}' => '"',
        '\u{2010}'..='\u{2015}' | '\u{2212}' => '-',
        c => c,
    }).collect();
    same.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

/// The label a model means: what it read is printed with `\u{27}` for an apostrophe, and it may send that back as it is.
fn meant(want: &str) -> String {
    let mut out = String::new();
    let mut rest = want;
    while let Some(i) = rest.find("\\u{") {
        let tail = &rest[i + 3..];
        let c = tail.find('}').and_then(|end| u32::from_str_radix(&tail[..end], 16).ok().and_then(char::from_u32).filter(|c| !c.is_control()).map(|c| (c, end)));
        out.push_str(&rest[..i]);
        match c { Some((c, end)) => { out.push(c); rest = &tail[end + 1..]; } None => { out.push_str("\\u{"); rest = tail; } }
    }
    out.push_str(rest);
    out
}

/// What to type to find `want` in a list that filters: the label, then its beginning (what is before a quote, a comma or a bracket: the
/// page may write that part another way), then its first word. Only what is typed gets shorter, never what an option has to fit.
fn queries(want: &str) -> Vec<String> {
    let whole = want.trim().trim_end_matches('\u{2026}').trim().to_string();
    let start = whole.split(['\'', '\u{2018}', '\u{2019}', '"', '\u{201C}', ',', '(', '/', ':', ';']).next().unwrap_or_default().trim().to_string();
    let word = whole.split_whitespace().next().unwrap_or_default().trim_matches(|c: char| !c.is_alphanumeric()).to_string();
    let mut out = vec![whole];
    for q in [start, word] { if q.chars().count() >= 3 && !out.contains(&q) { out.push(q); } }
    out
}

/// The option `want` names: the one whose label is it (any case), else the only one whose label starts with it, else the only one
/// whose label contains it. Two at the first tier that has any is ambiguous, whatever the later tiers say: "New York" names the
/// option "New York" even beside "New York City", and "New" names neither.
pub(crate) fn choose<'a>(options: &'a [DropdownOption], want: &str) -> Pick<'a> {
    let w = norm(want);
    if w.is_empty() { return Pick::Missing; }
    // a long label is shown cut, with a "…" at its end: sent back so, it is the beginning of the label
    let part = w.strip_suffix('\u{2026}').map_or(w.as_str(), str::trim_end);
    if part.is_empty() { return Pick::Missing; }
    let tiers: [&dyn Fn(&str) -> bool; 3] = [&|l: &str| l == w, &|l: &str| l.starts_with(part), &|l: &str| l.contains(part)];
    for fits in tiers {
        let hits: Vec<&DropdownOption> = options.iter().filter(|o| fits(&norm(&o.label))).collect();
        match hits.len() {
            0 => continue,
            1 => return Pick::One(hits[0]),
            _ => return Pick::Ambiguous(hits),
        }
    }
    Pick::Missing
}

/// Whether what the control shows is the option that was pressed: the label itself, or a value that holds it ("State: Ohio").
pub(crate) fn shows(value: &str, label: &str) -> bool {
    let (v, l) = (norm(value), norm(label));
    !l.is_empty() && (v == l || v.contains(&l))
}

/// Whether what the control shows is a shorter form of the label: whole words of it, one after the other ("+ 1" for "United States +1",
/// "US" for "US (United States)"). Not proof by itself: "+1" is Canada too.
fn short_form(value: &str, label: &str) -> bool {
    fn words(s: &str) -> Vec<String> {
        let mut out: Vec<String> = vec![];
        let mut last = ' ';
        for c in norm(s).chars() {
            // letters and digits make words; a plus is part of the number after it, and any other sign says nothing
            if c.is_alphanumeric() { if last.is_alphanumeric() { out.last_mut().expect("a word was begun").push(c); } else { out.push(c.to_string()); } }
            last = c;
        }
        out
    }
    let (v, l) = (words(value), words(label));
    !v.is_empty() && v.len() <= l.len() && l.windows(v.len()).any(|w| w == v.as_slice())
}

/// Up to `SHOWN_IN_ERROR` labels, quoted, with the disabled ones marked and the rest counted.
pub(crate) fn labels(options: &[&DropdownOption], more: u32) -> String {
    let mut s = options.iter().take(SHOWN_IN_ERROR).map(|o| format!("{}{}", said(&o.label), if o.disabled { " [disabled]" } else { "" })).collect::<Vec<_>>().join(", ");
    let rest = options.len().saturating_sub(SHOWN_IN_ERROR) + more as usize;
    if rest > 0 { s.push_str(&format!(" (and {rest} more not listed)")); }
    if s.is_empty() { s.push_str("(no options)"); }
    s
}

/// Whether a list that has shown is only the page saying it is still fetching its options ("Loading...", "Searching..."): a list that
/// loads from a server (a location search, a school list) shows that first, and the options replace it a few seconds later.
fn loading(s: &DropdownState) -> bool {
    !s.options.is_empty() && s.options.iter().all(|o| {
        let l = o.label.trim().trim_end_matches(['.', '\u{2026}']).trim().to_lowercase();
        matches!(l.as_str(), "loading" | "searching" | "fetching" | "please wait")
    })
}

/// Whether a list that has shown is only the page saying it has nothing for what was typed, or that something has to be typed: a line in
/// an open list, not an option. (Judged only of a line that is alone. A page whose one option really says this can still be asked for it.)
fn notice(s: &DropdownState) -> bool {
    let [only] = s.options.as_slice() else { return false };
    let l = norm(&only.label);
    let l = l.trim_end_matches(['.', '!', '\u{2026}']).trim();
    ["no options", "no results", "no matches", "no matching", "no items", "no data", "nothing found", "not found", "type to search", "start typing", "please enter", "please type", "enter at least", "type at least"].iter().any(|n| l.starts_with(n))
}

type Why = fn(ErrorCode, Option<&str>) -> String;

/// The dropdown being chosen in: the element, wherever the page has it now.
struct Drop<'a, B: Backend> {
    b: &'a mut B,
    app: &'a str,
    why: Why,
    /// Where it was at the last look, a position in the outline read right after it.
    id: String,
    /// The page agent's name for the element (none from an extension from before keys: then it is followed by position and label).
    key: Option<String>,
    done: Vec<String>,
}

/// The position of the element with this name in `tree`.
fn at_key(tree: &Node, key: Option<&str>) -> Option<String> {
    let key = key?;
    if tree.key.as_deref() == Some(key) { return Some(tree.id.clone()); }
    tree.children.iter().find_map(|c| at_key(c, Some(key)))
}

impl<B: Backend> Drop<'_, B> {
    fn ask(&mut self, wait_ms: u32, done: bool, pin: Option<&str>) -> Result<DropdownState, ErrorCode> {
        let op = BrowserOp::Dropdown { id: self.id.clone(), wait_ms, done, pin: pin.map(String::from), key: self.key.clone() };
        match self.b.capability(&Capability::Browser { app: self.app.to_string(), op })? {
            CapResult::Text { text } => serde_json::from_str(&text).map_err(|_| ErrorCode::Unsupported),
            _ => Err(ErrorCode::Unsupported),
        }
    }

    /// Look at the dropdown: what it shows and, unless `done` (which ends the listing), the options of its list, waiting up to `wait_ms` for
    /// one. The outline is read right after, so that what the engine remembers the agent saw is this page (its self-heal would aim a
    /// press at whatever stood at that position in an older read), and the control's and the options' positions are taken from it.
    fn look(&mut self, wait_ms: u32, done: bool, pin: Option<&str>) -> Result<DropdownState, ToolResult> {
        let mut s = match self.ask(wait_ms, done, pin) {
            Err(ErrorCode::NotFound) => {
                // the page made it again, or moved it: looked for by what it is, and only where there is no doubt which it is
                let (id, page) = where_now(self.b, self.app, &self.id).map_err(|c| self.failure(c))?;
                self.key = page.find_by_id(&id).and_then(|n| n.key.clone());
                self.id = id;
                self.ask(wait_ms, done, pin).map_err(|c| self.failure(c))?
            }
            r => r.map_err(|c| self.failure(c))?,
        };
        if s.key.is_some() { self.key.clone_from(&s.key); }
        let page = view(self.b, self.app, false).map_err(|c| self.failure(c))?;
        match (&self.key, at_key(&page, self.key.as_deref())) {
            (_, Some(at)) => self.id = at,
            (Some(_), None) => return Err(self.failure(ErrorCode::NotFound)), // gone between the two reads: its old place is not it
            (None, None) => if let Some(at) = &s.control { self.id.clone_from(at); },
        }
        let pinned = s.pinned.take();
        s.options.retain_mut(|o| {
            let given = o.id.clone();
            if o.key.is_some() { match at_key(&page, o.key.as_deref()) { Some(at) => o.id = at, None => return false } } // gone already
            if pinned.as_deref() == Some(given.as_str()) { s.pinned = Some(o.id.clone()); }
            true
        });
        Ok(s)
    }

    fn failure(&self, c: ErrorCode) -> ToolResult { ToolResult::err((self.why)(c, Some(self.app))) }

    fn act(&mut self, a: Action) -> ToolResult { run_action_plain(self.b, self.app, a, self.why) }
    fn press(&mut self) -> ToolResult { let id = self.id.clone(); self.act(Action::Click(ElementId(id))) }
    fn type_in(&mut self, text: &str) -> ToolResult { let id = self.id.clone(); self.act(Action::SetValue(ElementId(id), text.to_string())) }

    /// The list once it has the option `want` names, or once nothing more is to be expected of it: it says it is loading for too long, or it
    /// has not changed for a while. A list being fetched shows what it had, or a "No options", before it shows what was asked for.
    fn list_for(&mut self, want: &str) -> Result<DropdownState, ToolResult> {
        use std::time::{Duration, Instant};
        let began = Instant::now();
        let mut s = self.look(LIST_WAIT_MS, false, None)?;
        let mut changed = Instant::now();
        loop {
            let still = Duration::from_millis(if s.hidden { STILL_HIDDEN_MS } else { STILL_MS });
            let enough = if loading(&s) { began.elapsed() >= Duration::from_millis(LOADING_MS) } else {
                match choose(&s.options, want) {
                    Pick::One(o) if norm(&o.label) == norm(want) => true,
                    // the only one that fits so far: another may come with what is typed being looked up
                    Pick::One(_) => changed.elapsed() >= still / 2,
                    _ => changed.elapsed() >= still || began.elapsed() >= Duration::from_millis(LOADING_MS),
                }
            };
            if enough { return Ok(s); }
            std::thread::sleep(Duration::from_millis(LOOK_MS));
            let next = self.look(LIST_WAIT_MS, false, None)?;
            let labels = |s: &DropdownState| s.options.iter().map(|o| o.label.clone()).collect::<Vec<_>>();
            if labels(&next) != labels(&s) { changed = Instant::now(); }
            s = next;
        }
    }

    /// Leave the control as it was found: its list closed (Escape, only when it is open: a dialog around the form takes it too) and what
    /// was typed to filter taken out again. The listing is forgotten. A step that is refused here changes nothing.
    fn leave(&mut self, typed: Option<&str>) {
        let Ok(mut s) = self.look(0, true, None) else { return };
        for _ in 0..2 {
            if s.open {
                let _ = self.act(Action::Key("Escape".into()));
                match self.look(0, true, None) { Ok(x) => s = x, Err(_) => return }
            }
            let Some(before) = typed else { return };
            if s.typed.as_deref().unwrap_or_default() == before { return; }
            let _ = self.type_in(before);
            match self.look(0, true, None) { Ok(x) => s = x, Err(_) => return }
        }
    }

    /// Find `option` again, by its whole label, in the list as it is now, and pin it (see `BrowserOp::Dropdown`): the id to press, or why
    /// nothing may be. Exactly one option must have the label, and it must still be one that may be pressed.
    fn recheck(&mut self, option: &DropdownOption) -> Result<String, ToolResult> {
        let now = self.look(0, false, Some(&option.label))?;
        let want = norm(&option.label);
        let same: Vec<&DropdownOption> = now.options.iter().filter(|o| norm(&o.label) == want).collect();
        let changed = |what: String| ToolResult::err(format!("error: conflict: the list changed between reading it and pressing: {what}, so nothing was pressed. Read it again and retry"));
        match (same.as_slice(), &now.pinned) {
            ([], _) => Err(changed(format!("no option is labelled {} any more", said(&option.label)))),
            ([o], Some(p)) if &o.id == p && !o.disabled && !o.submits && !o.long => Ok(p.clone()),
            ([o], _) if o.disabled => Err(changed(format!("the option {} is now disabled", said(&option.label)))),
            ([_], _) => Err(changed(format!("the option {} could not be checked", said(&option.label)))),
            (many, _) => Err(changed(format!("{} options are now labelled {}", many.len(), said(&option.label)))),
        }
    }

    /// Which option the list marks as chosen, opened once more: `Some(true)` the one with this label, `Some(false)` another, `None` when it
    /// marks none or does not open. The list is closed again.
    fn marked(&mut self, option: &DropdownOption) -> Option<bool> {
        if self.press().is_error { return None; }
        self.done.push("opened it again to see what is chosen".into());
        let s = self.look(LIST_WAIT_MS, false, None).ok();
        self.leave(None);
        let s = s?;
        let want = norm(&option.label);
        let chosen: Vec<&DropdownOption> = s.options.iter().filter(|o| o.selected).collect();
        if chosen.is_empty() { None } else { Some(chosen.iter().any(|o| norm(&o.label) == want) && s.options.iter().filter(|o| norm(&o.label) == want).count() == 1) }
    }
}

/// Whether a rule would ask a person before `action`.
fn asks<B: Backend>(b: &mut B, app: &str, action: &Action) -> bool { matches!(b.plan(app, action), Ok(p) if p.verdict == PlanVerdict::WouldAsk) }

/// A step that failed, with what had been done before it.
fn failed(mut r: ToolResult, step: &str, done: &[String]) -> ToolResult {
    r.text.push_str(&format!("\n(step that failed: {step}; done before it: {})", if done.is_empty() { "nothing".to_string() } else { done.join(", ") }));
    r
}

/// What stops a choice in the control `s` describes, before anything is pressed.
fn refused(s: &DropdownState, tok: &str) -> Option<ToolResult> {
    if s.secret { return Some(ToolResult::err(format!("error: unsupported: {tok} is a secret field (a password, a code, a card detail): nothing is chosen in it. Ask the person, or use browser_request_credentials"))); }
    if s.locked { return Some(ToolResult::err(format!("error: unsupported: {tok} is disabled or read-only: nothing was pressed"))); }
    if s.submits { return Some(ToolResult::err(format!("error: unsupported: pressing {tok} would submit its form, so it was not pressed. Nothing was done"))); }
    None
}

/// Choose `want` in the dropdown at `id` of the newest read, the element the page agent calls `key`, which the model calls `name` and which
/// `first` (a fresh `BrowserOp::Dropdown` read) says is one the page built.
#[allow(clippy::too_many_arguments)] // the parts of one call
pub(crate) fn select<B: Backend>(b: &mut B, app: &str, id: &str, key: Option<String>, name: &str, want: &str, first: DropdownState, why: Why) -> ToolResult {
    let tok = token(name);
    if let Some(e) = refused(&first, &tok) { return e; }
    let want = meant(want);
    let want = want.as_str();
    if want.trim().is_empty() { return ToolResult::err("error: invalid_input: `option` is the visible label of the option to choose".into()); }
    let before = first.value.clone().unwrap_or_default();
    let typed_before = first.typed.clone();
    let element = || ElementId(id.to_string());
    let (open, down, escape) = (Action::Click(element()), Action::Key("Down".into()), Action::Key("Escape".into()));
    let first_type = Action::SetValue(element(), want.to_string());
    // a rule that asks a person about a step: doing the first steps and then holding the last would leave half a choice made
    let mut planned = vec![&open, &down, &escape];
    if first.typeahead { planned.push(&first_type); }
    if planned.into_iter().any(|a| asks(b, app, a)) {
        return ToolResult::err(format!("error: invalid_input: choosing in {tok} takes several actions (press it, maybe type the label or press Down, press the option, Escape) and a rule asks a person to approve one of them, so nothing was done. Make the steps one at a time: press {tok}, then read_tree (the open list's options are MenuItems) and press the option"));
    }
    let mut d = Drop { b, app, why, id: id.to_string(), key: key.or(first.key), done: vec![] };
    // the control is judged once more as it stands in the outline the first press is aimed by
    let mut state = match d.look(0, false, None) { Ok(s) => s, Err(e) => return failed(e, "reading the control", &d.done) };
    if state.kind != "custom" { return ToolResult::err(format!("error: invalid_input: {tok} is no longer a dropdown the page built (the page changed since it was read): nothing was pressed. Read browser_form_snapshot again")); }
    if let Some(e) = refused(&state, &tok) { return e; }
    let found = |s: &DropdownState| choose(&s.options, want) != Pick::Missing;
    if state.options.is_empty() {
        let r = d.press();
        if r.is_error { return failed(r, "pressing the dropdown", &d.done); }
        d.done.push("pressed it".into());
        state = match d.look(LIST_WAIT_MS, false, None) { Ok(s) => s, Err(e) => return failed(e, "reading its list", &d.done) };
        if loading(&state) && !state.typeahead { state = match d.list_for(want) { Ok(s) => s, Err(e) => return failed(e, "reading its list", &d.done) }; }
    }
    let mut typed = None;
    // every option that was seen: a list that filters shows fewer and fewer of them
    let mut seen = if notice(&state) || loading(&state) { vec![] } else { state.options.clone() };
    if state.typeahead && !found(&state) {
        for q in queries(want) {
            let r = d.type_in(&q);
            // a box that reformats what it is given still filters on it: only a refusal stops here
            if r.is_error && !r.text.starts_with("error: verify_failed") {
                let r = failed(r, "typing the label to filter the list", &d.done);
                d.leave(typed_before.as_deref().filter(|_| typed.is_some()));
                return r;
            }
            d.done.push(format!("typed {}", quote(&q)));
            typed = typed_before.as_deref().or(Some(""));
            state = match d.list_for(want) { Ok(s) => s, Err(e) => return failed(e, "reading its list", &d.done) };
            if found(&state) { break; }
            if !notice(&state) && !loading(&state) && !state.options.is_empty() { seen.clone_from(&state.options); }
        }
    }
    if state.options.is_empty() {
        let r = d.act(down);
        if r.is_error { return failed(r, "pressing Down to open the list", &d.done); }
        d.done.push("pressed Down".into());
        state = match d.list_for(want) { Ok(s) => s, Err(e) => return failed(e, "reading its list", &d.done) };
    }
    let background = |s: &DropdownState| if s.hidden { " The tab is in the background, where some pages do not draw their lists: browser_select_tab with show true brings it up." } else { "" };
    if state.options.is_empty() {
        d.leave(typed);
        return ToolResult::err(format!("error: unsupported: no list of options showed after {} ({}): nothing was chosen. Look at the page (read_tree, browser_screenshot) and press what opens it.{}", tok, d.done.join(", "), background(&state)));
    }
    let refusal = match choose(&state.options, want) {
        Pick::Missing => {
            // a long list may render only what is near its scroll position (a virtualised list), or have been read only in part
            let partial = if state.cut || state.more > 0 { " The list was not read to its end." } else { "" };
            let hint = if loading(&state) { " It was still loading: try again in a moment." } else if state.typeahead { " Call again with one of these labels, or with the beginning of the one you mean." } else { " A long list may show more options as it scrolls: scroll it (scroll) and retry, or ask the person." };
            let shown: Vec<&DropdownOption> = if seen.is_empty() || !(notice(&state) || loading(&state)) { state.options.iter().collect() } else { seen.iter().collect() };
            Some(format!("error: invalid_input: no option of {tok} is labelled {} (nor starts with or contains it); nothing was chosen. The list shows: {}.{partial}{hint}{}", quote(want), labels(&shown, state.more), background(&state)))
        }
        Pick::Ambiguous(hits) => {
            let same = hits.iter().any(|h| hits.iter().filter(|o| norm(&o.label) == norm(&h.label)).count() > 1);
            let how = if same { format!("call again with the whole label of the one you mean; where two share a label, press {tok}, read_tree (the open list's options are MenuItems) and press the one you mean") } else { "call again with the whole label of the one you mean".to_string() };
            Some(format!("error: invalid_input: {} fits {} options of {tok}, so nothing was chosen and the list was closed; {how}. They are: {}", quote(want), hits.len(), labels(&hits, 0)))
        }
        Pick::One(o) if o.disabled => Some(format!("error: unsupported: the option {} of {tok} is disabled; nothing was chosen", said(&o.label))),
        Pick::One(o) if o.submits => Some(format!("error: unsupported: pressing the option {} would submit a form, so it was not pressed", said(&o.label))),
        Pick::One(o) if o.long => Some(format!("error: unsupported: the option {} of {tok} has a label too long to read whole, so what pressing it does cannot be judged and it was not pressed. Ask the person", said(&o.label))),
        Pick::One(_) => None,
    };
    // nothing is left open or typed behind a refusal
    if let Some(text) = refusal { d.leave(typed); return ToolResult::err(text); }
    let Pick::One(option) = choose(&state.options, want) else { return ToolResult::err("error: conflict: the list changed: nothing was pressed".into()) };
    let option = option.clone();
    if option.selected && shows(&before, &option.label) {
        // pressing it again would take the choice back in a list that keeps several
        d.leave(typed);
        return ToolResult::ok(format!("{} was already chosen in {tok} (a dropdown the page built: {}); nothing was changed\nshows: {}", said(&option.label), d.done.join(", "), said(&before)));
    }
    // right before the press: the same option, found again by its label, pinned so that the press itself is checked as it is made
    let press_id = match d.recheck(&option) { Ok(p) => p, Err(e) => { d.leave(typed); return e; } };
    let press = Action::Click(ElementId(press_id));
    if asks(d.b, app, &press) {
        d.leave(typed);
        return ToolResult::err(format!("error: invalid_input: a rule asks a person before pressing the option {}, so it was not pressed and the list was closed. Make the steps one at a time: press {tok}, then press the option", said(&option.label)));
    }
    let r = d.act(press);
    if r.is_error {
        let r = failed(r, &format!("pressing the option {}", said(&option.label)), &d.done);
        let _ = d.look(0, true, None); // forget the listing and the pin: nothing else is checked against them
        return r;
    }
    d.done.push(format!("pressed the option {}", said(&option.label)));
    let mut after = match d.look(0, true, None) { Ok(s) => s, Err(e) => return failed(e, "reading what it shows", &d.done) };
    if after.open && !d.act(escape).is_error {
        d.done.push("pressed Escape to close the list".into());
        if let Ok(s) = d.look(0, true, None) { after = s; }
    }
    let shown = after.value.clone().unwrap_or_default();
    let (mut verdict, mut note) = ("verified", "");
    if !shows(&shown, &option.label) {
        // what it shows is not the label. The words it shows can still be this option's and no other's; else the list itself is asked
        let changed = norm(&shown) != norm(&before);
        let short = short_form(&shown, &option.label);
        let alone = !(state.cut || state.more > 0 || typed.is_some()) && state.options.iter().filter(|o| short_form(&shown, &o.label)).count() == 1;
        if !(changed && short && alone) {
            match d.marked(&option) {
                Some(true) => note = " (its list marks the option as chosen)",
                None if changed && short => (verdict, note) = ("it shows a part of the label", " (its list does not mark which option is chosen: check it if another option shows the same)"),
                m => {
                    let marks = if m == Some(false) { ", and its list marks another option as chosen" } else { "" };
                    return ToolResult::err(format!("error: verify_failed: {tok} shows {}, not {}{marks} ({}): the page did not take the choice. Read it (browser_form_snapshot) before retrying", said(&shown), said(&option.label), d.done.join(", ")));
                }
            }
        }
    }
    ToolResult::ok(format!("chose {} in {tok} (a dropdown the page built: {}); {verdict}\nbefore: {}\nafter:  {}{note}", said(&option.label), d.done.join(", "), said(&before), said(&shown)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn opts(labels: &[&str]) -> Vec<DropdownOption> {
        labels.iter().enumerate().map(|(i, l)| DropdownOption { id: format!("0.{i}"), label: l.to_string(), disabled: l.starts_with('~'), ..Default::default() }).collect()
    }
    fn picked(o: &[DropdownOption], want: &str) -> Option<String> { match choose(o, want) { Pick::One(x) => Some(x.label.clone()), _ => None } }

    #[test]
    fn an_exact_label_in_any_case_wins_over_longer_ones() {
        let o = opts(&["New York", "New York City", "Newark"]);
        assert_eq!(picked(&o, "new  york"), Some("New York".into()));
        assert_eq!(picked(&o, " NEW YORK CITY "), Some("New York City".into()));
    }

    #[test]
    fn a_unique_prefix_then_a_unique_part_names_an_option() {
        let o = opts(&["California", "Colorado", "North Carolina", "South Carolina"]);
        assert_eq!(picked(&o, "cali"), Some("California".into()), "prefix");
        assert_eq!(picked(&o, "rado"), Some("Colorado".into()), "contains");
        assert!(matches!(choose(&o, "Carolina"), Pick::Ambiguous(h) if h.len() == 2), "two contain it");
        assert!(matches!(choose(&o, "C"), Pick::Ambiguous(h) if h.len() == 2), "a prefix two share is ambiguous even if one contains it too");
    }

    #[test]
    fn quotes_dashes_and_a_cut_label_are_read_as_the_page_means_them() {
        let o = opts(&["Master\u{2019}s Degree", "Post\u{2013}doc", "I can start within four weeks", "Loading\u{2026}"]);
        assert_eq!(picked(&o, "master's degree"), Some("Master\u{2019}s Degree".into()));
        assert_eq!(picked(&o, &meant("Master\\u{27}s")), Some("Master\u{2019}s Degree".into()), "as this program prints an apostrophe");
        assert_eq!(picked(&o, "post-doc"), Some("Post\u{2013}doc".into()));
        assert_eq!(picked(&o, "I can start within\u{2026}"), Some("I can start within four weeks".into()));
        assert_eq!(picked(&o, "Loading\u{2026}"), Some("Loading\u{2026}".into()), "a label that really ends so");
        assert_eq!(choose(&o, "\u{2026}"), Pick::Missing, "nothing but the cut names nothing");
        assert_eq!(meant("a\\u{zz} b\\u{0} \\u{"), "a\\u{zz} b\\u{0} \\u{", "what is no character is left as it is");
        let two = opts(&["Don't", "Don\u{2019}t"]);
        assert!(matches!(choose(&two, "Don't"), Pick::Ambiguous(h) if h.len() == 2), "never one of two that read the same");
    }

    #[test]
    fn what_is_typed_gets_shorter_and_never_too_short() {
        assert_eq!(queries("Master's"), ["Master's", "Master"]);
        assert_eq!(queries("Boston, Massachusetts, United States"), ["Boston, Massachusetts, United States", "Boston"]);
        assert_eq!(queries("New York"), ["New York", "New"]);
        assert_eq!(queries("No"), ["No"]);
        assert_eq!(queries("I can start\u{2026}"), ["I can start"], "\"I\" would find everything");
    }

    #[test]
    fn a_short_form_is_whole_words_of_the_label_in_order() {
        for (v, l) in [("+ 1", "United States +1"), ("+1", "United States +1"), ("US", "US (United States)"), ("Bachelor", "Bachelor\u{2019}s Degree")] { assert!(short_form(v, l), "{v} / {l}"); }
        for (v, l) in [("+ 4", "United Kingdom +44"), ("Select...", "United States +1"), ("", "x"), ("...", "x"), ("States United", "United States"), ("United States of America", "United States")] { assert!(!short_form(v, l), "{v} / {l}"); }
    }

    #[test]
    fn a_line_that_says_there_is_nothing_is_not_an_option() {
        let s = |l: &[&str]| DropdownState { options: opts(l), ..Default::default() };
        for l in ["No options", "No results found.", "Type to search\u{2026}", "Please enter 2 or more characters"] { assert!(notice(&s(&[l])), "{l}"); }
        assert!(!notice(&s(&["No"])) && !notice(&s(&["None"])) && !notice(&s(&["No options", "Yes"])) && !notice(&s(&[])));
    }

    #[test]
    fn two_options_with_the_same_label_are_ambiguous_and_nothing_is_missing_but_reported() {
        let o = opts(&["Springfield", "springfield", "Shelbyville"]);
        assert!(matches!(choose(&o, "Springfield"), Pick::Ambiguous(h) if h.len() == 2));
        assert_eq!(choose(&o, "Ogdenville"), Pick::Missing);
        assert_eq!(choose(&o, "   "), Pick::Missing, "an empty label names nothing");
        assert_eq!(choose(&[], "x"), Pick::Missing);
    }

    #[test]
    fn a_disabled_option_is_still_found_so_it_can_be_refused_by_name() {
        let o = opts(&["Alaska", "~Hawaii"]);
        assert!(matches!(choose(&o, "~hawaii"), Pick::One(x) if x.disabled));
    }

    #[test]
    fn what_the_control_shows_must_hold_the_label() {
        assert!(shows("California", "california"));
        assert!(shows("State: California", "California"));
        assert!(!shows("Select...", "California"));
        assert!(!shows("Cal", "California"), "a part of the label is not the label");
        assert!(!shows("anything", ""), "an empty label proves nothing");
    }

    #[test]
    fn a_refusal_lists_at_most_twenty_labels_and_counts_the_rest() {
        let many: Vec<String> = (0..25).map(|i| format!("Option {i}")).collect();
        let o = opts(&many.iter().map(String::as_str).collect::<Vec<_>>());
        let all: Vec<&DropdownOption> = o.iter().collect();
        let s = labels(&all, 3);
        assert_eq!(s.matches("\"Option ").count(), 20);
        assert!(s.ends_with("(and 8 more not listed)"), "{s}");
        let d = opts(&["~Gone"]);
        assert_eq!(labels(&d.iter().collect::<Vec<_>>(), 0), "\"~Gone\" [disabled]");
        assert_eq!(labels(&[], 0), "(no options)");
    }
}

#[cfg(test)]
mod loading_tests {
    use super::*;

    fn state(labels: &[&str]) -> DropdownState {
        DropdownState { options: labels.iter().enumerate().map(|(i, l)| DropdownOption { id: format!("0.{i}"), label: l.to_string(), ..Default::default() }).collect(), ..Default::default() }
    }

    #[test]
    fn a_list_that_only_says_it_is_loading_is_not_a_list() {
        for l in ["Loading...", "Loading…", "loading", " Searching... ", "Please wait", "Fetching"] { assert!(loading(&state(&[l])), "{l}"); }
    }

    #[test]
    fn a_list_with_options_or_nothing_is_not_loading() {
        assert!(!loading(&state(&[])));
        assert!(!loading(&state(&["Boston, Massachusetts"])));
        assert!(!loading(&state(&["Loading...", "Boston"])));
        assert!(!loading(&state(&["No options"])));
        assert!(!loading(&state(&["Loading Dock Operator"])));
    }
}
