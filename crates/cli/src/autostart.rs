//! `deskhand mcp --daemon --start-daemon [-- <daemon flags>]`: attach to the daemon, starting it first when nothing answers.
//!
//! A bare `deskhand mcp --daemon` ends with `connection refused` when no daemon is up, and the MCP client only sees the server
//! close. That left the daemon something the person had to remember to start, and, with several agents on one machine, to
//! restart without cutting the others off. With `--start-daemon` the first server to find none starts it, and every later one
//! (and every other client) attaches to that one.
//!
//! * One starter at a time: servers that start together take an exclusive lock beside the socket; the second finds the daemon the
//!   first started when it gets the lock, instead of starting another.
//! * Nothing live is replaced: a daemon that answers is used as it is. The flags after `--` are the rules of a daemon this server
//!   starts, never a change to a running one (said on stderr, as the person may think otherwise).
//! * Only a socket nobody listens on counts as "not running" (refused or absent). Any other failure (a permission, a full backlog)
//!   says what it is and starts nothing, so a daemon that is there but unreachable is not shadowed by a second.
//! * The daemon is detached (its own session, and forked twice so that launchd adopts it and no session that started it can find it by
//!   its parent), writes its log to `daemon.log` next to the audit log, and goes on after this server
//!   exits: it belongs to every session, as a hand-started one does.
// `--start-daemon` is Unix only: elsewhere `start` just says so, and what only it uses is not built
#![cfg_attr(not(unix), allow(dead_code, unused_imports))]
use crate::args::Cli;
use deskhand_rpc::Client;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// How long a freshly started daemon has to answer.
const START_WAIT: Duration = Duration::from_secs(15);

/// What the names of the daemon's own settings start with.
const OWN_SETTINGS: &[&str] = &["DESKHAND_", "OTEL_"];

/// Whether the daemon this server starts is given the environment variable `name`.
///
/// The daemon belongs to every session, so it must not carry the identity of the one that happened to start it. Agent hosts mark each
/// process of a session through its environment and, when the session ends, kill whatever still carries the mark (T3 Code reads it back
/// with `ps -E`, Linux hosts from `/proc/<pid>/environ`): neither a session of its own nor a second fork hides from that, and every
/// other agent lost its daemon, mid-form, with SIGKILL and no word in the log. It is also not the place for a session's API keys.
/// So it gets a list of what it uses (where things are, the display and accessibility bus, its own settings), not what is left after a
/// list of known marks: the next host's mark has a name nobody here knows.
/// Every one of the daemon's own settings (`OWN_SETTINGS`) is kept, and is part of its `fingerprint`.
fn daemon_keeps(name: &str) -> bool {
    const KEEP: &[&str] = &[
        "HOME", "USER", "LOGNAME", "SHELL", "PATH", "TMPDIR", "LANG", "TZ", "__CF_USER_TEXT_ENCODING",
        "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS", "AT_SPI_BUS_ADDRESS", "DESKTOP_SESSION",
        "RUST_BACKTRACE",
    ];
    KEEP.contains(&name) || ["LC_", "XDG_"].iter().chain(OWN_SETTINGS).any(|p| name.starts_with(p))
}

/// Set across the one `exec` of `leave_the_session`, so that it is done once whatever is in the environment.
#[cfg(unix)]
const LEFT: &str = "DESKHAND_LEFT_SESSION";

