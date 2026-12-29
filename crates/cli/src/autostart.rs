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
//! * The daemon is detached (its own session), writes its log to `daemon.log` next to the audit log, and goes on after this server
//!   exits: it belongs to every session, as a hand-started one does.
// `--start-daemon` is Unix only: elsewhere `start` just says so, and what only it uses is not built
#![cfg_attr(not(unix), allow(dead_code, unused_imports))]
use crate::args::Cli;
use deskhand_rpc::Client;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// How long a freshly started daemon has to answer.
const START_WAIT: Duration = Duration::from_secs(15);

/// Connect to the daemon at `sock`; with `--start-daemon`, start one first if nothing is listening there.
pub fn connect_or_start(cli: &Cli, sock: &Path) -> Result<Client, String> {
    if let Ok(c) = Client::connect_named(sock, "mcp") {
        if !cli.daemon_args.is_empty() {
            eprintln!("note: a daemon is already running at {}: the flags after `--` apply only to a daemon this server starts, so it keeps the rules it was started with", sock.display());
        }
        return Ok(c);
    }
    if !cli.start_daemon {
        return Err(unreachable(sock, "mcp"));
    }
    start(cli, sock)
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
    let log = std::fs::OpenOptions::new().create(true).write(true).truncate(true).mode(0o600).custom_flags(libc::O_NOFOLLOW).open(&log_path)
        .map_err(|e| format!("cannot open {}: {e}", log_path.display()))?;
    let exe = std::env::current_exe().map_err(|e| format!("cannot find this program to start the daemon with: {e}"))?;
    let mut cmd = Command::new(&exe);
    cmd.arg("daemon");
    if let Some(s) = &cli.socket { cmd.arg("--socket").arg(s); }
    cmd.args(&cli.daemon_args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(log);
    // its own session: a signal to this server's group (a client that closes, a terminal that hangs up) does not stop it
    // SAFETY: setsid is async-signal-safe and touches no memory of ours
    unsafe { cmd.pre_exec(|| { libc::setsid(); Ok(()) }); }
    let mut child = cmd.spawn().map_err(|e| format!("cannot start `{} daemon`: {e}", exe.display()))?;

    let t0 = Instant::now();
    loop {
        if let Ok(c) = Client::connect_named(sock, "mcp") {
            eprintln!("started deskhand daemon (pid {}, log {}){}", child.id(), log_path.display(), if cli.daemon_args.is_empty() { String::new() } else { format!(" with: {}", cli.daemon_args.join(" ")) });
            return Ok(c);
        }
        if let Ok(Some(status)) = child.try_wait() {
            return Err(format!("the daemon exited at once ({status}): {}", log_tail(&log_path)));
        }
        if t0.elapsed() > START_WAIT {
            return Err(format!("the daemon (pid {}) did not answer at {} within {} s: {}", child.id(), sock.display(), START_WAIT.as_secs(), log_tail(&log_path)));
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
