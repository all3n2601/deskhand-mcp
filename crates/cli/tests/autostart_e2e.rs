//! `deskhand mcp --daemon --start-daemon`: the real binary, with the fake backend, a socket of its own and a throwaway
//! home for the log and the start lock (`DESKHAND_AUDIT` decides where those go).
//! Unix only, like `--start-daemon` itself.
#![cfg(unix)]
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

static N: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

fn bin() -> Command { Command::new(env!("CARGO_BIN_EXE_deskhand")) }

/// A private directory for one test: the socket, the audit log, the daemon's log. Every daemon it started is stopped at the end.
struct Home { dir: PathBuf, sock: PathBuf, audit: PathBuf }

impl Home {
    fn new() -> Self {
        let n = N.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("dh-start-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Home { sock: dir.join("d.sock"), audit: dir.join("audit.jsonl"), dir }
    }
    /// `deskhand mcp --daemon --socket S --start-daemon -- --fake --audit A <extra>`
    fn mcp(&self, extra: &[&str]) -> Mcp {
        let mut c = bin();
        c.args(["mcp", "--daemon", "--socket"]).arg(&self.sock).args(["--start-daemon", "--", "--fake", "--audit"]).arg(&self.audit).args(extra);
        c.env("DESKHAND_AUDIT", &self.audit).env("DESKHAND_NO_INDICATOR", "1");
        Mcp::spawn(c)
    }
    /// Where the person's stop of the daemon on this socket is kept.
    fn stop_file(&self) -> PathBuf { self.dir.join("d.sock.stopped") }
    fn log(&self) -> String { std::fs::read_to_string(self.dir.join("daemon.log")).unwrap_or_default() }
}

impl Drop for Home {
    fn drop(&mut self) {
        // the daemons these tests started outlive their servers on purpose: find them by their socket and stop them
        let _ = Command::new("pkill").arg("-f").arg(self.sock.to_str().unwrap()).status();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

struct Mcp { child: Child, stdin: Option<ChildStdin>, out: BufReader<ChildStdout>, next: u64 }

impl Mcp {
    fn spawn(mut c: Command) -> Self {
        let mut child = c.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
        let stdin = child.stdin.take();
        let out = BufReader::new(child.stdout.take().unwrap());
        Mcp { child, stdin, out, next: 1 }
    }
    fn request(&mut self, method: &str, params: Value) -> Option<Value> {
        let id = self.next;
        self.next += 1;
        let w = self.stdin.as_mut()?;
        writeln!(w, "{}", json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params})).ok()?;
        w.flush().ok()?;
        let mut line = String::new();
        self.out.read_line(&mut line).ok()?;
        if line.is_empty() { return None; } // the server ended
        Some(serde_json::from_str(&line).unwrap_or_else(|e| panic!("stdout must be pure protocol, got {line:?}: {e}")))
    }
    fn handshake(&mut self) -> Option<usize> {
        self.request("initialize", json!({"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "t", "version": "0"}}))?;
        let r = self.request("tools/list", json!({}))?;
        Some(r["result"]["tools"].as_array()?.len())
    }
    /// End the server (EOF on stdin) and say what it printed on stderr and how it ended.
    fn finish(mut self) -> (bool, String) {
        drop(self.stdin.take());
        let status = self.child.wait().unwrap();
        let mut err = String::new();
        self.child.stderr.as_mut().unwrap().read_to_string(&mut err).unwrap();
        (status.success(), err)
    }
}

fn doctor_ok(sock: &Path) -> bool {
    let o = bin().args(["doctor", "--socket"]).arg(sock).output().unwrap();
    o.status.success() && String::from_utf8_lossy(&o.stdout).contains("[ok]")
}

#[test]
fn a_server_that_finds_no_daemon_starts_one_and_the_daemon_outlives_it() {
    let h = Home::new();
    assert!(!h.sock.exists());
    let mut m = h.mcp(&[]);
    assert_eq!(m.handshake(), Some(60), "the tools came from the daemon it started");
    let (ok, err) = m.finish();
    assert!(ok, "{err}");
    assert!(err.contains("started deskhand daemon (pid "), "it says so: {err}");
    assert!(doctor_ok(&h.sock), "the daemon is still there after the server that started it ended");
    // nobody's child: launchd (pid 1) has it, so a parent that kills everything under it cannot find it
    let pid: String = err.split("(pid ").nth(1).unwrap().chars().take_while(char::is_ascii_digit).collect();
    let ppid = Command::new("ps").args(["-o", "ppid=", "-p", &pid]).output().unwrap();
    assert_eq!(String::from_utf8_lossy(&ppid.stdout).trim(), "1", "the daemon's parent: {err}");
    assert!(h.log().contains("listening"), "its log is kept: {}", h.log());
    // a second server attaches to it and starts nothing
    let mut m2 = h.mcp(&[]);
    assert_eq!(m2.handshake(), Some(60));
    let (ok, err) = m2.finish();
    assert!(ok && !err.contains("started deskhand daemon"), "{err}");
    assert!(err.contains("already running"), "and says the flags after `--` did not apply: {err}");
}

/// An agent that ran `deskhand daemon &` itself: the daemon carried the session's mark in its environment and ended with the session.
#[test]
fn a_daemon_started_by_hand_carries_nothing_of_the_session_that_started_it() {
    let h = Home::new();
    let mut c = bin();
    c.args(["daemon", "--fake", "--socket"]).arg(&h.sock).arg("--audit").arg(&h.audit)
        .env("DESKHAND_AUDIT", &h.audit).env("DESKHAND_NO_INDICATOR", "1").env("AGENT_HOST_SESSION", "mark-5150").env("SOME_API_KEY", "key-5150");
    let mut child = c.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();
    let t0 = std::time::Instant::now();
    while !doctor_ok(&h.sock) {
        assert!(t0.elapsed() < std::time::Duration::from_secs(15), "the daemon did not come up");
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    let pid = child.id().to_string();
    // what another program reads of it: `ps -E` on a Mac, /proc on Linux
    let seen = if cfg!(target_os = "macos") {
        String::from_utf8_lossy(&Command::new("ps").args(["-E", "-ww", "-o", "command=", "-p", &pid]).output().unwrap().stdout).into_owned()
    } else {
        String::from_utf8_lossy(&std::fs::read(format!("/proc/{pid}/environ")).unwrap()).into_owned()
    };
    assert!(seen.contains("DESKHAND_NO_INDICATOR"), "its environment can be read, and its own settings are kept: {seen}");
    assert!(!seen.contains("5150"), "{seen}");
    // the same process, so whoever started it still has it
    assert!(child.try_wait().unwrap().is_none());
    // a server with the same flags still knows it as the daemon it would have started, and so starts it again if it ends
    let mut m = h.mcp(&[]);
    assert_eq!(m.handshake(), Some(60));
    child.kill().unwrap();
    child.wait().unwrap();
    let r = m.request("tools/call", json!({"name": "list_apps", "arguments": {}})).unwrap();
    assert_ne!(r["result"]["isError"], json!(true), "{r}");
    m.finish();
}

#[test]
fn servers_that_start_together_start_one_daemon() {
    let h = Home::new();
    let mut servers: Vec<Mcp> = (0..4).map(|_| h.mcp(&[])).collect();
    for m in servers.iter_mut() { assert_eq!(m.handshake(), Some(60)); }
    let started = servers.into_iter().map(|m| { let (ok, err) = m.finish(); assert!(ok, "{err}"); err.contains("started deskhand daemon") }).filter(|s| *s).count();
    assert_eq!(started, 1, "exactly one of them started it");
    assert!(doctor_ok(&h.sock));
}

#[test]
fn without_start_daemon_a_missing_daemon_is_still_said_plainly() {
    let h = Home::new();
    let o = bin().args(["mcp", "--daemon", "--socket"]).arg(&h.sock).stdin(Stdio::null()).output().unwrap();
    assert!(!o.status.success());
    let err = String::from_utf8_lossy(&o.stderr);
    assert!(err.contains("is `deskhand daemon` running"), "{err}");
    assert!(!h.sock.exists(), "and nothing was started");
}

#[test]
fn a_daemon_that_cannot_start_is_reported_with_its_reason_not_waited_for() {
    let h = Home::new();
    let t0 = std::time::Instant::now();
    let mut m = h.mcp(&["--secrets-file", "/nonexistent/vault.json"]);
    assert_eq!(m.handshake(), None, "the server ends instead of hanging");
    let (ok, err) = m.finish();
    assert!(!ok);
    assert!(err.contains("the daemon exited at once"), "{err}");
    assert!(err.contains("vault.json"), "with what the daemon said: {err}");
    assert!(t0.elapsed() < std::time::Duration::from_secs(10), "it did not wait out the start timeout");
}

#[test]
fn a_running_daemon_keeps_its_own_rules_whatever_the_flags_after_the_double_dash_say() {
    let h = Home::new();
    // started by hand, denying TextEdit
    let mut d = bin().args(["daemon", "--fake", "--deny", "TextEdit", "--socket"]).arg(&h.sock).arg("--audit").arg(&h.audit).stderr(Stdio::piped()).spawn().unwrap();
    let mut first = String::new();
    BufReader::new(d.stderr.take().unwrap()).read_line(&mut first).unwrap();
    assert!(first.contains("listening"), "{first}");
    // a server whose flags after `--` would allow it attaches: nothing is replaced and the deny holds
    let mut m = h.mcp(&["--allow", "TextEdit"]);
    assert!(m.handshake().is_some());
    let r = m.request("tools/call", json!({"name": "read_tree", "arguments": {"app": "TextEdit"}})).unwrap();
    assert_eq!(r["result"]["isError"], true, "{r}");
    assert!(r["result"]["content"][0]["text"].as_str().unwrap().contains("policy_blocked"), "{r}");
    let (_, err) = m.finish();
    assert!(err.contains("already running") && !err.contains("started deskhand daemon"), "{err}");
    let _ = d.kill();
    let _ = d.wait();
}

#[test]
fn the_folder_it_makes_for_the_log_is_private() {
    use std::os::unix::fs::PermissionsExt;
    let h = Home::new();
    let fresh = h.dir.join("made").join("here");
    let audit = fresh.join("audit.jsonl");
    let mut c = bin();
    c.args(["mcp", "--daemon", "--socket"]).arg(&h.sock).args(["--start-daemon", "--", "--fake", "--audit"]).arg(&audit);
    c.env("DESKHAND_AUDIT", &audit).env("DESKHAND_NO_INDICATOR", "1");
    let mut m = Mcp::spawn(c);
    assert_eq!(m.handshake(), Some(60));
    let (ok, err) = m.finish();
    assert!(ok, "{err}");
    assert_eq!(std::fs::metadata(&fresh).unwrap().permissions().mode() & 0o777, 0o700, "{}", fresh.display());
    assert_eq!(std::fs::metadata(fresh.join("daemon.log")).unwrap().permissions().mode() & 0o777, 0o600);
}

#[test]
fn a_log_that_is_a_symlink_is_not_followed() {
    let h = Home::new();
    let target = h.dir.join("victim.txt");
    std::fs::write(&target, "keep me").unwrap();
    std::os::unix::fs::symlink(&target, h.dir.join("daemon.log")).unwrap();
    let mut m = h.mcp(&[]);
    assert_eq!(m.handshake(), None, "it refuses rather than write through the link");
    let (ok, err) = m.finish();
    assert!(!ok && err.contains("daemon.log"), "{err}");
    assert_eq!(std::fs::read_to_string(&target).unwrap(), "keep me", "what the link points at is untouched");
    assert!(!h.sock.exists(), "and no daemon was started");
}

#[test]
fn a_daemon_that_is_signalled_says_so_in_its_log_and_the_next_start_keeps_the_old_log() {
    let h = Home::new();
    let mut m = h.mcp(&[]);
    assert_eq!(m.handshake(), Some(60));
    let (ok, err) = m.finish();
    assert!(ok, "{err}");
    let pid: String = err.split("(pid ").nth(1).unwrap().chars().take_while(char::is_ascii_digit).collect();
    assert!(Command::new("kill").args(["-TERM", &pid]).status().unwrap().success());
    let t0 = std::time::Instant::now();
    while !h.log().contains("stopped by SIGTERM") && t0.elapsed() < std::time::Duration::from_secs(5) { std::thread::sleep(std::time::Duration::from_millis(50)); }
    assert!(h.log().contains("daemon: stopped by SIGTERM"), "the log says why: {}", h.log());
    // a later start (the socket is stale now) adds to the log instead of replacing it
    std::thread::sleep(std::time::Duration::from_millis(300));
    let mut m2 = h.mcp(&[]);
    assert_eq!(m2.handshake(), Some(60));
    let (ok, err2) = m2.finish();
    assert!(ok, "{err2}");
    let log = h.log();
    assert!(log.contains("stopped by SIGTERM") && log.matches("--- started by deskhand mcp").count() == 2, "both starts are in it: {log}");
}

fn started_pid(log: &str) -> Vec<String> {
    log.match_indices("daemon pid ").map(|(i, m)| log[i + m.len()..].chars().take_while(char::is_ascii_digit).collect()).collect()
}

/// An agent host ends a session by killing every process that carries the session's mark in its environment, wherever it was forked to.
#[test]
fn the_daemon_does_not_carry_the_environment_of_the_session_that_started_it() {
    let h = Home::new();
    let mut c = bin();
    c.args(["mcp", "--daemon", "--socket"]).arg(&h.sock).args(["--start-daemon", "--", "--fake", "--audit"]).arg(&h.audit);
    c.env("DESKHAND_AUDIT", &h.audit).env("DESKHAND_NO_INDICATOR", "1");
    c.env("CLAUDE_CODE_SESSION_ID", "mark-one").env("T3CODE_THREAD_ID", "mark-two").env("A_HOST_NOBODY_KNOWS", "mark-three").env("ANTHROPIC_API_KEY", "mark-four");
    let mut m = Mcp::spawn(c);
    assert_eq!(m.handshake(), Some(60));
    let (ok, err) = m.finish();
    assert!(ok, "{err}");
    let pid: String = err.split("(pid ").nth(1).unwrap().chars().take_while(char::is_ascii_digit).collect();
    let env = if cfg!(target_os = "linux") {
        String::from_utf8_lossy(&std::fs::read(format!("/proc/{pid}/environ")).unwrap()).replace('\0', " ")
    } else {
        String::from_utf8_lossy(&Command::new("ps").args(["-E", "-ww", "-o", "command=", "-p", &pid]).output().unwrap().stdout).into_owned()
    };
    assert!(env.contains("DESKHAND_NO_INDICATOR=1") && env.contains("HOME="), "the environment can be read, and what the daemon uses is there: {env}");
    assert!(!env.contains("mark-"), "nothing of the session is: {env}");
}

#[test]
fn a_daemon_killed_under_a_running_server_is_started_again_by_the_next_call() {
    let h = Home::new();
    let mut m = h.mcp(&[]);
    assert_eq!(m.handshake(), Some(60));
    let read = |m: &mut Mcp| m.request("tools/call", json!({"name": "read_tree", "arguments": {"app": "TextEdit"}})).unwrap();
    assert_ne!(read(&mut m)["result"]["isError"], true);
    for round in 1..=3 {
        let pid = started_pid(&h.log()).pop().unwrap();
        assert!(Command::new("kill").args(["-KILL", &pid]).status().unwrap().success());
        while Command::new("kill").args(["-0", &pid]).stderr(Stdio::null()).status().unwrap().success() { std::thread::sleep(std::time::Duration::from_millis(10)); }
        let r = read(&mut m);
        assert_ne!(r["result"]["isError"], true, "round {round}: the call that found it gone is answered by a new one: {r}");
        assert_eq!(started_pid(&h.log()).len(), round + 1, "one start a round: {}", h.log());
    }
    let (ok, err) = m.finish();
    assert!(ok, "{err}");
}

#[test]
fn several_servers_that_lose_the_daemon_at_once_start_one() {
    let h = Home::new();
    let mut servers: Vec<Mcp> = (0..4).map(|_| h.mcp(&[])).collect();
    for m in servers.iter_mut() { assert_eq!(m.handshake(), Some(60)); }
    let pid = started_pid(&h.log()).pop().unwrap();
    assert!(Command::new("kill").args(["-KILL", &pid]).status().unwrap().success());
    std::thread::sleep(std::time::Duration::from_millis(200));
    let threads: Vec<_> = servers.into_iter().map(|mut m| std::thread::spawn(move || {
        let r = m.request("tools/call", json!({"name": "read_tree", "arguments": {"app": "TextEdit"}})).unwrap();
        (r["result"]["isError"] != true, m.finish())
    })).collect();
    for t in threads { let (answered, (ok, err)) = t.join().unwrap(); assert!(answered && ok, "{err}"); }
    assert_eq!(started_pid(&h.log()).len(), 2, "the first start and one restart: {}", h.log());
}

/// A server that only found a daemon running, with stricter rules than its own flags would give, must not put its own in its place.
#[test]
fn a_daemon_with_other_flags_is_not_replaced_by_this_servers_when_it_dies() {
    let h = Home::new();
    let mut d = bin().args(["daemon", "--fake", "--deny", "TextEdit", "--socket"]).arg(&h.sock).arg("--audit").arg(&h.audit).stderr(Stdio::piped()).spawn().unwrap();
    let mut first = String::new();
    BufReader::new(d.stderr.take().unwrap()).read_line(&mut first).unwrap();
    let mut m = h.mcp(&[]);
    assert!(m.handshake().is_some());
    d.kill().unwrap();
    d.wait().unwrap();
    for _ in 0..2 {
        let r = m.request("tools/call", json!({"name": "read_tree", "arguments": {"app": "TextEdit"}})).unwrap();
        assert!(r["result"]["content"][0]["text"].as_str().unwrap().contains("unavailable"), "{r}");
    }
    assert!(!h.log().contains("listening"), "nothing was started: {}", h.log());
    let _ = m.finish();
}

#[test]
fn a_stop_by_the_person_outlives_the_daemon_and_only_a_resume_lifts_it() {
    let h = Home::new();
    let file = h.stop_file();
    let mut m = h.mcp(&[]);
    assert!(m.handshake().is_some());
    let append = |m: &mut Mcp| {
        m.request("tools/call", json!({"name": "read_tree", "arguments": {"app": "TextEdit"}})).unwrap();
        m.request("tools/call", json!({"name": "press_key", "arguments": {"app": "TextEdit", "key": "Tab"}})).unwrap()["result"]["content"][0]["text"].as_str().unwrap().to_string()
    };
    assert!(!append(&mut m).contains("stopped"));
    std::fs::write(&file, "").unwrap(); // what a stop leaves (the fake backend has no Escape key to press)
    let kill = |h: &Home| {
        let pid = started_pid(&h.log()).pop().unwrap();
        assert!(Command::new("kill").args(["-KILL", &pid]).status().unwrap().success());
        std::thread::sleep(std::time::Duration::from_millis(200));
    };
    kill(&h);
    assert!(append(&mut m).contains("stopped"), "the new daemon is stopped too");
    let o = bin().args(["resume", "--socket"]).arg(&h.sock).output().unwrap();
    assert!(o.status.success(), "{o:?}");
    assert!(!append(&mut m).contains("stopped"));
    assert!(!file.exists());
    kill(&h);
    assert!(!append(&mut m).contains("stopped"), "a resume holds for the next daemon as well");
    let _ = m.finish();
}

/// Another audit log is not a way round a stop: it belongs to the socket.
#[test]
fn a_stop_holds_for_a_daemon_started_on_the_socket_with_another_audit_log_and_home() {
    let h = Home::new();
    std::fs::write(h.stop_file(), "").unwrap();
    let mut d = bin().args(["daemon", "--fake", "--socket"]).arg(&h.sock).arg("--audit").arg(h.dir.join("other.jsonl")).env("HOME", &h.dir).stderr(Stdio::piped()).spawn().unwrap();
    std::thread::sleep(std::time::Duration::from_secs(1));
    let _ = d.kill();
    let mut said = String::new();
    d.stderr.take().unwrap().read_to_string(&mut said).unwrap();
    let _ = d.wait();
    assert!(said.contains("the person stopped the agent"), "{said}");
}