/// A daemon started by hand (`deskhand daemon &`), in the state one started by `--start-daemon` is in: with nothing of the session it was
/// started from. An agent that ran the command gave it its session's mark, and the daemon ended, for every session, with that one.
///
/// What a process was started with is what others read of it, so taking the variables out here would not do: the program is started again
/// in its own place (`exec`: the same pid, parent and files, so whoever waits for it or supervises it sees no difference). One that was
/// not started from a terminal also leaves its process group; with a terminal, Ctrl-C goes on ending it.
#[cfg(unix)]
pub fn leave_the_session() {
    use std::os::unix::process::CommandExt;
    let again = std::env::var_os(LEFT).is_some();
    // before any thread is started, and before the settings are read for the `fingerprint`
    std::env::remove_var(LEFT);
    if std::fs::File::open("/dev/tty").is_err() {
        // SAFETY: takes nothing; it fails, and changes nothing, for the leader of a group
        unsafe { libc::setsid(); }
    }
    if again || std::env::vars_os().all(|(k, _)| k.to_str().is_some_and(daemon_keeps)) { return; }
    let Ok(exe) = std::env::current_exe() else { return };
    let mut cmd = std::process::Command::new(exe);
    cmd.args(std::env::args_os().skip(1)).env_clear().envs(std::env::vars_os().filter(|(k, _)| k.to_str().is_some_and(daemon_keeps))).env(LEFT, "1");
    let e = cmd.exec(); // returns only when it failed
    eprintln!("note: the daemon keeps the environment of the session that started it ({e}): a program that ends that session may end the daemon too");
}

/// Flags whose value is not a path. Any other flag's value may be one, and a relative path means another file in another folder.
const NOT_PATHS: &[&str] = &[
    "--allow", "--deny", "--allow-sites", "--deny-sites", "--ask", "--ask-sites", "--ask-actions", "--approver", "--approval-ttl", "--risky", "--foreground",
    "--clipboard", "--browser", "--extension-id", "--grant", "--secret-bind", "--secret-bind-site", "--taint-guard", "--taint-trust", "--taint-untrusted",
    "--shadow-risky", "--shadow-taint", "--shadow-allow", "--shadow-deny", "--max-actions-per-minute", "--max-read-bytes-per-minute", "--max-focus-steals",
    "--focus-settle-ms", "--audit-max-bytes", "--audit-keep", "--otel-endpoint", "--otel-interval",
];

/// What decides a daemon's rules, as a hash: its flags in order, the settings it reads from the environment, and the folder it runs in
/// when one of them is a relative path. Two that are equal start the same daemon. (`--socket` is left out: both ends know the socket.)
pub fn fingerprint(flags: &[String]) -> String {
    fingerprint_in(flags, std::env::vars_os().map(|(k, v)| (k.to_string_lossy().into_owned(), v.to_string_lossy().into_owned())), &std::env::current_dir().map(|d| d.display().to_string()).unwrap_or_default())
}

fn fingerprint_in(flags: &[String], env: impl Iterator<Item = (String, String)>, cwd: &str) -> String {
    let mut env: Vec<(String, String)> = env
        .filter(|(k, _)| k != "DESKHAND_SOCKET" && (OWN_SETTINGS.iter().any(|p| k.starts_with(p)) || ["HOME", "XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CONFIG_HOME"].contains(&k.as_str())))
        .collect();
    env.sort();
    let relative = |v: &str| v.split(',').any(|p| !Path::new(p.trim()).is_absolute());
    let in_flags = flags.windows(2).any(|w| w[0].starts_with("--") && !w[1].starts_with("--") && !NOT_PATHS.contains(&w[0].as_str()) && relative(&w[1]));
    let in_env = env.iter().any(|(k, v)| (k.ends_with("_DIR") || k == "DESKHAND_AUDIT" || k == "DESKHAND_BRIDGE") && relative(v));
    let cwd = (in_flags || in_env).then_some(cwd);
    deskhand_core::sha256::hex(serde_json::json!([flags, env, cwd]).to_string().as_bytes())
}

/// Connect to the daemon at `sock`; with `--start-daemon`, start one first if nothing is listening there.
pub fn connect_or_start(cli: &Cli, sock: &Path) -> Result<Client, String> {
    if let Ok(c) = Client::connect_named(sock, "mcp") {
        if !cli.daemon_args.is_empty() {
            eprintln!("note: a daemon is already running at {}: the flags after `--` apply only to a daemon this server starts, so it keeps the rules it was started with", sock.display());
        }
        return Ok(restarting(c, cli, sock));
    }
    if !cli.start_daemon {
        return Err(unreachable(sock, "mcp"));
    }
    start(cli, sock).map(|c| restarting(c, cli, sock))
}

/// With `--start-daemon`, a daemon that ends while this server runs is started again by the next call that finds it gone, exactly as
/// it would have been at the start (same lock, same flags). Without this the server stayed attached to nothing: every call answered
/// `unavailable` until some other session happened to start a daemon.
///
/// Only when that daemon was started with the very flags and settings this server would use: one it merely found running may have stricter rules (a
/// deny list, a site list), and ending it must not be a way to swap them for this server's. A stop by the person outlives the daemon
/// (`Engine::keep_stop_in`), so a restart does not lift it.
fn restarting(c: Client, cli: &Cli, sock: &Path) -> Client {
    if !cli.start_daemon { return c; }
    if c.started_with() != Some(fingerprint(&cli.daemon_args).as_str()) {
        eprintln!("note: the daemon at {} was not started with this server's flags and settings: if it ends, this server does not start another in its place", sock.display());
        return c;
    }
    let (cli, sock) = (cli.clone(), sock.to_path_buf());
    c.on_daemon_gone(move || start(&cli, &sock).map_err(|e| eprintln!("the daemon is gone and could not be started again: {e}")).is_ok())
}

fn unreachable(sock: &Path, name: &str) -> String {
    match Client::connect_named(sock, name) {
        Ok(_) => "the daemon answered a moment later; try again".to_string(),
        Err(code) => deskhand_rpc::unreachable_message(code, sock),
    }
}

#[cfg(not(unix))]
fn start(_cli: &Cli, sock: &Path) -> Result<Client, String> {
    Err(format!("--start-daemon is not available on this platform yet: start `deskhand daemon` yourself ({})", sock.display()))
}

#[cfg(unix)]
fn start(cli: &Cli, sock: &Path) -> Result<Client, String> {
    use std::os::unix::fs::OpenOptionsExt;
    use std::os::unix::io::AsRawFd;
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};

    // Only a socket nobody listens on is a daemon that is not running; anything else is not ours to second-guess.
    match deskhand_rpc::Stream::connect(sock) {
        Ok(_) => {}
        Err(e) if matches!(e.kind(), std::io::ErrorKind::ConnectionRefused | std::io::ErrorKind::NotFound) => {}
        Err(e) => return Err(format!("cannot tell whether a daemon is listening on {} ({e}); not starting another", sock.display())),
    }
    let dir = log_dir(sock);
    // made private if it is made here: it is also where the audit log goes, which `FileLog` keeps 0700 (an existing folder is left as it is)
    std::os::unix::fs::DirBuilderExt::mode(std::fs::DirBuilder::new().recursive(true), 0o700).create(&dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;

    // one starter at a time (the lock goes with the process, so a crash cannot leave it held)
    let lock_path = dir.join("daemon.start.lock");
    let lock = std::fs::OpenOptions::new().create(true).truncate(false).write(true).mode(0o600).custom_flags(libc::O_NOFOLLOW).open(&lock_path)
        .map_err(|e| format!("cannot open {}: {e}", lock_path.display()))?;
    let t0 = Instant::now();
    loop {
        // SAFETY: flock on a descriptor this function owns
        if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 { break; }
        // another server is starting it: wait for it, then use what it started
        if let Ok(c) = Client::connect_named(sock, "mcp") { return Ok(c); }
        if t0.elapsed() > START_WAIT { return Err(format!("another deskhand server has been starting the daemon for {} s and it does not answer at {}; see {}", START_WAIT.as_secs(), sock.display(), dir.join("daemon.log").display())); }
        std::thread::sleep(Duration::from_millis(100));
    }
    // we hold the lock: it may have come up while we waited for it
    if let Ok(c) = Client::connect_named(sock, "mcp") { return Ok(c); }

    let log_path = dir.join("daemon.log");
    // appended to, not overwritten: the log of the daemon that just ended is what says why it did. Kept to a megabyte, then started again.
    let big = std::fs::metadata(&log_path).is_ok_and(|m| m.len() > 1 << 20);
    let mut opts = std::fs::OpenOptions::new();
    opts.create(true).mode(0o600).custom_flags(libc::O_NOFOLLOW);
    if big { opts.write(true).truncate(true); } else { opts.append(true); }
    let mut log = opts.open(&log_path).map_err(|e| format!("cannot open {}: {e}", log_path.display()))?;
    {
        use std::io::Write;
        let at = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs());
        let _ = writeln!(log, "--- started by deskhand mcp (pid {}) at unix time {at}", std::process::id());
    }
    let exe = std::env::current_exe().map_err(|e| format!("cannot find this program to start the daemon with: {e}"))?;
    let mut cmd = Command::new(&exe);
    cmd.arg("daemon");
    if let Some(s) = &cli.socket { cmd.arg("--socket").arg(s); }
    cmd.args(&cli.daemon_args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(log);
    cmd.env_clear().envs(std::env::vars_os().filter(|(k, _)| k.to_str().is_some_and(daemon_keeps)));
    // Detached twice over. Its own session: a signal to this server's group (a client that closes, a terminal that hangs up) does not
    // reach it. And a second fork, so that it is nobody's child: launchd (pid 1) adopts it at once. A client that ends a session by
    // killing everything that descends from the session's process (found by parent pid) then cannot find the daemon, which was
    // seen to end with each session that had started it. The daemon's pid comes back on a pipe, as the one forked here is not it.
    let mut fds = [0 as libc::c_int; 2];
    // SAFETY: pipe fills the two ints
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 { return Err(format!("cannot start `{} daemon`: {}", exe.display(), std::io::Error::last_os_error())); }
    let (rd, wr) = (fds[0], fds[1]);
    // SAFETY: both are descriptors just made; close-on-exec so the daemon keeps neither
    unsafe { libc::fcntl(rd, libc::F_SETFD, libc::FD_CLOEXEC); libc::fcntl(wr, libc::F_SETFD, libc::FD_CLOEXEC); }
    // SAFETY: setsid, fork, getpid, write and _exit are async-signal-safe and touch no memory of ours
    unsafe {
        cmd.pre_exec(move || {
            libc::setsid();
            match libc::fork() {
                -1 => return Err(std::io::Error::last_os_error()),
                0 => {}
                _ => libc::_exit(0),
            }
            let pid = libc::getpid().to_ne_bytes();
            libc::write(wr, pid.as_ptr().cast(), pid.len());
            Ok(())
        });
    }
    let spawned = cmd.spawn();
    // SAFETY: ours to close
    unsafe { libc::close(wr); }
    let pid = if spawned.is_ok() {
        let mut buf = [0u8; 4];
        // the daemon wrote before it exec'd, and spawn returned after: the pid is there, or the pipe is at its end (nothing to wait for)
        // SAFETY: buf is four bytes
        let n = unsafe { libc::read(rd, buf.as_mut_ptr().cast(), buf.len()) };
        (n == 4).then(|| i32::from_ne_bytes(buf))
    } else { None };
    // SAFETY: ours to close
    unsafe { libc::close(rd); }
    let mut intermediate = spawned.map_err(|e| format!("cannot start `{} daemon`: {e}", exe.display()))?;
    let _ = intermediate.wait(); // the short-lived parent of the daemon: reaped, not waited for
    // SAFETY: signal 0 only asks whether the process exists
    let running = |pid: i32| unsafe { libc::kill(pid, 0) } == 0;
    let shown = pid.map_or_else(|| "pid unknown".to_string(), |p| format!("pid {p}"));

    let t0 = Instant::now();
    loop {
        if let Ok(c) = Client::connect_named(sock, "mcp") {
            eprintln!("started deskhand daemon ({}, log {}){}", shown, log_path.display(), if cli.daemon_args.is_empty() { String::new() } else { format!(" with: {}", cli.daemon_args.join(" ")) });
            return Ok(c);
        }
        if pid.is_some_and(|p| !running(p)) {
            return Err(format!("the daemon exited at once: {}", log_tail(&log_path)));
        }
        if t0.elapsed() > START_WAIT {
            return Err(format!("the daemon ({}) did not answer at {} within {} s: {}", shown, sock.display(), START_WAIT.as_secs(), log_tail(&log_path)));
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// Where the daemon's log and the start lock go: beside the audit log, else beside the socket.
fn log_dir(sock: &Path) -> PathBuf {
    deskhand_rpc::default_audit_path().and_then(|p| p.parent().map(Path::to_path_buf)).unwrap_or_else(|| sock.parent().map(Path::to_path_buf).unwrap_or_else(std::env::temp_dir))
}

/// The last lines the daemon wrote, so a refusal to start says why.
fn log_tail(path: &Path) -> String {
    let text = std::fs::read_to_string(path).unwrap_or_default();
    let lines: Vec<&str> = text.lines().rev().take(4).collect();
    if lines.is_empty() { "no output".into() } else { lines.into_iter().rev().collect::<Vec<_>>().join(" | ") }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn a_fingerprint_is_of_the_rules_not_of_how_they_are_spelled_in_one_folder() {
        let f = |flags: &[&str], env: &[(&str, &str)], cwd: &str| {
            fingerprint_in(&flags.iter().map(|s| s.to_string()).collect::<Vec<_>>(), env.iter().map(|(k, v)| (k.to_string(), v.to_string())), cwd)
        };
        // the usual case: agents in different projects with one configuration
        assert_eq!(f(&["--browser-bridge", "--allow", "Google Chrome"], &[], "/a"), f(&["--browser-bridge", "--allow", "Google Chrome"], &[], "/b"));
        assert_eq!(f(&["--policy-file", "/p.json"], &[], "/a"), f(&["--policy-file", "/p.json"], &[], "/b"));
        // the same words, another file
        assert_ne!(f(&["--policy-file", "p.json"], &[], "/a"), f(&["--policy-file", "p.json"], &[], "/b"));
        assert_ne!(f(&["--upload-dirs", "/x,up"], &[], "/a"), f(&["--upload-dirs", "/x,up"], &[], "/b"));
        assert_ne!(f(&["--a-flag-of-tomorrow", "p"], &[], "/a"), f(&["--a-flag-of-tomorrow", "p"], &[], "/b"));
        assert_ne!(f(&[], &[("DESKHAND_AUDIT", "log")], "/a"), f(&[], &[("DESKHAND_AUDIT", "log")], "/b"));
        assert_ne!(f(&[], &[("OTEL_EXPORTER_OTLP_ENDPOINT", "http://a")], "/a"), f(&[], &[("OTEL_EXPORTER_OTLP_ENDPOINT", "http://b")], "/a"));
        // what a session leaves in the environment is not a setting, so another session's server still knows the daemon
        assert_eq!(f(&[], &[("CLAUDE_SESSION", "1"), ("TMPDIR", "/x")], "/a"), f(&[], &[("CLAUDE_SESSION", "2")], "/a"));
        // the same flags, other settings; and flags that only join to the same text
        assert_ne!(f(&[], &[("DESKHAND_AUDIT", "/x")], "/a"), f(&[], &[("DESKHAND_AUDIT", "/y")], "/a"));
        assert_ne!(f(&["--deny", "A", "B"], &[], "/a"), f(&["--deny", "A B"], &[], "/a"));
    }
}
