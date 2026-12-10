//! Agent-owned Chrome tabs, via the Deskhand Chrome extension.
//!
//! A tab becomes the agent's either by being opened (`open_tab`) or by being
//! adopted from the user on request (`use_tab`). Adopted tabs are released, not
//! closed, on cleanup — the extension tracks the difference.
//!
//! Chrome owns the lifetime of a native messaging host: it spawns the host when
//! the extension connects and speaks 4-byte-length-prefixed JSON over that
//! process's stdio. The MCP server is a different process with its own
//! lifetime, so the two are joined by a local socket:
//!
//! ```text
//!   Chrome ──stdio(length-prefixed)──▶ `deskhand native-host`
//!                                          │ local socket
//!                                          ▼
//!                                    MCP server (this process)
//! ```
//!
//! This mirrors the macOS Swift bridge exactly, including the wire messages, so
//! one extension build serves all three platforms. The first live server binds
//! the socket and owns the extension; later servers share it through the
//! owner's `.rpc` endpoint, each with its own client id and tabs.

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Write};
#[cfg(unix)]
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{SyncSender, sync_channel};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[cfg(unix)]
use interprocess::local_socket::{GenericFilePath, ToFsName};
#[cfg(windows)]
use interprocess::local_socket::{GenericNamespaced, ToNsName};
use interprocess::local_socket::{ListenerOptions, SendHalf, Stream};
// Imported anonymously: the traits share their names with the enums above.
use interprocess::local_socket::traits::{Listener as _, Stream as _};
use serde_json::{Value, json};

use crate::bridge_diag::{self, OwnerRecord};

/// Timeout for extension replies; a stuck call must not wedge a turn.
const CALL_TIMEOUT: Duration = Duration::from_secs(20);

fn new_browser_client_id() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("mcp-{nanos}-{}", std::process::id())
}

/// User-private filesystem socket (Unix) or user-scoped named pipe (Windows).
/// Abstract / global names are intentionally avoided — they have no ownership.
#[cfg(unix)]
fn bridge_socket_path() -> Option<PathBuf> {
    // The directory comes from the identity (`name` / `bridgeSocket`), so an app
    // embedding this server gets its own bridge. Fail closed below if the
    // directory cannot be claimed as private.
    let (dir, file) = crate::identity::get().bridge_socket_path();

    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    // `create_dir_all` / `metadata` / `set_permissions` follow symlinks. A
    // pre-planted `/tmp/deskhand-{uid}` → victim-dir symlink would let us
    // chmod someone else's directory and drop `bridge.sock` there. Reject
    // symlinks via `symlink_metadata` before and after create.
    match std::fs::symlink_metadata(&dir) {
        Ok(meta) if meta.file_type().is_symlink() => {
            eprintln!("deskhand: bridge dir is a symlink; refusing");
            return None;
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            if let Err(error) = std::fs::create_dir_all(&dir) {
                eprintln!("deskhand: bridge dir create failed: {error}");
                return None;
            }
        }
        Err(error) => {
            eprintln!("deskhand: bridge dir metadata failed: {error}");
            return None;
        }
    }

    let metadata = match std::fs::symlink_metadata(&dir) {
        Ok(meta) if meta.file_type().is_symlink() => {
            eprintln!("deskhand: bridge dir became a symlink; refusing");
            return None;
        }
        Ok(metadata) => metadata,
        Err(error) => {
            eprintln!("deskhand: bridge dir metadata failed: {error}");
            return None;
        }
    };
    if !metadata.is_dir() {
        eprintln!("deskhand: bridge path is not a directory");
        return None;
    }
    if metadata.uid() != unsafe { libc::getuid() } {
        eprintln!("deskhand: bridge dir not owned by current user");
        return None;
    }
    if let Err(error) = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)) {
        eprintln!("deskhand: bridge dir chmod failed: {error}");
        return None;
    }
    // Re-check mode after chmod — refuse a sticky/world-writable directory.
    let mode = match std::fs::symlink_metadata(&dir) {
        Ok(meta) if meta.file_type().is_symlink() => {
            eprintln!("deskhand: bridge dir became a symlink after chmod; refusing");
            return None;
        }
        Ok(metadata) => metadata.mode() & 0o777,
        Err(error) => {
            eprintln!("deskhand: bridge dir re-stat failed: {error}");
            return None;
        }
    };
    if mode != 0o700 {
        eprintln!("deskhand: bridge dir mode {mode:o} is not 0700");
        return None;
    }
    Some(dir.join(file))
}

#[cfg(windows)]
fn bridge_pipe_name() -> String {
    // Named-pipe namespace is global; the identity embeds the username so
    // sessions do not collide, and its name so embedders do not either.
    crate::identity::get().bridge_pipe_name()
}

const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Why a browser call got no answer from the extension.
#[derive(Debug)]
enum CallError {
    /// The extension answered with an error (no such tab, a blocked site, ...).
    Extension(String),
    /// Nothing answered in time.
    Timeout(String),
    /// A link on the way to Chrome is down.
    Link(Link),
}

/// The links a browser call crosses: a peer MCP server ─rpc─▶ the bridge owner
/// ─local socket─▶ Chrome's native host ─stdio─▶ the extension. Each variant
/// names the one that failed, so the error can say what to do about it (#28).
#[derive(Debug, Clone, PartialEq)]
enum Link {
    /// This server owns the bridge, but no native host is connected to it.
    NoHost,
    /// The native host disconnected while the call was waiting.
    HostDropped,
    /// Writing the request failed (to the native host, or to the owner).
    WriteFailed(String),
    /// This server is a peer and its connection to the owner closed.
    OwnerGone,
    /// This server is a peer and the owner could not reach Chrome: the owner's
    /// own account, with its pid and version when it is new enough to send them.
    Owner {
        kind: String,
        pid: Option<u64>,
        version: Option<String>,
        detail: String,
    },
}

impl Link {
    /// Wire name, sent to peers along with an owner's link errors.
    fn kind(&self) -> &str {
        match self {
            Link::NoHost => "no_host",
            Link::HostDropped => "host_dropped",
            Link::WriteFailed(_) => "write_failed",
            Link::OwnerGone => "owner_gone",
            Link::Owner { kind, .. } => kind,
        }
    }
}

type Waiter = SyncSender<Result<Value, CallError>>;

/// Native host connections an owner has accepted, for error messages.
#[derive(Default)]
struct HostHistory {
    connections: u32,
    /// When the latest one connected or disconnected.
    changed_at: Option<Instant>,
}

/// State shared by the MCP thread and the bridge threads. A process is either
/// the owner (it holds the native host connection and serves peers over RPC)
/// or a peer (it forwards every call to the owner); it can switch from peer to
/// owner when the previous owner exits.
struct Hub {
    /// Owner: writer to the native host, once the extension connects.
    extension: Mutex<Option<SendHalf>>,
    /// Owner: calls waiting for an extension reply, keyed by wire id. Peer
    /// calls go through here too, re-numbered, so ids never collide.
    pending: Mutex<HashMap<u64, Waiter>>,
    /// Peer: writer to the owner's RPC endpoint.
    rpc: Mutex<Option<SendHalf>>,
    rpc_pending: Mutex<HashMap<u64, Waiter>>,
    next_id: AtomicU64,
    /// Owner: when this process took the bridge.
    owned_since: Mutex<Option<Instant>>,
    host: Mutex<HostHistory>,
    /// Owner: whether peers can reach it right now.
    peer_endpoint: AtomicBool,
    /// Not yet joined: why the last attempt to reach the owner failed.
    join_error: Mutex<Option<String>>,
}

impl Hub {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            extension: Mutex::new(None),
            pending: Mutex::new(HashMap::new()),
            rpc: Mutex::new(None),
            rpc_pending: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
            owned_since: Mutex::new(None),
            host: Mutex::new(HostHistory::default()),
            peer_endpoint: AtomicBool::new(false),
            join_error: Mutex::new(None),
        })
    }

    fn connected(&self) -> bool {
        self.rpc.lock().is_ok_and(|guard| guard.is_some())
            || self.extension.lock().is_ok_and(|guard| guard.is_some())
    }

    fn call(&self, command: &str, params: Value, timeout: Duration) -> Result<Value, CallError> {
        if self.rpc.lock().is_ok_and(|guard| guard.is_some()) {
            // The owner applies its own timeout first; wait a little longer so
            // its error, which says what actually went wrong, reaches us.
            return self.send(
                &self.rpc,
                &self.rpc_pending,
                command,
                params,
                timeout + Duration::from_secs(5),
                Link::OwnerGone,
            );
        }
        self.direct_call(command, params, timeout)
    }

    fn direct_call(
        &self,
        command: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, CallError> {
        let mut timeout = timeout;
        if lock(&self.extension).is_none() && self.starting_up().is_some() {
            let waited = wait_until(STARTUP_WAIT.min(timeout / 2), || {
                lock(&self.extension).is_some()
            });
            timeout = timeout.saturating_sub(waited);
        }
        self.send(
            &self.extension,
            &self.pending,
            command,
            params,
            timeout,
            Link::NoHost,
        )
    }

    /// Write one request to `writer` and wait for the reply routed to its id.
    /// Readers clear the writer before failing `pending`, so a request either
    /// sees no writer or is failed by the drain; it is never stranded.
    fn send(
        &self,
        writer: &Mutex<Option<SendHalf>>,
        pending: &Mutex<HashMap<u64, Waiter>>,
        command: &str,
        params: Value,
        timeout: Duration,
        gone: Link,
    ) -> Result<Value, CallError> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (waiter, reply) = sync_channel(1);
        lock(pending).insert(id, waiter);
        let request = json!({ "id": id, "command": command, "params": params });
        let written = {
            let mut guard = lock(writer);
            match guard.as_mut() {
                None => Err(gone),
                Some(stream) => writeln!(stream, "{request}")
                    .and_then(|()| stream.flush())
                    .map_err(|error| Link::WriteFailed(error.to_string())),
            }
        };
        if let Err(link) = written {
            lock(pending).remove(&id);
            return Err(CallError::Link(link));
        }
        match reply.recv_timeout(timeout) {
            Ok(outcome) => outcome,
            Err(_) => {
                lock(pending).remove(&id);
                Err(CallError::Timeout(format!(
                    "browser_{command} timed out waiting for the extension"
                )))
            }
        }
    }

    fn owns_bridge(&self) -> bool {
        lock(&self.owned_since).is_some()
    }

    /// How long ago this owner took the bridge, while Chrome has not connected
    /// yet and the extension's own retries have not run out.
    fn starting_up(&self) -> Option<Duration> {
        let since = (*lock(&self.owned_since))?.elapsed();
        (since < Duration::from_secs(bridge_diag::STARTUP_GRACE_SECS)
            && lock(&self.host).connections == 0)
            .then_some(since)
    }

    /// A call that finds no link while this server is starting up waits a
    /// little for one, so the first call after a restart does not fail on a
    /// connection that is a few seconds away.
    fn await_startup(&self) {
        if self.starting_up().is_some() {
            wait_until(STARTUP_WAIT, || self.connected());
        }
    }

    /// This owner, as `bridge-owner.json` and the `bridge_status` reply say it.
    fn owner_record(&self) -> OwnerRecord {
        let started_unix = lock(&self.owned_since).map_or(0, |at| {
            bridge_diag::unix_now().saturating_sub(at.elapsed().as_secs())
        });
        OwnerRecord {
            pid: std::process::id(),
            version: VERSION.into(),
            exe: bridge_diag::current_exe(),
            started_unix,
            extension_connected: lock(&self.extension).is_some(),
            host_connections: lock(&self.host).connections,
            peer_endpoint: self.peer_endpoint.load(Ordering::Relaxed),
        }
    }

    /// Rewrite `bridge-owner.json` after anything it reports changes.
    fn record_owner(&self) {
        if self.owns_bridge() {
            bridge_diag::write_owner_record(&self.owner_record());
        }
    }

    /// What the owner knows about its native host connections.
    fn host_history(&self) -> String {
        let since = lock(&self.owned_since)
            .map(|at| ago(at.elapsed()))
            .unwrap_or_else(|| "?".into());
        let host = lock(&self.host);
        match (host.connections, host.changed_at) {
            (0, _) | (_, None) => {
                format!("none has connected since it took the bridge {since} ago")
            }
            (count, Some(at)) => format!(
                "the last one disconnected {} ago, after {count} connection{} since it took the bridge {since} ago",
                ago(at.elapsed()),
                if count == 1 { "" } else { "s" }
            ),
        }
    }

    /// An owner's account of a link error, sent to the peer whose call it was.
    fn owner_detail(&self, link: &Link) -> String {
        match link {
            Link::NoHost => format!(
                "Chrome's native host is not connected to it — {}",
                self.host_history()
            ),
            Link::HostDropped => {
                "Chrome's native host disconnected from it while the call was waiting".into()
            }
            Link::WriteFailed(error) => {
                format!("it could not write to Chrome's native host: {error}")
            }
            Link::OwnerGone | Link::Owner { .. } => format!("{link:?}"),
        }
    }

    /// The tool error for a failed browser call. Extension errors pass through;
    /// a link error says which link broke, who holds it, and what to do next.
    fn explain(&self, command: &str, args: &Value, error: CallError) -> String {
        let link = match error {
            CallError::Extension(message) | CallError::Timeout(message) => return message,
            CallError::Link(link) => link,
        };
        let me = std::process::id();
        let (what, next) = match &link {
            Link::NoHost if self.starting_up().is_some() => (
                format!(
                    "this MCP server (pid {me}) took the browser bridge {} ago, and Chrome's extension has not \
                     connected to it yet",
                    ago(self.starting_up().unwrap_or_default())
                ),
                format!(
                    "this is expected right after a server starts or restarts: the extension reconnects on its own, \
                     at the latest about a minute after the bridge changed hands. Wait 30 seconds and retry; \
                     browser_list_tabs shows when it is back. Do not end processes or reload the extension for \
                     this. If it still fails after a minute, {CHECK_HOST}. {TABS_AFTER_RESTART}. {DESKTOP_MEANWHILE}"
                ),
            ),
            Link::NoHost if self.owns_bridge() => {
                let what = format!(
                    "this MCP server (pid {me}) owns the browser bridge, but Chrome's native host is not connected \
                     to it — {}",
                    self.host_history()
                );
                let next = match extension_problem() {
                    Some((said, step)) => {
                        format!("{said}, so {step}. {CHECK_HOST}. {DESKTOP_MEANWHILE}")
                    }
                    None => format!(
                        "the extension is installed, so Chrome reconnects within a minute on its own, and reloading \
                         it at chrome://extensions reconnects at once. {CHECK_HOST}. {DESKTOP_MEANWHILE}"
                    ),
                };
                (what, next)
            }
            Link::NoHost => self.not_joined(),
            Link::HostDropped => (
                format!(
                    "Chrome's native host disconnected from this MCP server (pid {me}), which owns the browser \
                     bridge, while the call was waiting (the extension was reloaded or updated, or Chrome stopped \
                     the host)"
                ),
                format!("{RETRY_ONCE}. If it keeps failing, {CHECK_HOST}"),
            ),
            Link::WriteFailed(error) => (
                format!(
                    "this MCP server (pid {me}) could not pass the call on toward Chrome: {error}"
                ),
                format!("{RETRY_ONCE}. If it keeps failing, {CHECK_HOST}"),
            ),
            Link::OwnerGone => (
                format!(
                    "this MCP server (pid {me}) reaches Chrome through another MCP server that owned the browser \
                     bridge, and that server exited"
                ),
                format!(
                    "this server takes over the bridge within a couple of seconds and the extension reconnects to \
                     it within seconds more, so {RETRY_ONCE}"
                ),
            ),
            Link::Owner {
                kind,
                pid,
                version,
                detail,
            } => {
                let owner = pid.map_or_else(
                    || "another MCP server".to_string(),
                    |pid| format!("pid {pid}"),
                );
                let build = match version {
                    Some(version) if version != VERSION => {
                        format!(", deskhand {version} while this server is {VERSION}")
                    }
                    _ => String::new(),
                };
                let what = format!(
                    "this MCP server (pid {me}) reaches Chrome through the browser bridge owner ({owner}{build}), \
                     which reports: {detail}"
                );
                let stale = format!(
                    "the bridge owner has no connection from Chrome. If {owner} is a stale MCP server, one from \
                     another build, or one running in a sandbox Chrome cannot reach, ending it lets a working \
                     server take over the bridge; otherwise reload the extension at chrome://extensions. \
                     {CHECK_HOST}. {DESKTOP_MEANWHILE}"
                );
                let next = match kind.as_str() {
                    "no_host"
                        if pid.is_some_and(|owner_pid| {
                            bridge_diag::read_owner_record()
                                .filter(|record| u64::from(record.pid) == owner_pid)
                                .and_then(|record| record.starting_up())
                                .is_some()
                        }) =>
                    {
                        let age = pid
                            .and_then(|owner_pid| {
                                bridge_diag::read_owner_record()
                                    .filter(|record| u64::from(record.pid) == owner_pid)
                                    .and_then(|record| record.starting_up())
                            })
                            .unwrap_or_default();
                        format!(
                            "{owner} took the bridge {} ago, and that is expected right after a server starts or \
                             restarts: the extension reconnects to it on its own, at the latest about a minute after \
                             the bridge changed hands. Wait 30 seconds and retry; do not end {owner} or reload the \
                             extension for this. If it still fails after a minute: {stale} {TABS_AFTER_RESTART}",
                            bridge_diag::ago_secs(age)
                        )
                    }
                    "no_host" => match extension_problem() {
                        Some((said, step)) => format!("{said}, so {step}. Then: {stale}"),
                        None => stale,
                    },
                    // An owner too old to say which link failed.
                    "unknown" => format!("retry once. If it fails the same way, {stale}"),
                    _ => format!("{RETRY_ONCE}. If it keeps failing, {CHECK_HOST}"),
                };
                (what, next)
            }
        };
        let mut message = format!("browser_{command} could not reach Chrome: {what}.");
        if let Some(session) = args.get("session_id").and_then(Value::as_str) {
            message.push_str(&format!(
                "\nsession_id \"{session}\" is not the cause: a session only keeps its own tabs, and every session \
                 of every MCP server on this computer shares the one extension connection."
            ));
        }
        message.push_str(&format!("\nnext: {next}."));
        message
    }
}

impl Hub {
    /// Why this server is not part of the bridge, naming whoever holds it and
    /// whether the extension is even installed (#36).
    fn not_joined(&self) -> (String, String) {
        let me = std::process::id();
        let owner = bridge_diag::read_owner_record().filter(|record| record.pid != me);
        let holder = match &owner {
            Some(record) => format!(
                "it is held by {}, {}",
                record.describe(),
                record.extension_state()
            ),
            None => {
                let servers = bridge_diag::running_servers();
                if servers.is_empty() {
                    "no other deskhand process is visible to this one, so it is held by another \
                     program, or by a server running as another user, elevated, or in a sandbox"
                        .to_string()
                } else {
                    let listed: Vec<String> = servers
                        .iter()
                        .take(6)
                        .map(|server| format!("pid {} ({})", server.pid, server.exe))
                        .collect();
                    format!(
                        "its owner did not record itself (servers before 0.7.3 do not); the other \
                         deskhand processes running now, one of which is probably the owner: {}",
                        listed.join(", ")
                    )
                }
            }
        };
        let why = lock(&self.join_error)
            .clone()
            .unwrap_or_else(|| "this server is still starting its first attempt to join".into());
        let what = format!(
            "this MCP server (pid {me}) has not joined the browser bridge: {holder}; {why}. This server retries \
             every 2 seconds."
        );

        let mut steps: Vec<String> = Vec::new();
        let mut said = String::new();
        if let Some((problem, step)) = extension_problem() {
            said = format!("\n{problem}");
            steps.push(step);
        }
        let denied = why.contains("different security contexts");
        match &owner {
            Some(record) if denied => steps.push(format!(
                "start this MCP server and pid {} from the same context so they can share the bridge, or end pid {} \
                 (it is deskhand) so this server can take the bridge over",
                record.pid, record.pid
            )),
            Some(record) if record.starting_up().is_some() => steps.push(format!(
                "pid {} took the bridge {} ago, which is expected to settle on its own within a minute; retry in \
                 30 seconds before ending anything",
                record.pid,
                bridge_diag::ago_secs(record.starting_up().unwrap_or_default())
            )),
            Some(record) if !record.extension_connected => steps.push(format!(
                "end pid {} if it is a stale or sandboxed server; this server then takes the bridge over",
                record.pid
            )),
            Some(record) => steps.push(format!(
                "retry in a few seconds; if it keeps failing, end pid {} so this server can take the bridge over",
                record.pid
            )),
            None if holder.contains("probably the owner") => steps.push(
                "if one of the processes above is a stale or older server, ending it lets this server take the \
                 bridge over; otherwise retry in a few seconds"
                    .into(),
            ),
            None => steps.push("retry in a few seconds".into()),
        }
        steps.push(CHECK_HOST.into());
        steps.push(DESKTOP_MEANWHILE.into());
        // Each step after the first starts a sentence.
        let steps: Vec<String> = steps
            .into_iter()
            .enumerate()
            .map(|(index, step)| if index == 0 { step } else { capitalised(&step) })
            .collect();
        let what = if said.is_empty() {
            what.trim_end_matches('.').to_string()
        } else {
            format!("{what}{said}")
        };
        (what, steps.join(". "))
    }
}

fn capitalised(text: &str) -> String {
    let mut chars = text.chars();
    chars.next().map_or_else(String::new, |first| {
        first.to_uppercase().chain(chars).collect()
    })
}

/// The extension this identity talks to is missing or off, as a sentence and
/// the step that fixes it.
fn extension_problem() -> Option<(String, String)> {
    let id = crate::identity::get().extension_ids.first()?.clone();
    bridge_diag::Presence::look(&id).problem(&id)
}

const CHECK_HOST: &str =
    "`deskhand check-native-host` in the user's own terminal shows which step Chrome fails at";
const DESKTOP_MEANWHILE: &str =
    "The desktop tools still work meanwhile: get_app_state on the browser window, then click";
const RETRY_ONCE: &str = "retry once in a few seconds (browser_list_tabs with the same session_id shows the link is \
     back). The interrupted action may or may not have happened: check with browser_snapshot before repeating \
     anything that is not safe to repeat";
const STARTUP_WAIT: Duration = Duration::from_secs(10);
const TABS_AFTER_RESTART: &str = "If this server or the bridge owner restarted, tabs opened before it are still \
     open but may no longer belong to this session: browser_list_tabs with all=true lists them, and \
     browser_use_tab takes one back instead of opening the page again";

/// `12s`, `4m`, `3h`: precise enough to tell a fresh disconnect from a stale one.
fn wait_until(limit: Duration, ready: impl Fn() -> bool) -> Duration {
    let start = Instant::now();
    while !ready() && start.elapsed() < limit {
        std::thread::sleep(Duration::from_millis(200));
    }
    start.elapsed()
}

fn ago(elapsed: Duration) -> String {
    let seconds = elapsed.as_secs();
    match seconds {
        0..90 => format!("{seconds}s"),
        90..5400 => format!("{}m", seconds / 60),
        _ => format!("{}h", seconds / 3600),
    }
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Hand a reply line to the call waiting on its id. `from_owner` marks replies
/// from the bridge owner, whose link errors are told apart from the extension's.
fn route(pending: &Mutex<HashMap<u64, Waiter>>, line: &str, from_owner: bool) {
    let Ok(reply) = serde_json::from_str::<Value>(line) else {
        return;
    };
    let Some(id) = reply.get("id").and_then(Value::as_u64) else {
        return;
    };
    let Some(waiter) = lock(pending).remove(&id) else {
        return;
    };
    let outcome = if reply.get("ok").and_then(Value::as_bool) == Some(true) {
        Ok(reply.get("result").cloned().unwrap_or(json!({})))
    } else {
        let message = reply
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("the extension reported an error")
            .to_string();
        match reply.get("link").filter(|_| from_owner) {
            Some(link) => Err(CallError::Link(Link::Owner {
                kind: link
                    .get("kind")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown")
                    .to_string(),
                pid: link.get("pid").and_then(Value::as_u64),
                version: link
                    .get("version")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                detail: message,
            })),
            // What owners before 0.7.2 said for every lost or missing host.
            None if from_owner && message == "the extension disconnected" => {
                Err(CallError::Link(Link::Owner {
                    kind: "unknown".into(),
                    pid: None,
                    version: None,
                    detail: message,
                }))
            }
            None => Err(CallError::Extension(message)),
        }
    };
    let _ = waiter.send(outcome);
}

/// Clear a dropped connection's writer, then fail everything still waiting on it.
fn drop_connection(
    writer: &Mutex<Option<SendHalf>>,
    pending: &Mutex<HashMap<u64, Waiter>>,
    link: &Link,
) {
    *lock(writer) = None;
    let stranded: Vec<Waiter> = lock(pending).drain().map(|(_, waiter)| waiter).collect();
    for waiter in stranded {
        let _ = waiter.send(Err(CallError::Link(link.clone())));
    }
}

pub struct BrowserBridge {
    hub: Arc<Hub>,
    /// Stable id for this MCP process — the Chrome extension keys tab ownership
    /// by client so one process's exit cleanup cannot close another's tabs.
    client_id: String,
}

impl BrowserBridge {
    pub fn new() -> Self {
        let hub = Hub::new();
        let background = Arc::clone(&hub);
        std::thread::spawn(move || run_bridge(&background));
        Self {
            hub,
            client_id: new_browser_client_id(),
        }
    }

    /// No listener — used when browser control is disabled so this process does
    /// not claim the single per-user bridge socket/pipe.
    pub fn inert() -> Self {
        Self {
            hub: Hub::new(),
            client_id: new_browser_client_id(),
        }
    }

    pub fn is_connected(&self) -> bool {
        self.connected()
    }

    fn connected(&self) -> bool {
        self.hub.connected()
    }

    /// Dispatch a `browser_*` call. `command` has the `browser_` prefix stripped.
    pub fn call(&mut self, command: &str, args: &Value) -> Result<String, String> {
        let wire = if command == "press_key" {
            "press"
        } else {
            command
        };
        self.call_json(command, args)
            .map(|result| describe(wire, &result, args))
    }

    /// The extension payload, before it is turned into tool text. Image tools
    /// need the bytes, which the text description does not carry.
    pub fn call_json(&mut self, command: &str, args: &Value) -> Result<Value, String> {
        if let Some(session) = args.get("session_id")
            && !session
                .as_str()
                .is_some_and(|id| !id.trim().is_empty() && id.encode_utf16().count() <= 128)
        {
            return Err("session_id must be a nonblank string of at most 128 characters".into());
        }
        if command == "fill" || command == "form_snapshot" {
            validated_frame_id(args)?;
        }
        if command == "fill" {
            validated_fill(args)?;
        }
        if !self.connected() {
            self.hub.await_startup();
        }
        if !self.connected() {
            return Err(self
                .hub
                .explain(command, args, CallError::Link(Link::NoHost)));
        }

        let command = if command == "press_key" {
            "press"
        } else {
            command
        };
        let mut params = self.params_for(command, args)?;
        if command == "upload_file" {
            let paths = crate::browser_upload::validated_paths_from_args(args)?;
            if let Some(map) = params.as_object_mut() {
                let metadata: Result<Vec<Value>, String> = paths.iter().map(|path| {
                    let size = std::fs::metadata(path).map_err(|_| "file metadata changed before attachment".to_string())?.len();
                    Ok(json!({"name": std::path::Path::new(path).file_name().unwrap_or_default().to_string_lossy(), "size": size}))
                }).collect();
                map.insert("expectedFiles".into(), json!(metadata?));
                map.insert("files".into(), json!(paths));
            }
        }
        if crate::identity::background_only()
            && let Some(map) = params.as_object_mut()
        {
            map.insert("backgroundOnly".into(), json!(true));
        }
        // The extension enforces the user's site rules, because only it knows
        // which page a tab is on at the moment of the action.
        let policy = crate::policy::current();
        if let Some(error) = policy.error() {
            return Err(format!("{error} — fix it before using the browser"));
        }
        if policy.has_site_rules()
            && let Some(map) = params.as_object_mut()
        {
            map.insert("sites".into(), policy.sites_json());
        }
        let timeout = call_timeout(command, args, policy.sites_ask());
        self.dispatch_with_timeout(command, params, timeout)
            .map_err(|error| self.hub.explain(command, args, error))
    }

    /// Build extension params, resolving 1-based `index` to an owned `tabId`
    /// for select_tab / close_tab when `tab_id` was omitted.
    fn params_for(&mut self, command: &str, args: &Value) -> Result<Value, String> {
        let mut params = normalise(command, args);
        if matches!(command, "select_tab" | "close_tab") {
            let needs_tab = params.get("tabId").and_then(Value::as_i64).is_none();
            if needs_tab && let Some(index) = args.get("index").and_then(Value::as_i64) {
                let tab_id = self.tab_id_for_index(index, args)?;
                if let Some(map) = params.as_object_mut() {
                    map.insert("tabId".into(), json!(tab_id));
                    map.remove("index");
                }
            }
        }
        Ok(params)
    }

    fn tab_id_for_index(&mut self, index: i64, args: &Value) -> Result<i64, String> {
        if index < 1 {
            return Err("index must be a 1-based tab position from browser_list_tabs".into());
        }
        let listed = self
            .dispatch(
                "list_tabs",
                normalise("list_tabs", &json!({"session_id": args.get("session_id")})),
            )
            .map_err(|error| self.hub.explain("list_tabs", args, error))?;
        let tabs = listed
            .get("tabs")
            .and_then(Value::as_array)
            .ok_or_else(|| "the extension returned no tab list".to_string())?;
        let idx = (index - 1) as usize;
        tabs.get(idx)
            .and_then(|tab| tab.get("tabId").and_then(Value::as_i64))
            .ok_or_else(|| {
                format!(
                    "no agent tab at index {index} — call browser_list_tabs ({} open)",
                    tabs.len()
                )
            })
    }

    fn dispatch(&mut self, command: &str, params: Value) -> Result<Value, CallError> {
        self.dispatch_with_timeout(command, params, CALL_TIMEOUT)
    }

    fn dispatch_with_timeout(
        &mut self,
        command: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, CallError> {
        let mut params = params;
        if let Some(map) = params.as_object_mut() {
            map.entry("clientId".to_string())
                .or_insert_with(|| json!(self.client_id.clone()));
        }
        self.hub.call(command, params, timeout)
    }
}

impl Default for BrowserBridge {
    fn default() -> Self {
        Self::new()
    }
}

/// Whether a Unix bridge socket path is owned by a live listener.
#[cfg(unix)]
fn bridge_socket_is_live(path: &std::path::Path) -> Result<bool, ()> {
    use std::os::unix::net::UnixStream;
    if !path.exists() {
        return Ok(false);
    }
    match UnixStream::connect(path) {
        Ok(_) => Ok(true),
        Err(error)
            if error.kind() == std::io::ErrorKind::NotFound
                || error.kind() == std::io::ErrorKind::ConnectionRefused =>
        {
            Ok(false)
        }
        Err(error) if error.raw_os_error() == Some(107) => {
            // ECONNREFUSED on platforms that map it oddly.
            Ok(false)
        }
        Err(_) => Err(()),
    }
}

#[cfg(unix)]
fn unlink_stale_bridge_socket(path: &std::path::Path) {
    if let Ok(false) = bridge_socket_is_live(path) {
        let _ = std::fs::remove_file(path);
    }
}

#[cfg(unix)]
struct BridgeSocketCleanup(std::path::PathBuf);

/// Named pipes vanish with their process; nothing to clean up.
#[cfg(windows)]
struct BridgeSocketCleanup;

#[cfg(unix)]
impl Drop for BridgeSocketCleanup {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

#[cfg(unix)]
fn endpoint_name(path: &std::path::Path) -> std::io::Result<interprocess::local_socket::Name<'_>> {
    path.as_os_str().to_fs_name::<GenericFilePath>()
}

/// Bind the bridge the native host connects to. Failing means another live
/// server owns it (a stale Unix socket file is cleared and retried once).
fn bind_bridge() -> Option<(
    interprocess::local_socket::Listener,
    Option<BridgeSocketCleanup>,
)> {
    #[cfg(unix)]
    {
        let path = bridge_socket_path()?;
        // Create-first: never unlink based on a probe that can race another
        // server binding between `bridge_socket_is_live` and `remove_file`.
        let listener = ListenerOptions::new()
            .name(endpoint_name(&path).ok()?)
            .create_sync()
            .ok()
            .or_else(|| {
                unlink_stale_bridge_socket(&path);
                ListenerOptions::new()
                    .name(endpoint_name(&path).ok()?)
                    .create_sync()
                    .ok()
            })?;
        use std::os::unix::fs::PermissionsExt;
        if let Err(error) = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))
        {
            eprintln!("deskhand: bridge socket chmod failed: {error}");
            return None;
        }
        Some((listener, Some(BridgeSocketCleanup(path))))
    }
    #[cfg(windows)]
    {
        let name = bridge_pipe_name().to_ns_name::<GenericNamespaced>().ok()?;
        ListenerOptions::new()
            .name(name)
            .create_sync()
            .ok()
            .map(|listener| (listener, None))
    }
}

/// The owner's endpoint for peer MCP processes: the bridge name plus `.rpc`.
#[cfg(unix)]
fn rpc_socket_path() -> Option<PathBuf> {
    let path = bridge_socket_path()?;
    let mut name = path.file_name()?.to_os_string();
    name.push(".rpc");
    Some(path.with_file_name(name))
}

fn bind_rpc() -> Option<(
    interprocess::local_socket::Listener,
    Option<BridgeSocketCleanup>,
)> {
    #[cfg(unix)]
    {
        let path = rpc_socket_path()?;
        // Only the bridge owner reaches this, so any file here is a dead owner's.
        let _ = std::fs::remove_file(&path);
        let listener = ListenerOptions::new()
            .name(endpoint_name(&path).ok()?)
            .create_sync()
            .ok()?;
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).ok()?;
        Some((listener, Some(BridgeSocketCleanup(path))))
    }
    #[cfg(windows)]
    {
        let name = format!("{}.rpc", bridge_pipe_name())
            .to_ns_name::<GenericNamespaced>()
            .ok()?;
        ListenerOptions::new()
            .name(name)
            .create_sync()
            .ok()
            .map(|listener| (listener, None))
    }
}

/// The owner's peer endpoint, or why it could not be reached.
pub(crate) fn connect_rpc() -> std::io::Result<Stream> {
    #[cfg(unix)]
    {
        let path = rpc_socket_path().ok_or_else(|| {
            std::io::Error::other(
                "there is no private directory for the bridge socket (see the server's log)",
            )
        })?;
        Stream::connect(endpoint_name(&path)?)
    }
    #[cfg(windows)]
    {
        let name = format!("{}.rpc", bridge_pipe_name()).to_ns_name::<GenericNamespaced>()?;
        Stream::connect(name)
    }
}

/// Owner election, repeated for the life of the process. The first server to
/// bind the bridge owns the extension and serves later servers over RPC, so
/// every MCP process gets the browser, each with its own tabs. When the owner
/// exits its peers lose the RPC link and run the election again.
fn run_bridge(hub: &Arc<Hub>) {
    loop {
        if let Some((listener, _cleanup)) = bind_bridge() {
            *lock(&hub.owned_since) = Some(Instant::now());
            *lock(&hub.join_error) = None;
            hub.record_owner();
            let peers = Arc::clone(hub);
            std::thread::spawn(move || serve_peers_for_life(&peers));
            serve_extension(hub, &listener);
            return;
        }
        let joined = connect_rpc();
        if let Err(error) = &joined {
            *lock(&hub.join_error) = Some(bridge_diag::join_failure(error));
        }
        if let Ok(stream) = joined {
            *lock(&hub.join_error) = None;
            let (recv, send) = stream.split();
            *lock(&hub.rpc) = Some(send);
            for line in BufReader::new(recv).lines() {
                let Ok(line) = line else { break };
                route(&hub.rpc_pending, &line, true);
            }
            drop_connection(&hub.rpc, &hub.rpc_pending, &Link::OwnerGone);
            // The owner went away. Give another survivor a moment to bind,
            // then take over ourselves if nobody did.
            std::thread::sleep(Duration::from_secs(1));
            continue;
        }
        // An owner is starting up, or one without the peer endpoint (an older
        // build) holds the bridge; accessibility tools still work meanwhile.
        std::thread::sleep(Duration::from_secs(2));
    }
}

fn accept_loop(listener: &interprocess::local_socket::Listener, mut on_stream: impl FnMut(Stream)) {
    let mut accept_failures: u32 = 0;
    loop {
        match listener.accept() {
            Ok(stream) => {
                accept_failures = 0;
                on_stream(stream);
            }
            Err(_) => {
                accept_failures = accept_failures.saturating_add(1);
                if accept_failures >= 8 {
                    // Persistent accept errors (listener torn down) — exit
                    // instead of spinning a CPU core.
                    return;
                }
                std::thread::sleep(Duration::from_millis(50 * u64::from(accept_failures)));
            }
        }
    }
}

/// Keep the peer endpoint open for as long as this process owns the bridge: a
/// closed one would lock every later MCP server out of the browser for good.
fn serve_peers_for_life(hub: &Arc<Hub>) {
    let mut reported = false;
    loop {
        match bind_rpc() {
            Some((listener, _cleanup)) => {
                hub.peer_endpoint.store(true, Ordering::Relaxed);
                hub.record_owner();
                reported = false;
                serve_peers(hub, &listener);
            }
            None if !reported => {
                eprintln!("deskhand: could not open the bridge for other MCP servers; retrying");
                reported = true;
            }
            None => {}
        }
        hub.peer_endpoint.store(false, Ordering::Relaxed);
        hub.record_owner();
        std::thread::sleep(Duration::from_secs(2));
    }
}

/// Accept the native host and route its replies to the waiting calls.
fn serve_extension(hub: &Arc<Hub>, listener: &interprocess::local_socket::Listener) {
    accept_loop(listener, |stream| {
        let (recv, send) = stream.split();
        *lock(&hub.extension) = Some(send);
        {
            let mut host = lock(&hub.host);
            host.connections += 1;
            host.changed_at = Some(Instant::now());
        }
        hub.record_owner();
        for line in BufReader::new(recv).lines() {
            let Ok(line) = line else { break };
            route(&hub.pending, &line, false);
        }
        // The host went away; clear the writer so `call` reports honestly, and
        // wake any in-flight call instead of letting it sit until CALL_TIMEOUT.
        drop_connection(&hub.extension, &hub.pending, &Link::HostDropped);
        lock(&hub.host).changed_at = Some(Instant::now());
        hub.record_owner();
    });
}

/// Serve each peer MCP process on its own thread: a peer stays connected for
/// its whole life, so serving it inline would strand every later peer.
fn serve_peers(hub: &Arc<Hub>, listener: &interprocess::local_socket::Listener) {
    accept_loop(listener, |stream| {
        let hub = Arc::clone(hub);
        std::thread::spawn(move || serve_peer(&hub, stream));
    });
}

fn serve_peer(hub: &Hub, stream: Stream) {
    let (recv, mut send) = stream.split();
    // Client ids seen on this peer, closed when it disconnects so only that
    // MCP process's tabs go.
    let mut client_ids: HashSet<String> = HashSet::new();
    for line in BufReader::new(recv).lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let response = match serde_json::from_str::<Value>(&line) {
            // Answered here, never forwarded: check-native-host asks it to say
            // who owns the bridge and whether the extension is connected.
            Ok(request)
                if request.get("command").and_then(Value::as_str) == Some("bridge_status") =>
            {
                json!({
                    "id": request.get("id").cloned().unwrap_or(json!(-1)),
                    "ok": true,
                    "result": hub.owner_record().to_json(),
                })
            }
            Ok(request) if request.get("command").and_then(Value::as_str).is_some() => {
                let id = request.get("id").cloned().unwrap_or(json!(-1));
                let command = request
                    .get("command")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let mut params = request
                    .get("params")
                    .cloned()
                    .filter(Value::is_object)
                    .unwrap_or(json!({}));
                let client_id = match params.get("clientId").and_then(Value::as_str) {
                    Some(client_id) if !client_id.is_empty() => client_id.to_string(),
                    // A peer that sends no clientId still gets one stable id.
                    _ => client_ids
                        .iter()
                        .find(|known| known.starts_with("rpc-"))
                        .cloned()
                        .unwrap_or_else(|| format!("rpc-{}", new_browser_client_id())),
                };
                params["clientId"] = json!(client_id);
                client_ids.insert(client_id);
                match hub.direct_call(command, params, CALL_TIMEOUT) {
                    Ok(result) => json!({ "id": id, "ok": true, "result": result }),
                    // Say which link failed and who we are, so the peer can tell
                    // the user which server to look at (#28).
                    Err(CallError::Link(link)) => json!({
                        "id": id,
                        "ok": false,
                        "error": hub.owner_detail(&link),
                        "link": { "kind": link.kind(), "pid": std::process::id(), "version": VERSION },
                    }),
                    Err(CallError::Extension(error) | CallError::Timeout(error)) => {
                        json!({ "id": id, "ok": false, "error": error })
                    }
                }
            }
            _ => json!({ "id": -1, "ok": false, "error": "invalid RPC request" }),
        };
        if writeln!(send, "{response}")
            .and_then(|()| send.flush())
            .is_err()
        {
            break;
        }
    }
    for client_id in client_ids {
        let _ = hub.direct_call(
            "close_client_tabs",
            json!({ "clientId": client_id }),
            Duration::from_secs(2),
        );
    }
}

/// Default wait for a user answering browser_request_credentials, and the cap.
const CREDENTIAL_WAIT_SECS: u64 = 180;
const CREDENTIAL_MAX_WAIT_SECS: u64 = 600;
/// Headroom over the extension's own waits, so it answers before we give up.
const PROMPT_GRACE: Duration = Duration::from_secs(15);

/// How long to wait for the extension. Anything that can put a prompt in front
/// of the user, or wait for a page to load, needs longer than a plain command.
fn call_timeout(command: &str, args: &Value, sites_ask: bool) -> Duration {
    let mut timeout = CALL_TIMEOUT;
    if command == "request_credentials" {
        let wait = args
            .get("timeout_seconds")
            .and_then(Value::as_u64)
            .unwrap_or(CREDENTIAL_WAIT_SECS)
            .clamp(10, CREDENTIAL_MAX_WAIT_SECS);
        timeout = Duration::from_secs(wait) + PROMPT_GRACE;
    }
    if sites_ask {
        // The extension's site approval prompt waits up to two minutes.
        timeout = timeout.max(Duration::from_secs(120) + PROMPT_GRACE);
    }
    if args.get("return_state").and_then(Value::as_bool) == Some(true)
        || args.get("wait_for_selector").is_some()
    {
        timeout += Duration::from_secs(15);
    }
    timeout
}

/// Translate tool arguments into the extension's parameter names.
fn normalise(_command: &str, args: &Value) -> Value {
    let mut params = json!({});
    let map = params.as_object_mut().expect("just built an object");
    if let Some(tab) = args.get("tab_id").and_then(Value::as_i64) {
        map.insert("tabId".into(), json!(tab));
    }
    if let Some(session) = args.get("session_id").filter(|v| !v.is_null()) {
        map.insert("sessionId".into(), session.clone());
    }
    for key in [
        "url", "text", "key", "index", "x", "y", "all", "query", "offset", "limit", "fields",
        "reason", "entries", "values", "action",
    ] {
        if let Some(value) = args.get(key) {
            map.insert(key.into(), value.clone());
        }
    }
    for (from, to) in [
        ("max_chars", "maxChars"),
        ("include_links", "includeLinks"),
        ("return_state", "returnState"),
        ("changes_only", "changesOnly"),
        ("expect_label", "expectLabel"),
        ("wait_for_selector", "waitForSelector"),
        ("wait_timeout_ms", "waitTimeoutMs"),
        ("bring_to_front", "bringToFront"),
        ("snapshot_id", "snapshotId"),
        ("frame_id", "frameId"),
        ("dialog_id", "dialogId"),
        ("prompt_text", "promptText"),
    ] {
        if let Some(value) = args.get(from) {
            map.insert(to.into(), value.clone());
        }
    }
    if let Some(seconds) = args.get("timeout_seconds").and_then(Value::as_u64) {
        map.insert(
            "timeoutMs".into(),
            json!(seconds.clamp(10, CREDENTIAL_MAX_WAIT_SECS) * 1000),
        );
    }
    // Keep `index` in the wire params for commands that still accept it; select_tab
    // / close_tab resolve index → tabId in `BrowserBridge::params_for` before dispatch.
    params
}

/// What browser_select_tab actually did (#43). The extension only shows an
/// agent tab on its own when the user is already looking at one of the
/// agent's tabs, so "switched" would often be false: say whether the tab is
/// now the window's visible tab, and how to show it when it is not.
fn describe_select(tab: i64, result: &Value) -> String {
    match result.get("activated").and_then(Value::as_bool) {
        Some(true) if result.get("windowFocused").and_then(Value::as_bool) == Some(true) => {
            format!("tab {tab} is now the visible tab and its Chrome window is in front")
        }
        Some(true) => format!("tab {tab} is now the visible tab in its window"),
        Some(false) => format!(
            "tab {tab} was NOT brought to front: the user is on one of their own tabs in that window, \
             so it stays in the background (browser_list_tabs still shows their tab as active). \
             browser_snapshot, browser_click, browser_type and browser_press_key work on it as it is; \
             pass bring_to_front=true to show it anyway, for example before native keyboard input or a screenshot"
        ),
        // An extension older than 0.9.3 does not report the outcome.
        None => format!(
            "asked Chrome to select tab {tab}; this browser extension is too old to report whether it became \
             visible — check browser_list_tabs, or update the extension"
        ),
    }
}

fn validated_frame_id(args: &Value) -> Result<(), String> {
    match args.get("frame_id") {
        None | Some(Value::Null) => Ok(()),
        Some(Value::String(id)) if !id.trim().is_empty() && id.chars().count() <= 64 => Ok(()),
        Some(_) => Err("frame_id must be the id from browser_frames".into()),
    }
}

fn validated_fill(args: &Value) -> Result<(), String> {
    let snapshot = args
        .get("snapshot_id")
        .and_then(Value::as_str)
        .unwrap_or("");
    if snapshot.trim().is_empty() || snapshot.chars().count() > 200 {
        return Err("snapshot_id must be the nonblank id from browser_form_snapshot".into());
    }
    let Some(entries) = args.get("entries").and_then(Value::as_array) else {
        return Err("entries must list 1 to 40 fields".into());
    };
    if entries.is_empty() || entries.len() > 40 {
        return Err("entries must list 1 to 40 fields".into());
    }
    let mut seen = std::collections::HashSet::new();
    for entry in entries {
        let Some(index) = entry.get("index").and_then(Value::as_i64) else {
            return Err("each entry needs an index from browser_form_snapshot".into());
        };
        if index < 0 {
            return Err("each entry needs an index from browser_form_snapshot".into());
        }
        if !seen.insert(index) {
            return Err(format!(
                "duplicate index {index} — each field may be filled once"
            ));
        }
        let Some(value) = entry.get("value") else {
            return Err(format!("index {index} has an unsupported value"));
        };
        if !fill_value_ok(value) {
            return Err(format!("index {index} has an unsupported value"));
        }
    }
    Ok(())
}

fn fill_value_ok(value: &Value) -> bool {
    match value {
        Value::String(text) => text.chars().count() <= 20_000,
        Value::Bool(_) => true,
        Value::Array(items) => {
            !items.is_empty()
                && items.len() <= 40
                && items.iter().all(|item| {
                    item.as_str()
                        .is_some_and(|text| text.chars().count() <= 20_000)
                })
                && items
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<std::collections::HashSet<_>>()
                    .len()
                    == items.len()
        }
        _ => false,
    }
}

fn form_text(value: &Value) -> String {
    match value {
        Value::String(text) => {
            let flat = text.replace('\n', " ");
            let mut shown = flat.chars().take(120).collect::<String>();
            if flat.chars().count() > 120 {
                shown.push('…');
            }
            format!("\"{}\"", shown.replace('"', "\\\""))
        }
        Value::Bool(flag) => if *flag { "true" } else { "false" }.to_string(),
        Value::Array(items) => items.iter().map(form_text).collect::<Vec<_>>().join(", "),
        _ => String::new(),
    }
}

fn describe_form_field(field: &Value) -> String {
    let mut line = format!(
        "  [{}] {}",
        field.get("index").and_then(Value::as_i64).unwrap_or(-1),
        field.get("type").and_then(Value::as_str).unwrap_or("?")
    );
    if let Some(name) = field
        .get("name")
        .and_then(Value::as_str)
        .filter(|name| !name.is_empty())
    {
        line.push_str(&format!(" \"{name}\""));
    }
    if field.get("secret").and_then(Value::as_bool) == Some(true) {
        line.push_str(" secret (value omitted)");
    } else if let Some(value) = field.get("value") {
        let rendered = form_text(value);
        if !rendered.is_empty() {
            line.push_str(&format!(" value={rendered}"));
        }
    }
    if let Some(checked) = field.get("checked").and_then(Value::as_bool) {
        line.push_str(if checked {
            " checked=true"
        } else {
            " checked=false"
        });
    }
    if let Some(option) = field.get("option") {
        let rendered = form_text(option);
        if !rendered.is_empty() {
            line.push_str(&format!(" option={rendered}"));
        }
    }
    if let Some(format) = field
        .get("format")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
    {
        line.push_str(&format!(" format={format}"));
    }
    if let Some(editable) = field.get("editable").and_then(Value::as_bool) {
        line.push_str(if editable {
            " editable"
        } else {
            " not editable"
        });
    }
    if field.get("required").and_then(Value::as_bool) == Some(true) {
        line.push_str(" required");
    }
    if field.get("invalid").and_then(Value::as_bool) == Some(true) {
        line.push_str(" invalid");
    }
    if let Some(validation) = field
        .get("validation")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
    {
        line.push_str(&format!(
            " validation={}",
            form_text(&Value::String(validation.to_string()))
        ));
    }
    if let Some(options) = field
        .get("options")
        .and_then(Value::as_array)
        .filter(|options| !options.is_empty())
    {
        let rendered = options
            .iter()
            .map(|option| {
                let value = option.get("value").and_then(Value::as_str).unwrap_or("");
                let label = option.get("label").and_then(Value::as_str).unwrap_or("");
                if label.is_empty() || label == value {
                    value.to_string()
                } else {
                    format!("{value}|{label}")
                }
            })
            .collect::<Vec<_>>()
            .join(", ");
        line.push_str(&format!(" options={rendered}"));
    }
    if field.get("multiple").and_then(Value::as_bool) == Some(true) {
        line.push_str(" multiple");
    }
    if let Some(unsupported) = field
        .get("unsupported")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
    {
        line.push_str(&format!(" unsupported={unsupported}"));
    }
    line
}

fn form_document_url(result: &Value) -> String {
    let raw = result.get("url").and_then(Value::as_str).unwrap_or("");
    if result
        .get("frameId")
        .and_then(Value::as_str)
        .is_none_or(str::is_empty)
    {
        return raw.to_string();
    }
    match raw.find(['?', '#']) {
        Some(at) => raw[..at].to_string(),
        None => raw.to_string(),
    }
}

fn describe_frames(result: &Value) -> String {
    let frames = result.get("frames").and_then(Value::as_array);
    let origin = result
        .get("parentOrigin")
        .and_then(Value::as_str)
        .unwrap_or("");
    let path = result
        .get("parentPath")
        .and_then(Value::as_str)
        .unwrap_or("");
    let mut lines = vec![format!(
        "frames: {} in {origin}{path}",
        frames.map(Vec::len).unwrap_or(0)
    )];
    if let Some(frames) = frames {
        for frame in frames {
            let id = frame.get("frameId").and_then(Value::as_str).unwrap_or("?");
            let frame_origin = frame.get("origin").and_then(Value::as_str).unwrap_or("");
            let frame_path = frame.get("path").and_then(Value::as_str).unwrap_or("");
            let mut line = format!("{id} {frame_origin}{frame_path}");
            if let Some(title) = frame
                .get("title")
                .and_then(Value::as_str)
                .filter(|title| !title.is_empty())
            {
                line.push_str(&format!(" \"{title}\""));
            }
            if frame.get("supported").and_then(Value::as_bool) == Some(true) {
                line.push_str(" supported");
            } else {
                let reason = frame
                    .get("reason")
                    .and_then(Value::as_str)
                    .unwrap_or("unsupported");
                line.push_str(&format!(" unsupported: {reason}"));
            }
            lines.push(line);
        }
    }
    lines.push("pass a supported frame_id to browser_form_snapshot; cross-origin, opaque, and closed-shadow frames are not inspected; file upload in frames is unsupported".to_string());
    lines.join("\n")
}

fn describe_form_snapshot(result: &Value) -> String {
    let fields = result.get("fields").and_then(Value::as_array);
    let mut summary = format!("fields: {}", fields.map(Vec::len).unwrap_or(0));
    if let Some(frames) = result
        .get("frames")
        .and_then(Value::as_u64)
        .filter(|frames| *frames > 0)
    {
        summary.push_str(&format!(
            "; {} not inspected; use browser_frames",
            frames_phrase(frames)
        ));
    }
    let mut lines = vec![
        format!(
            "{}  [{}]",
            result.get("title").and_then(Value::as_str).unwrap_or("?"),
            form_document_url(result)
        ),
        format!(
            "snapshot_id: {}",
            result
                .get("snapshotId")
                .and_then(Value::as_str)
                .unwrap_or("")
        ),
    ];
    if let Some(frame_id) = result
        .get("frameId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
    {
        lines.push(format!("frame_id: {frame_id}"));
    }
    lines.push(summary);
    if let Some(fields) = fields {
        lines.extend(fields.iter().map(describe_form_field));
    }
    lines.push("indices belong to this form snapshot only".to_string());
    lines.join("\n")
}

fn form_index_list(values: Option<&Vec<Value>>) -> String {
    values
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_i64)
                .map(|index| index.to_string())
                .collect::<Vec<_>>()
                .join(", ")
        })
        .unwrap_or_default()
}

fn describe_form_fill(result: &Value, tab: i64) -> String {
    let status = result
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("unknown");
    let applied = result.get("applied").and_then(Value::as_array);
    let remaining = result.get("remaining").and_then(Value::as_array);
    let applied_list = form_index_list(applied);
    let remaining_list = form_index_list(remaining);
    let applied_text = if applied_list.is_empty() {
        "no field was kept".to_string()
    } else {
        format!("applied index {applied_list} kept (not rolled back)")
    };
    let remaining_text = if remaining_list.is_empty() {
        "no remaining entries".to_string()
    } else {
        format!("remaining index {remaining_list} not applied")
    };
    let mut line = if status == "filled" {
        let mut text = format!(
            "filled {} field(s) in tab {tab}; values retained",
            applied.map(Vec::len).unwrap_or(0)
        );
        if let Some(validation) = result
            .get("validation")
            .and_then(Value::as_array)
            .filter(|items| !items.is_empty())
        {
            let notes = validation
                .iter()
                .map(|item| {
                    let index = item.get("index").and_then(Value::as_i64).unwrap_or(-1);
                    let message = item.get("message").and_then(Value::as_str).unwrap_or("");
                    format!(
                        "[{index}] {}",
                        form_text(&Value::String(message.to_string()))
                    )
                })
                .collect::<Vec<_>>()
                .join("; ");
            text.push_str(&format!("; validation: {notes}"));
        } else {
            text.push_str("; no validation errors");
        }
        text.push_str("; form was not submitted");
        if let Some(note) = result
            .get("note")
            .and_then(Value::as_str)
            .filter(|note| !note.is_empty())
        {
            text.push_str(&format!("; {note}"));
        }
        text
    } else if status == "stopped" {
        let mut text = format!("stopped in tab {tab}; {applied_text}; {remaining_text}");
        if let Some(reason) = result
            .get("reason")
            .and_then(Value::as_str)
            .filter(|reason| !reason.is_empty() && *reason != "value not retained")
        {
            text.push_str(&format!("; {reason}"));
        }
        if let Some(index) = result
            .get("mismatch")
            .and_then(|item| item.get("index"))
            .and_then(Value::as_i64)
        {
            text.push_str(&format!("; value not retained at index {index}"));
        }
        if let Some(fresh) = result
            .get("newFields")
            .and_then(Value::as_array)
            .filter(|items| !items.is_empty())
        {
            let names = fresh
                .iter()
                .map(|field| {
                    let name = field.get("name").and_then(Value::as_str).unwrap_or("");
                    let kind = field.get("type").and_then(Value::as_str).unwrap_or("?");
                    let required = if field.get("required").and_then(Value::as_bool) == Some(true) {
                        ", required"
                    } else {
                        ""
                    };
                    format!("\"{name}\" ({kind}{required})")
                })
                .collect::<Vec<_>>()
                .join(", ");
            text.push_str(&format!("; new field {names}"));
        }
        text.push_str("; take a new browser_form_snapshot before filling anything else");
        text
    } else {
        let mut text = format!(
            "fill outcome unknown in tab {tab}; {applied_text}; {remaining_text}; inspect the page before any further fill"
        );
        if let Some(message) = result
            .get("message")
            .and_then(Value::as_str)
            .filter(|message| !message.is_empty())
        {
            text.push_str(&format!("; {message}"));
        }
        text
    };
    if let Some(frame_id) = result
        .get("frameId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
    {
        line.push_str(&format!("; frame_id {frame_id}"));
    }
    if let Some(error) = result
        .get("postStateError")
        .and_then(Value::as_str)
        .filter(|error| !error.is_empty())
    {
        line.push_str(&format!(
            "; post-fill observation unavailable: {error}; inspect the page before any further fill"
        ));
    }
    line
}

/// Render a reply as the tool text the macOS server produces.
fn describe(command: &str, result: &Value, args: &Value) -> String {
    match command {
        // A freshly opened tab has not loaded yet, so the reply usually carries
        // no title and no url. Echo the requested address instead of rendering
        // an empty pair the model would read as a failed open.
        "open_tab" => {
            let tab = result.get("tabId").and_then(Value::as_i64).unwrap_or(-1);
            let title = result.get("title").and_then(Value::as_str).unwrap_or("");
            let url = result
                .get("url")
                .and_then(Value::as_str)
                .filter(|url| !url.is_empty() && *url != "about:blank")
                .or_else(|| args.get("url").and_then(Value::as_str))
                .unwrap_or("about:blank");
            if title.is_empty() {
                format!("opened {url} in the agent tab group (tab_id={tab})")
            } else {
                format!("opened tab_id={tab} — {title}  [{url}]")
            }
        }
        "list_tabs" => describe_tabs(result),
        "use_tab" => {
            let tab = result
                .get("tabId")
                .and_then(Value::as_i64)
                .or_else(|| args.get("tab_id").and_then(Value::as_i64))
                .unwrap_or(-1);
            if result.get("adopted").and_then(Value::as_bool) != Some(true) {
                return format!("tab {tab} was already the agent's — nothing to take over");
            }
            format!(
                "now driving the user's tab {tab} — {}  [{}]. It stayed where it was; \
                 call browser_release_tab when done, and never browser_close_tab it.",
                result.get("title").and_then(Value::as_str).unwrap_or(""),
                result.get("url").and_then(Value::as_str).unwrap_or("")
            )
        }
        "preserve_tab" => format!(
            "{}: tab {}; ownership_released={}; {}; browser-session handle only; website draft saving unverified; re-adopt explicitly to resume. {}",
            result
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("preservation_unverified"),
            result.get("tabId").and_then(Value::as_i64).unwrap_or(-1),
            result
                .get("ownershipReleased")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            result
                .get("resumeUrl")
                .and_then(Value::as_str)
                .unwrap_or("URL unavailable"),
            result.get("cleanupWarnings").unwrap_or(&Value::Null)
        ),
        "release_tab" => {
            let tab = result
                .get("released")
                .and_then(Value::as_i64)
                .or_else(|| args.get("tab_id").and_then(Value::as_i64))
                .unwrap_or(-1);
            format!("released tab {tab} back to the user")
        }
        "snapshot" => format!(
            "{}{}",
            describe_readiness(result),
            describe_snapshot(result)
        ),
        "frames" => describe_frames(result),
        "form_snapshot" => {
            let mut line = format!(
                "{}{}",
                describe_readiness(result),
                describe_form_snapshot(result)
            );
            if let Some(snapshot) = result.get("snapshot") {
                line.push_str(&format!(
                    "\n\npage after the action (a number stays valid until it is reported gone):\n{}",
                    describe_snapshot(snapshot)
                ));
            }
            line
        }
        "fill" => {
            let tab = args.get("tab_id").and_then(Value::as_i64).unwrap_or(-1);
            let line = describe_form_fill(result, tab);
            match result.get("snapshot") {
                Some(snapshot) => format!(
                    "{line}\n\n{}page after the action (a number stays valid until it is reported gone):\n{}",
                    describe_readiness(result),
                    describe_snapshot(snapshot)
                ),
                None => line,
            }
        }
        "read" => describe_read(result),
        "request_credentials" => describe_credentials(result, args),
        "close_all_tabs" => {
            let closed = result.get("closed").and_then(Value::as_i64).unwrap_or(0);
            let released = result.get("released").and_then(Value::as_i64).unwrap_or(0);
            let mut parts: Vec<String> = Vec::new();
            if closed > 0 {
                parts.push(format!(
                    "closed {closed} agent tab{} and removed the tab group",
                    if closed == 1 { "" } else { "s" }
                ));
            }
            if released > 0 {
                parts.push(format!(
                    "released or retained {released} tab{} without closing",
                    if released == 1 { "" } else { "s" }
                ));
            }
            if let Some(warnings) = result.get("warnings").and_then(Value::as_array) {
                parts.extend(
                    warnings
                        .iter()
                        .filter_map(Value::as_str)
                        .map(|w| format!("warning: {w}")),
                );
            }
            if parts.is_empty() {
                "nothing to clean up — the agent had no tabs open".to_string()
            } else {
                parts.join(", ")
            }
        }
        // The remaining commands have no interesting payload, so the useful
        // confirmation is what was done and where. Worded as the macOS server
        // words it, so a model reads the same feedback on either platform.
        other => {
            let tab = match other {
                "select_tab" => result.get("tabId").and_then(Value::as_i64),
                "close_tab" => result
                    .get("closed")
                    .and_then(Value::as_i64)
                    .or_else(|| result.get("released").and_then(Value::as_i64))
                    .or_else(|| result.get("tabId").and_then(Value::as_i64)),
                _ => None,
            }
            .or_else(|| args.get("tab_id").and_then(Value::as_i64))
            .or_else(|| args.get("index").and_then(Value::as_i64))
            .unwrap_or(-1);
            let line = match other {
                "click" => format!("clicked in tab {tab}{}", describe_click_route(result)),
                "handle_dialog" => {
                    let dialog = result.get("dialog");
                    let id = dialog
                        .and_then(|d| d.get("id"))
                        .and_then(Value::as_str)
                        .unwrap_or("?");
                    let kind = dialog
                        .and_then(|d| d.get("type"))
                        .and_then(Value::as_str)
                        .unwrap_or("dialog");
                    let message = dialog
                        .and_then(|d| d.get("message"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let verb = if result.get("action").and_then(Value::as_str) == Some("dismiss") {
                        "dismissed"
                    } else {
                        "accepted"
                    };
                    format!("{verb} JavaScript {kind} {id} in tab {tab}: \"{message}\"")
                }
                "page_errors" => {
                    let entries = result.get("entries").and_then(Value::as_array);
                    let count = entries.map(Vec::len).unwrap_or(0);
                    let since = result.get("since").and_then(Value::as_str).unwrap_or("?");
                    let mut lines =
                        vec![format!("page errors in tab {tab}: {count} since {since}")];
                    if let Some(note) = result
                        .get("note")
                        .and_then(Value::as_str)
                        .filter(|note| !note.is_empty())
                    {
                        lines.push(note.to_string());
                    }
                    if let Some(entries) = entries {
                        for entry in entries {
                            let kind = entry.get("kind").and_then(Value::as_str).unwrap_or("error");
                            let ago = entry.get("ago").and_then(Value::as_str).unwrap_or("?");
                            let text = entry.get("text").and_then(Value::as_str).unwrap_or("");
                            let url = entry.get("url").and_then(Value::as_str).unwrap_or("");
                            lines.push(format!(
                                "  {ago} {kind} {text}{}",
                                if url.is_empty() {
                                    String::new()
                                } else {
                                    format!(" {url}")
                                }
                            ));
                        }
                    }
                    if count == 0 {
                        lines.push("  none".to_string());
                    }
                    lines.join("\n")
                }
                "hover" => {
                    let target = result
                        .get("target")
                        .and_then(Value::as_str)
                        .unwrap_or("element");
                    if result.get("route").and_then(Value::as_str) == Some("input") {
                        format!("hovered in tab {tab} — {target}, with a real mouse move")
                    } else {
                        let why = result
                            .get("why")
                            .and_then(Value::as_str)
                            .unwrap_or("real input could not reach it");
                        format!("hovered in tab {tab} — {target}, as page events ({why})")
                    }
                }
                "select_option" => {
                    let selected = result
                        .get("selected")
                        .and_then(Value::as_array)
                        .map(|items| {
                            items
                                .iter()
                                .filter_map(Value::as_str)
                                .collect::<Vec<_>>()
                                .join(", ")
                        })
                        .unwrap_or_default();
                    let target = result
                        .get("target")
                        .and_then(Value::as_str)
                        .unwrap_or("select");
                    let verb = if result.get("changed").and_then(Value::as_bool) == Some(false) {
                        "already selected"
                    } else {
                        "chose"
                    };
                    format!("{verb} {selected} in tab {tab} — {target}")
                }
                "type" => format!(
                    "typed {} characters into tab {tab}",
                    args.get("text")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .chars()
                        .count()
                ),
                "press" => {
                    let mut line = format!(
                        "pressed {} in tab {tab}",
                        args.get("key").and_then(Value::as_str).unwrap_or("?")
                    );
                    // Tab says where focus went, so the next type is not a guess.
                    if result.get("handledByPage").and_then(Value::as_bool) == Some(true) {
                        line.push_str(" — the page handled it itself");
                    } else if let Some(focused) = result.get("focused").and_then(Value::as_str) {
                        line.push_str(&format!(" — focus is now on {focused}"));
                    }
                    line
                }
                "navigate" => format!(
                    "navigated tab {tab} to {}",
                    args.get("url").and_then(Value::as_str).unwrap_or("")
                ),
                "upload_file" => describe_upload(result, tab),
                "select_tab" => describe_select(tab, result),
                // An adopted tab comes back as a release, so say what happened.
                "close_tab" if result.get("released").is_some() => {
                    format!("tab {tab} was the user's — released it instead of closing")
                }
                "close_tab" => format!("closed tab {tab}"),
                _ => format!("{other} ok"),
            };
            // return_state: the page as it stands after the action.
            match result.get("snapshot") {
                Some(snapshot) => format!(
                    "{line}\n\n{}page after the action (a number stays valid until it is reported gone):\n{}",
                    describe_readiness(result),
                    describe_snapshot(snapshot)
                ),
                None => line,
            }
        }
    }
}

fn format_file_input_snapshot_suffix(element: &Value) -> String {
    if element.get("fileInput").and_then(Value::as_bool) != Some(true) {
        return String::new();
    }
    let mut extra = String::new();
    if element.get("multiple").and_then(Value::as_bool) == Some(true) {
        extra.push_str(" (multiple)");
    }
    if let Some(accept) = element.get("accept").and_then(Value::as_str)
        && !accept.is_empty()
    {
        extra.push_str(&format!(" accept={accept}"));
    }
    if let Some(count) = element.get("selectedCount").and_then(Value::as_u64)
        && count > 0
    {
        extra.push_str(&format!(" {count} selected"));
    }
    extra
}

fn describe_upload(result: &Value, tab: i64) -> String {
    if result.get("status").and_then(Value::as_str) == Some("attachment_unverified") {
        return format!(
            "attachment_unverified: {}",
            result
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("attachment attempted; inspect before retrying")
        );
    }
    let count = result
        .get("selectedCount")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let mut line = format!("selected {count} file(s) on file input in tab {tab}");
    if let Some(target) = result.get("target").and_then(Value::as_str) {
        line.push_str(&format!(" — {target}"));
    }
    if let Some(files) = result.get("files").and_then(Value::as_array) {
        let names: Vec<String> = files
            .iter()
            .filter_map(|file| file.get("name").and_then(Value::as_str).map(str::to_string))
            .collect();
        if !names.is_empty() {
            line.push_str(&format!(": {}", names.join(", ")));
        }
    }
    if result.get("inputReplaced").and_then(Value::as_bool) == Some(true) {
        line.push_str(
            "; the page replaced the input after receiving the file(s); the upload has most likely started; inspect the page before attaching again",
        );
    } else if result.get("inputCleared").and_then(Value::as_bool) == Some(true) {
        line.push_str(
            "; the page emptied the input after receiving the file(s); the upload has most likely started; inspect the page before attaching again",
        );
    }
    if let Some(error) = result.get("postStateError").and_then(Value::as_str) {
        line.push_str(&format!(
            "; post-selection observation unavailable: {error}; do not attach again"
        ));
    }
    line.push_str(
        "; the browser input received the file(s) — website upload completion is not verified here",
    );
    line
}

/// Which element an indexed click pressed and how, so a click the page ignored
/// can be told from one that went to a stale index. Coordinate clicks, and
/// extensions older than 0.9.2, report neither.
fn describe_click_route(result: &Value) -> String {
    let Some(target) = result.get("target").and_then(Value::as_str) else {
        return String::new();
    };
    match result.get("route").and_then(Value::as_str) {
        Some("input") => format!(" — {target}, with real mouse input"),
        _ => {
            let why = result
                .get("why")
                .and_then(Value::as_str)
                .unwrap_or("real input could not reach it");
            format!(" — {target}, as page events ({why})")
        }
    }
}

/// Readiness is separate from action success; never imply a retry is safe.
fn describe_readiness(result: &Value) -> String {
    let Some(readiness) = result.get("readiness") else {
        // A current extension always reports readiness with an action's
        // snapshot, and a total with a snapshot. Without them the extension is
        // older than this server and silently ignored the new arguments; say so
        // rather than let the agent believe it waited or paged.
        let stale = result.get("snapshot").is_some()
            || (result.get("elements").is_some() && result.get("total").is_none());
        return if stale {
            "note: the Chrome extension is older than this server, so wait_for_selector, offset and limit were ignored — update it and reload it at chrome://extensions.\n".to_string()
        } else {
            String::new()
        };
    };
    let status = readiness
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("unknown");
    let condition = readiness
        .get("condition")
        .and_then(Value::as_str)
        .unwrap_or("unknown");
    let elapsed = readiness
        .get("elapsedMs")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let mut line = format!("readiness: {status} ({condition}, {elapsed} ms)");
    if let Some(selector) = readiness.get("selector").and_then(Value::as_str) {
        line.push_str(&format!(" selector={selector}"));
    }
    if let Some(error) = readiness.get("error").and_then(Value::as_str) {
        line.push_str(&format!(" — {error}"));
    }
    if let Some(frames) = readiness
        .get("frames")
        .and_then(Value::as_u64)
        .filter(|&n| n > 0)
    {
        line.push_str(&format!(" — not searched: {}", frames_phrase(frames)));
    }
    line.push_str("; only the stated condition was checked, not general app readiness. Re-observe with browser_snapshot before repeating a non-idempotent action.\n");
    line
}

/// Snapshots and selector waits see the page and its open shadow roots, not
/// the documents inside frames; say how many visible frames were left out.
fn frames_phrase(frames: u64) -> String {
    if frames == 1 {
        "1 embedded frame".to_string()
    } else {
        format!("{frames} embedded frames")
    }
}

fn frames_note(frames: u64) -> String {
    format!(
        "note: {} on the page {} not searched — controls inside a frame are not listed here; take a screenshot to see them",
        frames_phrase(frames),
        if frames == 1 { "was" } else { "were" }
    )
}

/// browser_read: the page text, and where to continue if it was cut off.
fn describe_read(result: &Value) -> String {
    let text = result.get("text").and_then(Value::as_str).unwrap_or("");
    let total = result.get("total").and_then(Value::as_u64).unwrap_or(0);
    let offset = result.get("offset").and_then(Value::as_u64).unwrap_or(0);
    let end = result.get("end").and_then(Value::as_u64).unwrap_or(total);
    let mut out = format!(
        "{}  [{}]",
        result.get("title").and_then(Value::as_str).unwrap_or("?"),
        result.get("url").and_then(Value::as_str).unwrap_or("")
    );
    if let Some(matches) = result.get("matches").and_then(Value::as_u64) {
        out.push_str(&format!(
            "\n{matches} matching line{}",
            if matches == 1 { "" } else { "s" }
        ));
    }
    out.push_str("\n\n");
    out.push_str(if text.is_empty() && total == 0 {
        "(no readable text on this page)"
    } else {
        text
    });
    if offset > 0 || end < total {
        out.push_str(&format!(
            "\n\n… showing characters {offset}–{end} of {total}"
        ));
        if end < total {
            out.push_str(&format!(
                "; call browser_read again with offset={end} for more"
            ));
        }
    }
    if let Some(links) = result.get("links").and_then(Value::as_array) {
        out.push_str(&format!("\n\nlinks ({}):", links.len()));
        for link in links {
            out.push_str(&format!(
                "\n  {}  [{}]",
                link.get("text").and_then(Value::as_str).unwrap_or(""),
                link.get("href").and_then(Value::as_str).unwrap_or("")
            ));
        }
    }
    out
}

/// browser_request_credentials: what happened, never what was typed.
fn describe_credentials(result: &Value, args: &Value) -> String {
    let origin = result
        .get("origin")
        .and_then(Value::as_str)
        .unwrap_or("the site");
    if result.get("timedOut").and_then(Value::as_bool) == Some(true) {
        return format!(
            "the user did not answer the sign-in prompt for {origin} in time; nothing was filled"
        );
    }
    if result.get("cancelled").and_then(Value::as_bool) == Some(true) {
        return format!("the user cancelled the sign-in prompt for {origin}; nothing was filled");
    }
    if let Some(reason) = result.get("failed").and_then(Value::as_str) {
        return format!("error: could not show the sign-in prompt: {reason}");
    }
    let ids = |key: &str| -> Vec<String> {
        result
            .get(key)
            .and_then(Value::as_array)
            .map(|list| {
                list.iter()
                    .filter_map(Value::as_i64)
                    .map(|index| index.to_string())
                    .collect()
            })
            .unwrap_or_default()
    };
    let (filled, missing) = (ids("filled"), ids("missing"));
    let tab = args.get("tab_id").and_then(Value::as_i64).unwrap_or(-1);
    let mut line = format!(
        "the user filled {} field{} on {origin} in tab {tab} (index {}); the values are not shown to you. Submit the form yourself, for example by clicking its sign-in button.",
        filled.len(),
        if filled.len() == 1 { "" } else { "s" },
        filled.join(", ")
    );
    if !missing.is_empty() {
        line.push_str(&format!(
            " Index {} had left the page and was not filled.",
            missing.join(", ")
        ));
    }
    line
}

fn describe_tabs(result: &Value) -> String {
    let tabs = result
        .get("tabs")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let every_tab = result.get("scope").and_then(Value::as_str) == Some("all");
    if tabs.is_empty() {
        return if every_tab {
            "Chrome has no tabs open".to_string()
        } else {
            "the agent has no tabs open yet — call browser_open_tab".to_string()
        };
    }
    let count = format!(
        "{} tab{}",
        tabs.len(),
        if tabs.len() == 1 { "" } else { "s" }
    );
    let mut lines = vec![if every_tab {
        format!("every Chrome tab ({count}):")
    } else {
        format!("agent tab group ({count}):")
    }];
    for tab in tabs {
        let mut line = format!(
            "{}tab_id={}  {}  [{}]",
            if tab.get("active").and_then(Value::as_bool) == Some(true) {
                "* "
            } else {
                "  "
            },
            tab.get("tabId").and_then(Value::as_i64).unwrap_or(-1),
            tab.get("title").and_then(Value::as_str).unwrap_or(""),
            tab.get("url").and_then(Value::as_str).unwrap_or("")
        );
        // Only the whole-browser view mixes ownership, so only it needs the tag.
        if every_tab {
            let flag = |key: &str| tab.get(key).and_then(Value::as_bool);
            line.push_str(if flag("adopted") == Some(true) {
                "  (agent is driving this — the user's tab)"
            } else if flag("owned") == Some(true) {
                "  (agent's own tab)"
            } else if flag("otherAgent") == Some(true) {
                "  (another agent's tab)"
            } else if flag("attachable") == Some(false) {
                "  (Chrome page — cannot be automated)"
            } else {
                "  (the user's — browser_use_tab to drive it)"
            });
        }
        lines.push(line);
    }
    if every_tab {
        lines.push("* = active in its window".to_string());
    }
    if let Some(closed) = result
        .get("recentlyClosed")
        .and_then(Value::as_array)
        .filter(|items| !items.is_empty())
    {
        lines.push("closed in the last hour:".to_string());
        for entry in closed {
            let id = entry.get("tabId").and_then(Value::as_i64).unwrap_or(-1);
            let detail = entry
                .get("detail")
                .and_then(Value::as_str)
                .unwrap_or("closed");
            lines.push(format!("  tab_id={id} {detail}"));
        }
    }
    lines.join("\n")
}

fn describe_snapshot(result: &Value) -> String {
    if let Some(dialog) = result.get("jsDialog") {
        let id = dialog.get("id").and_then(Value::as_str).unwrap_or("?");
        let kind = dialog
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("alert");
        let message = dialog.get("message").and_then(Value::as_str).unwrap_or("");
        return format!(
            "JavaScript {kind} dialog {id} is open and the page is paused: \"{message}\". Call browser_handle_dialog with dialog_id={id}"
        );
    }
    let mut lines = vec![format!(
        "{}  [{}]",
        result.get("title").and_then(Value::as_str).unwrap_or("?"),
        result.get("url").and_then(Value::as_str).unwrap_or("")
    )];
    if result.get("mode").and_then(Value::as_str) == Some("changes") {
        return describe_changes(result, lines.remove(0));
    }
    if let Some(reason) = result.get("fullReason").and_then(Value::as_str) {
        lines.push(format!("full snapshot: {reason}"));
    }
    if let Some(total) = result.get("total").and_then(Value::as_u64) {
        let offset = result.get("offset").and_then(Value::as_u64).unwrap_or(0);
        let limit = result.get("limit").and_then(Value::as_u64).unwrap_or(250);
        let scope = result
            .get("scope")
            .and_then(Value::as_str)
            .unwrap_or("page");
        lines.push(format!(
            "scope: {scope}; offset={offset}, limit={limit}, total={total}"
        ));
        if result.get("truncated").and_then(Value::as_bool) == Some(true)
            && let Some(next) = result.get("nextOffset").and_then(Value::as_u64)
        {
            lines.push(format!("truncated — continue with browser_snapshot offset={next}, limit={limit} (same tab_id/session_id; numbers stay valid until reported gone)"));
        }
        if let Some(frames) = result
            .get("frames")
            .and_then(Value::as_u64)
            .filter(|&n| n > 0)
        {
            lines.push(frames_note(frames));
        }
    }
    for element in result
        .get("elements")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
    {
        lines.push(snapshot_row(&element, ""));
    }
    lines.join("\n")
}

/// One element line, the same for full rows and for change-list rows.
fn snapshot_row(element: &Value, marker: &str) -> String {
    let label = element.get("label").and_then(Value::as_str).unwrap_or("");
    let back = if !marker.is_empty() && element.get("back").and_then(Value::as_bool) == Some(true) {
        " (back)"
    } else {
        ""
    };
    let prefix = if marker.is_empty() {
        "  ".to_string()
    } else {
        format!("  {marker} ")
    };
    format!(
        "{prefix}[{}] {}{}{}{}{back}",
        element.get("i").and_then(Value::as_i64).unwrap_or(-1),
        element.get("tag").and_then(Value::as_str).unwrap_or("?"),
        if label.is_empty() {
            String::new()
        } else {
            format!(" \"{label}\"")
        },
        format_file_input_snapshot_suffix(element),
        if element.get("inView").and_then(Value::as_bool) == Some(false) {
            "  (scrolled out of view)"
        } else {
            ""
        }
    )
}

/// A snapshot taken with changes_only: what was added, changed or removed
/// since the caller last saw this page.
fn describe_changes(result: &Value, header: String) -> String {
    let list = |key: &str| {
        result
            .get(key)
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
    };
    let (added, changed, removed) = (list("added"), list("changed"), list("removed"));
    let count = |key: &str| result.get(key).and_then(Value::as_u64).unwrap_or(0);
    let mut lines = vec![header];
    if added.is_empty() && changed.is_empty() && removed.is_empty() {
        lines.push(format!(
            "no changes since your last snapshot of this page ({} elements)",
            count("total")
        ));
    } else {
        let scope = result
            .get("scope")
            .and_then(Value::as_str)
            .unwrap_or("page");
        lines.push(format!(
            "changes since your last snapshot of this page (scope: {scope}; {} added, {} changed, {} removed, {} unchanged)",
            added.len(),
            changed.len(),
            removed.len(),
            count("unchanged")
        ));
        lines.extend(added.iter().map(|e| snapshot_row(e, "+")));
        lines.extend(changed.iter().map(|e| snapshot_row(e, "~")));
        if !removed.is_empty() {
            let mut gone = removed
                .iter()
                .take(40)
                .map(|n| format!("[{}]", n.as_i64().unwrap_or(-1)))
                .collect::<Vec<_>>()
                .join(", ");
            if removed.len() > 40 {
                gone.push_str(&format!(", and {} more", removed.len() - 40));
            }
            lines.push(format!("  − gone: {gone}"));
        }
    }
    let unlisted = count("unlisted");
    if unlisted > 0 {
        lines.push(format!(
            "  {unlisted} more elements you have not listed yet — page through them with browser_snapshot offset and limit"
        ));
    }
    if let Some(frames) = result
        .get("frames")
        .and_then(Value::as_u64)
        .filter(|&n| n > 0)
    {
        lines.push(frames_note(frames));
    }
    lines.join("\n")
}

/// Relay mode: Chrome on stdio, the MCP server on the local socket.
///
/// Chrome frames each message with a 4-byte native-endian length; the socket
/// side is newline-delimited JSON, which keeps the server's reader trivial.
pub fn run_native_host() -> std::io::Result<()> {
    #[cfg(unix)]
    let path = bridge_socket_path().ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "no safe bridge socket path (HOME/XDG_RUNTIME_DIR unset or chmod failed)",
        )
    })?;
    #[cfg(unix)]
    let name = path.as_os_str().to_fs_name::<GenericFilePath>()?;
    #[cfg(windows)]
    let pipe = bridge_pipe_name();
    #[cfg(windows)]
    let name = pipe.to_ns_name::<GenericNamespaced>()?;
    let stream = Stream::connect(name)?;
    let (recv, mut writer) = stream.split();

    // Server → Chrome.
    std::thread::spawn(move || {
        let reader = BufReader::new(recv);
        let mut stdout = std::io::stdout();
        for line in reader.lines() {
            let Ok(line) = line else { break };
            let bytes = line.as_bytes();
            if stdout
                .write_all(&(bytes.len() as u32).to_ne_bytes())
                .and_then(|()| stdout.write_all(bytes))
                .and_then(|()| stdout.flush())
                .is_err()
            {
                break;
            }
        }
        // Chrome keeps stdin open for the native port, so backend EOF must end
        // this relay process too, or Chrome never observes disconnect and the
        // extension retains a dead port instead of reconnecting. Linux relays
        // block on stdin the same way Windows ones do.
        std::process::exit(0);
    });

    // Chrome → server.
    let mut stdin = std::io::stdin().lock();
    loop {
        let mut header = [0u8; 4];
        if std::io::Read::read_exact(&mut stdin, &mut header).is_err() {
            return Ok(());
        }
        let length = u32::from_ne_bytes(header) as usize;
        // Chrome caps messages well below this; a wild length means a desync.
        if length == 0 || length > 64 * 1024 * 1024 {
            return Ok(());
        }
        let mut body = vec![0u8; length];
        if std::io::Read::read_exact(&mut stdin, &mut body).is_err() {
            return Ok(());
        }
        writer.write_all(&body)?;
        writer.write_all(b"\n")?;
        writer.flush()?;
    }
}

#[cfg(test)]
mod tests {
    use super::{
        BrowserBridge, CallError, Hub, Link, VERSION, call_timeout, describe, describe_snapshot,
        describe_tabs, drop_connection, normalise, route, validated_fill,
    };
    use crate::bridge_diag::{self, OwnerRecord};
    use serde_json::json;
    use std::time::Duration;
    use std::time::Instant;

    #[test]
    fn read_shows_the_text_and_where_to_continue() {
        let text = describe(
            "read",
            &json!({ "title": "Docs", "url": "https://d.example/", "text": "# Intro\nHello", "offset": 0, "end": 13, "total": 40 }),
            &json!({ "tab_id": 3 }),
        );
        assert!(text.starts_with("Docs  [https://d.example/]"), "{text}");
        assert!(text.contains("# Intro\nHello"), "{text}");
        assert!(text.contains("offset=13"), "{text}");
    }

    #[test]
    fn a_complete_read_does_not_offer_more() {
        let text = describe(
            "read",
            &json!({ "title": "T", "url": "u", "text": "all", "offset": 0, "end": 3, "total": 3, "matches": 1, "links": [{ "text": "Home", "href": "https://h.example/" }] }),
            &json!({}),
        );
        assert!(!text.contains("offset="), "{text}");
        assert!(text.contains("1 matching line\n"), "{text}");
        assert!(text.contains("Home  [https://h.example/]"), "{text}");
    }

    #[test]
    fn credentials_report_what_happened_but_never_values() {
        let args = json!({ "tab_id": 7, "fields": [{ "index": 2 }, { "index": 4 }] });
        let filled = describe(
            "request_credentials",
            &json!({ "origin": "https://a.example", "filled": [2, 4], "missing": [] }),
            &args,
        );
        assert!(
            filled.contains("filled 2 fields on https://a.example in tab 7"),
            "{filled}"
        );
        assert!(filled.contains("not shown to you"), "{filled}");
        let cancelled = describe(
            "request_credentials",
            &json!({ "origin": "https://a.example", "cancelled": true }),
            &args,
        );
        assert!(cancelled.contains("cancelled"), "{cancelled}");
        let timed_out = describe(
            "request_credentials",
            &json!({ "origin": "https://a.example", "timedOut": true }),
            &args,
        );
        assert!(timed_out.contains("did not answer"), "{timed_out}");
    }

    #[test]
    fn an_action_with_return_state_carries_the_new_page() {
        let text = describe(
            "click",
            &json!({ "snapshot": { "title": "Next", "url": "https://n.example/", "elements": [{ "i": 0, "tag": "button", "label": "Go", "inView": true }] } }),
            &json!({ "tab_id": 5 }),
        );
        assert!(text.starts_with("clicked in tab 5"), "{text}");
        assert!(text.contains("page after the action"), "{text}");
        assert!(text.contains("[0] button \"Go\""), "{text}");
    }

    #[test]
    fn upload_results_distinguish_selection_from_site_upload() {
        let text = describe(
            "upload_file",
            &json!({
                "status": "selected",
                "selectedCount": 1,
                "target": "[3] input[file] \"Resume\"",
                "files": [{ "name": "resume.pdf", "size": 1200 }]
            }),
            &json!({ "tab_id": 8, "index": 3 }),
        );
        assert!(text.contains("selected 1 file"), "{text}");
        assert!(text.contains("resume.pdf"), "{text}");
        assert!(
            text.contains("website upload completion is not verified"),
            "{text}"
        );
        let taken = describe(
            "upload_file",
            &json!({
                "status": "selected",
                "selectedCount": 1,
                "files": [{ "name": "resume.pdf", "size": 1200 }],
                "inputCleared": true
            }),
            &json!({ "tab_id": 8, "index": 3 }),
        );
        assert!(taken.contains("resume.pdf"), "{taken}");
        assert!(taken.contains("emptied the input"), "{taken}");
        assert!(taken.contains("upload has most likely started"), "{taken}");
        assert!(!taken.contains("received nothing"), "{taken}");
        let replaced = describe(
            "upload_file",
            &json!({
                "status": "selected",
                "selectedCount": 1,
                "files": [{ "name": "resume.pdf", "size": 1200 }],
                "inputCleared": true,
                "inputReplaced": true
            }),
            &json!({ "tab_id": 8, "index": 3 }),
        );
        assert!(replaced.contains("replaced the input"), "{replaced}");
    }

    #[test]
    fn cleanup_text_retains_warnings() {
        let text = describe(
            "close_all_tabs",
            &json!({"closed":0,"released":1,"warnings":["storage unavailable; retained tab"]}),
            &json!({}),
        );
        assert!(
            text.contains("retained") && text.contains("storage unavailable"),
            "{text}"
        );
    }

    #[test]
    fn form_snapshot_text_shows_the_format_a_date_field_takes() {
        let text = describe(
            "form_snapshot",
            &json!({
                "title": "Apply",
                "url": "https://jobs.example/form",
                "snapshotId": "snap-1",
                "fields": [
                    {"index": 4, "name": "Start date", "type": "date", "value": "", "format": "YYYY-MM-DD"}
                ]
            }),
            &json!({ "tab_id": 3 }),
        );
        assert!(text.contains("format=YYYY-MM-DD"), "{text}");
    }

    #[test]
    fn form_snapshot_text_notes_whether_a_combobox_is_editable() {
        let select_only = describe(
            "form_snapshot",
            &json!({
                "title": "Apply",
                "url": "https://jobs.example/form",
                "snapshotId": "snap-1",
                "fields": [
                    {"index": 2, "name": "School", "type": "combobox", "value": "State", "editable": false}
                ]
            }),
            &json!({ "tab_id": 3 }),
        );
        assert!(select_only.contains("not editable"), "{select_only}");
        let editable = describe(
            "form_snapshot",
            &json!({
                "title": "Apply",
                "url": "https://jobs.example/form",
                "snapshotId": "snap-1",
                "fields": [
                    {"index": 3, "name": "Country", "type": "combobox", "value": "", "editable": true}
                ]
            }),
            &json!({ "tab_id": 3 }),
        );
        assert!(
            editable.contains(" editable") && !editable.contains("not editable"),
            "{editable}"
        );
    }

    #[test]
    fn form_snapshot_text_omits_secrets_coordinates_and_reports_frames() {
        let text = describe(
            "form_snapshot",
            &json!({
                "title": "Apply",
                "url": "https://jobs.example/form",
                "snapshotId": "snap-1",
                "frames": 1,
                "framesNotInspected": true,
                "fields": [
                    {"index": 0, "name": "Full name", "type": "text", "value": "Wrong Person", "required": true, "invalid": true, "validation": "Enter a valid email address"},
                    {"index": 1, "name": "Password", "type": "password", "secret": true, "value": "s3cret-value", "unsupported": "secure field"}
                ]
            }),
            &json!({ "tab_id": 3 }),
        );
        assert!(text.contains("snapshot_id: snap-1"), "{text}");
        assert!(
            text.contains("1 embedded frame not inspected; use browser_frames"),
            "{text}"
        );
        assert!(text.contains("value=\"Wrong Person\""), "{text}");
        assert!(text.contains("required"), "{text}");
        assert!(text.contains("invalid"), "{text}");
        assert!(text.contains("secret (value omitted)"), "{text}");
        assert!(!text.contains("s3cret-value"), "{text}");
        assert!(!text.contains("\"x\""), "{text}");
        assert!(
            text.contains("indices belong to this form snapshot only"),
            "{text}"
        );
        let framed = describe(
            "form_snapshot",
            &json!({
                "title": "Sibling A",
                "url": "https://jobs.example/frame-a?token=secret#resume",
                "snapshotId": "frame-snap",
                "frameId": "fabc",
                "fields": [{"index": 0, "name": "Full name", "type": "text", "value": "Child A"}]
            }),
            &json!({ "tab_id": 3, "frame_id": "fabc" }),
        );
        assert!(framed.contains("frame_id: fabc"), "{framed}");
        assert!(
            framed.contains("[https://jobs.example/frame-a]"),
            "{framed}"
        );
        assert!(!framed.contains("token"), "{framed}");
        assert!(!framed.contains("secret"), "{framed}");
        let listed = describe(
            "frames",
            &json!({
                "parentOrigin": "https://jobs.example",
                "parentPath": "/apply",
                "frames": [
                    {"frameId": "fa", "title": "Sibling A", "origin": "https://jobs.example", "path": "/frame-a", "supported": true, "url": "https://jobs.example/frame-a?token=secret"},
                    {"frameId": "fx", "title": "Other", "origin": "https://other.example", "path": "/embed", "supported": false, "reason": "cross-origin frame", "query": "token=secret"}
                ]
            }),
            &json!({ "tab_id": 3 }),
        );
        assert!(
            listed.contains("frames: 2 in https://jobs.example/apply"),
            "{listed}"
        );
        assert!(
            listed.contains("fa https://jobs.example/frame-a \"Sibling A\" supported"),
            "{listed}"
        );
        assert!(
            listed.contains(
                "fx https://other.example/embed \"Other\" unsupported: cross-origin frame"
            ),
            "{listed}"
        );
        assert!(
            listed.contains("file upload in frames is unsupported"),
            "{listed}"
        );
        assert!(!listed.contains("token"), "{listed}");
        assert!(!listed.contains("secret"), "{listed}");
        assert!(!listed.contains("coordinate"), "{listed}");
    }

    #[test]
    fn fill_partial_status_is_kept_in_the_tool_text() {
        let stopped = describe(
            "fill",
            &json!({
                "status": "stopped",
                "applied": [0, 1],
                "remaining": [4],
                "reason": "structure changed",
                "rollback": false,
                "newFields": [{"name": "Visa country", "type": "text", "required": true}],
                "mismatch": {"index": 9, "observed": "LEAKED"}
            }),
            &json!({ "tab_id": 3 }),
        );
        assert!(stopped.starts_with("stopped in tab 3"), "{stopped}");
        assert!(
            stopped.contains("applied index 0, 1 kept (not rolled back)"),
            "{stopped}"
        );
        assert!(
            stopped.contains("remaining index 4 not applied"),
            "{stopped}"
        );
        assert!(
            stopped.contains("new field \"Visa country\" (text, required)"),
            "{stopped}"
        );
        assert!(
            stopped.contains("take a new browser_form_snapshot"),
            "{stopped}"
        );
        assert!(!stopped.contains("LEAKED"), "{stopped}");
        assert!(!stopped.contains("replay"), "{stopped}");
        let unknown = describe(
            "fill",
            &json!({"status": "unknown", "applied": [0], "remaining": [1], "message": "context destroyed"}),
            &json!({ "tab_id": 3 }),
        );
        assert!(unknown.contains("fill outcome unknown"), "{unknown}");
        assert!(unknown.contains("not rolled back"), "{unknown}");
        assert!(
            unknown.contains("inspect the page before any further fill"),
            "{unknown}"
        );
        let filled = describe(
            "fill",
            &json!({"status": "filled", "applied": [0, 1], "count": 2}),
            &json!({"tab_id": 3}),
        );
        assert_eq!(
            filled,
            "filled 2 field(s) in tab 3; values retained; no validation errors; form was not submitted"
        );
        let replaced = describe(
            "fill",
            &json!({
                "status": "filled",
                "applied": [2],
                "count": 1,
                "note": "the text reached the field, then the page replaced the element, so its value could not be read back — call browser_form_snapshot before filling again"
            }),
            &json!({"tab_id": 3}),
        );
        assert!(
            replaced.contains("call browser_form_snapshot before filling again"),
            "{replaced}"
        );
    }

    #[test]
    fn fill_shape_is_rejected_before_a_browser_call() {
        let mut bridge = BrowserBridge::inert();
        let error = bridge.call("fill", &json!({"tab_id": 1, "snapshot_id": "snap", "entries": [{"index": 1, "value": "A"}, {"index": 1, "value": "B"}]})).unwrap_err();
        assert!(error.contains("duplicate index 1"), "{error}");
        assert!(
            validated_fill(
                &json!({"snapshot_id": "snap", "entries": [{"index": 0, "value": true}]})
            )
            .is_ok()
        );
        assert!(
            validated_fill(&json!({"snapshot_id": "", "entries": [{"index": 0, "value": "A"}]}))
                .is_err()
        );
        let frame_error = bridge
            .call("form_snapshot", &json!({"tab_id": 1, "frame_id": "  "}))
            .unwrap_err();
        assert!(
            frame_error.contains("frame_id must be the id from browser_frames"),
            "{frame_error}"
        );
        assert_eq!(
            normalise(
                "fill",
                &json!({"tab_id": 4, "snapshot_id": "snap", "frame_id": "fabc"})
            )["frameId"],
            json!("fabc")
        );
    }

    #[test]
    fn an_indexed_click_says_what_it_pressed_and_how() {
        let args = json!({ "tab_id": 5, "index": 12 });
        let real = describe(
            "click",
            &json!({ "route": "input", "target": "[12] div \"More\"" }),
            &args,
        );
        assert_eq!(
            real,
            "clicked in tab 5 — [12] div \"More\", with real mouse input"
        );
        let events = describe(
            "click",
            &json!({ "route": "page-events", "why": "the tab is in the background", "target": "[12] div \"More\"" }),
            &args,
        );
        assert_eq!(
            events,
            "clicked in tab 5 — [12] div \"More\", as page events (the tab is in the background)"
        );
        // An older extension sends neither.
        assert_eq!(describe("click", &json!({}), &args), "clicked in tab 5");
    }

    #[test]
    fn new_arguments_reach_the_extension_under_its_names() {
        let params = normalise(
            "read",
            &json!({ "tab_id": 1, "query": "price", "max_chars": 500, "offset": 20, "include_links": true, "return_state": true, "timeout_seconds": 99999 }),
        );
        assert_eq!(params["maxChars"], json!(500));
        assert_eq!(params["includeLinks"], json!(true));
        assert_eq!(params["returnState"], json!(true));
        assert_eq!(params["query"], json!("price"));
        assert_eq!(params["timeoutMs"], json!(600_000), "the wait is capped");
    }

    #[test]
    fn readiness_arguments_and_headroom_reach_every_stateful_browser_command() {
        let args = json!({ "tab_id": 1, "return_state": true, "wait_for_selector": "[role=dialog] button", "wait_timeout_ms": 10000 });
        for command in [
            "click",
            "type",
            "press",
            "navigate",
            "snapshot",
            "upload_file",
            "fill",
            "form_snapshot",
        ] {
            let params = normalise(command, &args);
            assert_eq!(params["waitForSelector"], args["wait_for_selector"]);
            assert_eq!(params["waitTimeoutMs"], json!(10000));
            assert_eq!(call_timeout(command, &args, false), Duration::from_secs(35));
        }
        assert_eq!(
            call_timeout("snapshot", &json!({ "wait_for_selector": "#ready" }), false),
            Duration::from_secs(35)
        );
        // Invalid values are preserved for extension validation before acting.
        assert_eq!(
            normalise("click", &json!({ "wait_timeout_ms": -1 }))["waitTimeoutMs"],
            json!(-1)
        );
    }

    #[test]
    fn readiness_status_survives_action_and_snapshot_text_rendering() {
        for status in ["met", "timeout", "error", "not_requested"] {
            let readiness = json!({ "status": status, "condition": "visible_selector", "selector": "#ready", "elapsedMs": 100, "error": "invalid CSS selector" });
            let snapshot =
                json!({ "title": "Current", "url": "https://s.example", "elements": [] });
            let action = describe(
                "click",
                &json!({ "ok": true, "snapshot": snapshot, "readiness": readiness }),
                &json!({ "tab_id": 1 }),
            );
            assert!(action.starts_with("clicked in tab 1"), "{action}");
            let observation = describe(
                "snapshot",
                &json!({ "title": "Current", "elements": [], "readiness": readiness }),
                &json!({}),
            );
            for text in [action, observation] {
                assert!(
                    text.contains(&format!("readiness: {status} (visible_selector, 100 ms)")),
                    "{text}"
                );
                assert!(text.contains("selector=#ready"), "{text}");
                assert!(text.contains("invalid CSS selector"), "{text}");
                assert!(text.contains("Re-observe with browser_snapshot"), "{text}");
            }
        }
    }

    #[test]
    fn prompts_get_more_time_than_plain_commands() {
        assert_eq!(
            call_timeout("click", &json!({}), false),
            Duration::from_secs(20)
        );
        assert!(
            call_timeout(
                "request_credentials",
                &json!({ "timeout_seconds": 300 }),
                false
            ) > Duration::from_secs(300)
        );
        assert!(call_timeout("click", &json!({}), true) > Duration::from_secs(120));
        assert!(
            call_timeout("navigate", &json!({ "return_state": true }), false)
                > Duration::from_secs(20)
        );
    }

    #[test]
    fn an_unconnected_bridge_points_at_the_working_alternative() {
        let mut bridge = BrowserBridge::inert();
        let error = bridge.call("open_tab", &json!({})).unwrap_err();

        assert!(
            error.contains("browser_open_tab"),
            "names the tool: {error}"
        );
        assert!(error.contains("get_app_state"), "offers a path: {error}");
    }

    // #91: just after taking the bridge, a missing extension is expected.
    #[test]
    fn a_fresh_owner_without_a_native_host_says_to_wait_not_to_end_anything() {
        let hub = Hub::new();
        *super::lock(&hub.owned_since) = Some(Instant::now() - Duration::from_secs(14));
        let error = hub.explain("snapshot", &json!({}), CallError::Link(Link::NoHost));
        assert!(
            error.contains(
                "took the browser bridge 14s ago, and Chrome's extension has not connected"
            ),
            "{error}"
        );
        assert!(error.contains("Wait 30 seconds and retry"), "{error}");
        assert!(
            error.contains("Do not end processes or reload the extension"),
            "{error}"
        );
        assert!(
            error.contains("browser_list_tabs with all=true") && error.contains("browser_use_tab"),
            "{error}"
        );
        super::lock(&hub.host).connections = 1;
        assert!(hub.starting_up().is_none());
        super::lock(&hub.host).connections = 0;
        *super::lock(&hub.owned_since) = Some(Instant::now() - Duration::from_secs(300));
        assert!(hub.starting_up().is_none());
    }

    #[test]
    fn a_peer_call_to_a_fresh_owner_waits_for_chrome_within_its_own_time() {
        let hub = Hub::new();
        *super::lock(&hub.owned_since) = Some(Instant::now());
        let started = Instant::now();
        let error = hub
            .direct_call("snapshot", json!({}), Duration::from_secs(2))
            .unwrap_err();
        let waited = started.elapsed();
        assert!(matches!(error, CallError::Link(Link::NoHost)));
        assert!(
            waited >= Duration::from_millis(900) && waited < Duration::from_secs(3),
            "{waited:?}"
        );
        *super::lock(&hub.owned_since) = Some(Instant::now() - Duration::from_secs(300));
        let started = Instant::now();
        let _ = hub.direct_call("snapshot", json!({}), Duration::from_secs(2));
        assert!(started.elapsed() < Duration::from_millis(500));
    }

    #[test]
    fn an_owner_record_is_starting_up_only_while_fresh_and_unconnected() {
        let record = |age: u64, connected: bool, connections: u32| OwnerRecord {
            pid: 1,
            version: VERSION.into(),
            exe: String::new(),
            started_unix: bridge_diag::unix_now().saturating_sub(age),
            extension_connected: connected,
            host_connections: connections,
            peer_endpoint: true,
        };
        assert_eq!(record(14, false, 0).starting_up(), Some(14));
        assert_eq!(record(300, false, 0).starting_up(), None);
        assert_eq!(record(14, true, 1).starting_up(), None);
        assert_eq!(record(14, false, 2).starting_up(), None);
    }

    // #28: the owner of the bridge says so, and how long Chrome has been away.
    #[test]
    fn an_owner_without_a_native_host_says_which_link_is_missing() {
        let hub = Hub::new();
        *super::lock(&hub.owned_since) = Some(Instant::now() - Duration::from_secs(300));
        let error = hub.explain(
            "open_tab",
            &json!({ "session_id": "acceptance" }),
            CallError::Link(Link::NoHost),
        );
        assert!(
            error.contains(&format!(
                "(pid {}) owns the browser bridge",
                std::process::id()
            )),
            "{error}"
        );
        assert!(
            error.contains("none has connected since it took the bridge 5m ago"),
            "{error}"
        );
        assert!(
            error.contains("session_id \"acceptance\" is not the cause"),
            "{error}"
        );
        assert!(
            error.contains("check-native-host") && error.contains("chrome://extensions"),
            "{error}"
        );

        {
            let mut host = super::lock(&hub.host);
            host.connections = 2;
            host.changed_at = Some(Instant::now() - Duration::from_secs(12));
        }
        let error = hub.explain("open_tab", &json!({}), CallError::Link(Link::NoHost));
        assert!(
            error.contains("the last one disconnected 12s ago, after 2 connections"),
            "{error}"
        );
        assert!(
            !error.contains("session_id"),
            "no session, no session note: {error}"
        );
    }

    // #28: the reported case — a peer whose owner has no extension connection.
    #[test]
    fn a_peer_names_the_bridge_owner_that_cannot_reach_chrome() {
        let hub = Hub::new();
        let (waiter, reply) = std::sync::mpsc::sync_channel(1);
        super::lock(&hub.rpc_pending).insert(9, waiter);
        let line = json!({
            "id": 9,
            "ok": false,
            "error": "Chrome's native host is not connected to it — none has connected since it took the bridge 2h ago",
            "link": { "kind": "no_host", "pid": 4242, "version": "0.6.1" },
        });
        route(&hub.rpc_pending, &line.to_string(), true);
        let error = hub.explain(
            "open_tab",
            &json!({ "session_id": "s1" }),
            reply.recv().unwrap().unwrap_err(),
        );
        assert!(
            error.contains("through the browser bridge owner (pid 4242, deskhand 0.6.1"),
            "{error}"
        );
        assert!(
            error.contains("none has connected since it took the bridge 2h ago"),
            "{error}"
        );
        assert!(
            error.contains("If pid 4242 is a stale MCP server"),
            "{error}"
        );
        assert!(
            error.contains("session_id \"s1\" is not the cause"),
            "{error}"
        );
    }

    #[test]
    fn an_old_owners_bare_disconnect_is_still_read_as_a_link_error() {
        let hub = Hub::new();
        let (waiter, reply) = std::sync::mpsc::sync_channel(1);
        super::lock(&hub.rpc_pending).insert(3, waiter);
        route(
            &hub.rpc_pending,
            r#"{"id":3,"ok":false,"error":"the extension disconnected"}"#,
            true,
        );
        let error = hub.explain("open_tab", &json!({}), reply.recv().unwrap().unwrap_err());
        assert!(
            error.contains("through the browser bridge owner (another MCP server)"),
            "{error}"
        );
        assert!(
            error.contains("next: retry once. If it fails the same way"),
            "{error}"
        );
    }

    #[test]
    fn extension_errors_pass_through_unchanged() {
        let hub = Hub::new();
        let (waiter, reply) = std::sync::mpsc::sync_channel(1);
        super::lock(&hub.pending).insert(1, waiter);
        // A link-shaped field from the extension itself is not an owner's report.
        route(
            &hub.pending,
            r#"{"id":1,"ok":false,"error":"no agent tab 5","link":{"kind":"no_host"}}"#,
            false,
        );
        let error = hub.explain("close_tab", &json!({}), reply.recv().unwrap().unwrap_err());
        assert_eq!(error, "no agent tab 5");
    }

    #[test]
    fn a_host_lost_mid_call_wakes_the_call_and_says_to_retry_once() {
        let hub = Hub::new();
        *super::lock(&hub.owned_since) = Some(Instant::now());
        let (waiter, reply) = std::sync::mpsc::sync_channel(1);
        super::lock(&hub.pending).insert(1, waiter);
        drop_connection(&hub.extension, &hub.pending, &Link::HostDropped);
        let error = hub.explain("click", &json!({}), reply.recv().unwrap().unwrap_err());
        assert!(
            error.contains("disconnected from this MCP server"),
            "{error}"
        );
        assert!(
            error.contains("retry once") && error.contains("browser_snapshot"),
            "{error}"
        );
    }

    #[test]
    fn ages_read_at_a_glance() {
        assert_eq!(super::ago(Duration::from_secs(12)), "12s");
        assert_eq!(super::ago(Duration::from_secs(300)), "5m");
        assert_eq!(super::ago(Duration::from_secs(7200)), "2h");
    }

    #[test]
    fn tool_arguments_are_renamed_for_the_extension() {
        // The tools speak snake_case; the extension speaks camelCase.
        let params = normalise("snapshot", &json!({ "tab_id": 7, "text": "hi" }));
        assert_eq!(params["tabId"], json!(7));
        assert_eq!(params["text"], json!("hi"));
        assert!(params.get("tab_id").is_none());
    }

    #[test]
    fn tab_commands_keep_index_in_normalise_for_bridge_resolution() {
        // `normalise` leaves index alone; `params_for` resolves it to tabId via list_tabs.
        let params = normalise("select_tab", &json!({ "index": 2 }));
        assert_eq!(params.get("index"), Some(&json!(2)));
        assert!(params.get("tabId").is_none());
        let params = normalise("close_tab", &json!({ "index": 1 }));
        assert!(params.get("tabId").is_none());
    }

    #[test]
    fn an_empty_tab_list_tells_the_model_what_to_do_next() {
        assert!(describe_tabs(&json!({ "tabs": [] })).contains("browser_open_tab"));
    }

    #[test]
    fn tab_lists_mark_the_active_tab() {
        let rendered = describe_tabs(&json!({
            "tabs": [
                { "tabId": 1, "title": "One", "url": "https://one", "active": false },
                { "tabId": 2, "title": "Two", "url": "https://two", "active": true }
            ]
        }));
        assert!(rendered.contains("  tab_id=1"), "{rendered}");
        assert!(rendered.contains("* tab_id=2"), "{rendered}");
    }

    #[test]
    fn the_whole_browser_view_says_which_tabs_can_be_taken_over() {
        let rendered = describe_tabs(&json!({
            "scope": "all",
            "tabs": [
                { "tabId": 1, "title": "Inbox", "url": "https://mail", "owned": false,
                  "adopted": false, "otherAgent": false, "attachable": true },
                { "tabId": 2, "title": "Docs", "url": "https://docs", "owned": true,
                  "adopted": false, "otherAgent": false, "attachable": true },
                { "tabId": 3, "title": "Checkout", "url": "https://shop", "owned": true,
                  "adopted": true, "otherAgent": false, "attachable": true },
                { "tabId": 4, "title": "Settings", "url": "chrome://settings", "owned": false,
                  "adopted": false, "otherAgent": false, "attachable": false }
            ]
        }));
        assert!(rendered.contains("every Chrome tab (4 tabs)"), "{rendered}");
        assert!(
            rendered.contains("browser_use_tab to drive it"),
            "{rendered}"
        );
        assert!(rendered.contains("(agent's own tab)"), "{rendered}");
        assert!(rendered.contains("agent is driving this"), "{rendered}");
        assert!(rendered.contains("cannot be automated"), "{rendered}");
    }

    #[test]
    fn the_agent_only_view_stays_free_of_ownership_tags() {
        let rendered = describe_tabs(&json!({
            "scope": "agent",
            "tabs": [{ "tabId": 1, "title": "One", "url": "https://one", "owned": true, "adopted": false }]
        }));
        assert!(rendered.starts_with("agent tab group"), "{rendered}");
        assert!(!rendered.contains("browser_use_tab"), "{rendered}");
    }

    #[test]
    fn list_all_is_forwarded_to_the_extension() {
        let params = normalise("list_tabs", &json!({ "all": true }));
        assert_eq!(params["all"], json!(true));
    }

    #[test]
    fn taking_over_a_tab_warns_against_closing_it() {
        let rendered = describe(
            "use_tab",
            &json!({ "tabId": 9, "title": "Checkout", "url": "https://shop", "adopted": true }),
            &json!({ "tab_id": 9 }),
        );
        assert!(
            rendered.contains("now driving the user's tab 9"),
            "{rendered}"
        );
        assert!(rendered.contains("browser_release_tab"), "{rendered}");
        assert!(rendered.contains("never browser_close_tab"), "{rendered}");
    }

    #[test]
    fn re_taking_an_agent_tab_is_reported_as_a_no_op() {
        let rendered = describe(
            "use_tab",
            &json!({ "tabId": 9, "adopted": false }),
            &json!({ "tab_id": 9 }),
        );
        assert!(rendered.contains("already the agent's"), "{rendered}");
    }

    #[test]
    fn closing_a_taken_over_tab_reports_the_release_instead() {
        let rendered = describe(
            "close_tab",
            &json!({ "released": 4 }),
            &json!({ "tab_id": 4 }),
        );
        assert!(
            rendered.contains("released it instead of closing"),
            "{rendered}"
        );
        // An agent-created tab still reads as a close.
        let rendered = describe(
            "close_tab",
            &json!({ "closed": 4 }),
            &json!({ "tab_id": 4 }),
        );
        assert_eq!(rendered, "closed tab 4");
    }

    #[test]
    fn cleanup_separates_closed_agent_tabs_from_returned_user_tabs() {
        let rendered = describe(
            "close_all_tabs",
            &json!({ "closed": 2, "released": 1 }),
            &json!({}),
        );
        assert!(rendered.contains("closed 2 agent tabs"), "{rendered}");
        assert!(
            rendered.contains("released or retained 1 tab without closing"),
            "{rendered}"
        );
        // Releasing only must not claim a group was removed.
        let rendered = describe(
            "close_all_tabs",
            &json!({ "closed": 0, "released": 1 }),
            &json!({}),
        );
        assert!(!rendered.contains("removed the tab group"), "{rendered}");
    }

    #[test]
    fn frames_the_extension_could_not_search_are_named() {
        let snapshot = describe(
            "snapshot",
            &json!({ "title": "Profile", "elements": [], "total": 0, "frames": 2, "readiness": {
            "status": "timeout", "condition": "visible_selector", "selector": "[role=dialog]", "elapsedMs": 3000, "frames": 1 } }),
            &json!({}),
        );
        assert!(
            snapshot.contains("note: 2 embedded frames on the page were not searched"),
            "{snapshot}"
        );
        assert!(
            snapshot.contains("selector=[role=dialog] — not searched: 1 embedded frame;"),
            "{snapshot}"
        );
        let plain = describe(
            "snapshot",
            &json!({ "title": "Profile", "elements": [], "total": 0, "frames": 0 }),
            &json!({}),
        );
        assert!(!plain.contains("embedded frame"), "{plain}");
    }

    #[test]
    fn snapshot_pagination_is_forwarded_and_described() {
        let params = normalise(
            "snapshot",
            &json!({"tab_id": 7, "offset": 250, "limit": 20}),
        );
        assert_eq!(params["offset"], 250);
        assert_eq!(params["limit"], 20);
        let result = json!({
            "title": "Many controls", "url": "https://example.com/", "scope": "modal",
            "offset": 250, "limit": 20, "total": 300, "truncated": true, "nextOffset": 270,
            "elements": [{"i": 250, "tag": "button", "label": "Next", "inView": true}]
        });
        let text = describe_snapshot(&result);
        assert!(text.contains("scope: modal; offset=250, limit=20, total=300"));
        assert!(text.contains("truncated — continue with browser_snapshot offset=270, limit=20"));
        assert!(text.contains("[250] button \"Next\""));
        let last = describe_snapshot(&json!({"total": 300, "offset": 300, "truncated": false}));
        // An extension older than the server answers without readiness/total.
        assert!(
            super::describe_readiness(&json!({ "elements": [] }))
                .contains("older than this server")
        );
        assert!(
            super::describe_readiness(&json!({ "snapshot": {} }))
                .contains("older than this server")
        );
        assert_eq!(
            super::describe_readiness(&json!({ "elements": [], "total": 0 })),
            ""
        );
        assert!(!last.contains("continue with"));
    }

    fn change_payload(
        removed: Vec<i64>,
        added: Option<serde_json::Value>,
        changed: Option<serde_json::Value>,
        unlisted: u64,
    ) -> serde_json::Value {
        json!({
            "title": "Apply", "url": "https://x.test/a", "scope": "page", "mode": "changes",
            "added": added.unwrap_or_else(|| json!([
                {"i": 50, "tag": "button", "label": "Next", "inView": true},
                {"i": 12, "tag": "input[file]", "label": "Resume", "inView": false, "back": true,
                 "fileInput": true, "multiple": true},
            ])),
            "changed": changed.unwrap_or_else(|| json!([
                {"i": 7, "tag": "input[text]", "label": "Ada", "inView": true},
            ])),
            "removed": removed, "unchanged": 90, "unlisted": unlisted, "total": 95, "frames": 0,
        })
    }

    #[test]
    fn change_payload_renders_header_rows_back_and_gone_lines() {
        let text = describe_snapshot(&change_payload(vec![31, 32, 40], None, None, 0));
        let expected = [
            "Apply  [https://x.test/a]",
            "changes since your last snapshot of this page (scope: page; 2 added, 1 changed, 3 removed, 90 unchanged)",
            "  + [50] button \"Next\"",
            "  + [12] input[file] \"Resume\" (multiple)  (scrolled out of view) (back)",
            "  ~ [7] input[text] \"Ada\"",
            "  − gone: [31], [32], [40]",
        ]
        .join("\n");
        assert_eq!(text, expected);
    }

    #[test]
    fn many_removed_numbers_are_capped_at_forty() {
        let text = describe_snapshot(&change_payload(
            (1..=45).collect(),
            Some(json!([])),
            Some(json!([])),
            0,
        ));
        let list = (1..=40)
            .map(|n| format!("[{n}]"))
            .collect::<Vec<_>>()
            .join(", ");
        assert!(
            text.contains(&format!("  − gone: {list}, and 5 more")),
            "{text}"
        );
        assert!(!text.contains("[41]"), "{text}");
    }

    #[test]
    fn empty_change_list_says_nothing_changed() {
        let text = describe_snapshot(&change_payload(vec![], Some(json!([])), Some(json!([])), 0));
        assert!(
            text.ends_with("no changes since your last snapshot of this page (95 elements)"),
            "{text}"
        );
        assert!(
            !text.contains("changes since your last snapshot of this page (scope"),
            "{text}"
        );
    }

    #[test]
    fn unlisted_elements_get_a_paging_line() {
        let text = describe_snapshot(&change_payload(vec![31, 32, 40], None, None, 12));
        assert!(
            text.ends_with("  12 more elements you have not listed yet — page through them with browser_snapshot offset and limit"),
            "{text}"
        );
    }

    #[test]
    fn full_snapshot_with_reason_shows_full_snapshot_line() {
        let text = describe_snapshot(&json!({
            "title": "T", "url": "u", "scope": "page", "total": 1, "offset": 0, "limit": 250,
            "elements": [{"i": 1, "tag": "a", "label": "Home", "inView": true}],
            "fullReason": "most of the page changed",
        }));
        let lines: Vec<&str> = text.split('\n').collect();
        assert_eq!(lines[0], "T  [u]");
        assert_eq!(lines[1], "full snapshot: most of the page changed");
        assert!(lines.contains(&"  [1] a \"Home\""), "{text}");
    }

    #[test]
    fn changes_only_and_expect_label_are_forwarded() {
        let params = normalise(
            "click",
            &json!({"tab_id": 1, "return_state": true, "changes_only": true, "expect_label": "Next"}),
        );
        assert_eq!(params["changesOnly"], true);
        assert_eq!(params["expectLabel"], "Next");
        let plain = normalise("click", &json!({"tab_id": 1}));
        assert!(plain.get("changesOnly").is_none());
        assert!(plain.get("expectLabel").is_none());
    }

    #[test]
    fn snapshots_flag_offscreen_elements() {
        let rendered = describe_snapshot(&json!({
            "title": "Page",
            "url": "https://example",
            "elements": [
                { "i": 0, "tag": "button", "label": "Go", "inView": true },
                { "i": 1, "tag": "a", "label": "Hidden", "inView": false }
            ]
        }));
        assert!(rendered.contains("[0] button \"Go\""), "{rendered}");
        assert!(rendered.contains("(scrolled out of view)"), "{rendered}");
    }

    #[test]
    fn closing_nothing_is_reported_as_nothing() {
        let no_args = json!({});
        assert!(
            describe("close_all_tabs", &json!({ "closed": 0 }), &no_args)
                .contains("nothing to clean up")
        );
        assert!(
            describe("close_all_tabs", &json!({ "closed": 1 }), &no_args)
                .contains("closed 1 agent tab ")
        );
        assert!(
            describe("close_all_tabs", &json!({ "closed": 3 }), &no_args)
                .contains("closed 3 agent tabs")
        );
    }

    #[test]
    fn a_freshly_opened_tab_echoes_the_requested_url() {
        // Chrome answers before the tab loads, so title and url come back empty;
        // rendering that verbatim reads like the open failed.
        let rendered = describe(
            "open_tab",
            &json!({ "tabId": 42 }),
            &json!({ "url": "https://example.com" }),
        );
        assert!(rendered.contains("https://example.com"), "{rendered}");
        assert!(rendered.contains("tab_id=42"), "{rendered}");
        assert!(
            !rendered.contains("[]"),
            "empty url pair leaked: {rendered}"
        );
    }

    #[test]
    fn action_confirmations_name_the_tab_they_acted_on() {
        // "click ok" tells a model nothing; these mirror the macOS wording.
        let tab = json!({ "tab_id": 9 });
        assert_eq!(describe("click", &json!({}), &tab), "clicked in tab 9");
        assert!(
            describe("select_tab", &json!({}), &tab).starts_with("asked Chrome to select tab 9")
        );
        assert_eq!(
            describe(
                "select_tab",
                &json!({ "tabId": 9, "activated": true }),
                &tab
            ),
            "tab 9 is now the visible tab in its window"
        );
        let background = describe(
            "select_tab",
            &json!({ "tabId": 9, "activated": false }),
            &tab,
        );
        assert!(
            background.starts_with("tab 9 was NOT brought to front"),
            "{background}"
        );
        assert!(background.contains("bring_to_front=true"), "{background}");
        assert_eq!(
            describe(
                "select_tab",
                &json!({ "tabId": 9, "activated": true, "windowFocused": true }),
                &tab
            ),
            "tab 9 is now the visible tab and its Chrome window is in front"
        );
        assert_eq!(describe("close_tab", &json!({}), &tab), "closed tab 9");
        assert_eq!(
            describe("press", &json!({}), &json!({ "tab_id": 9, "key": "Enter" })),
            "pressed Enter in tab 9"
        );
        assert_eq!(
            describe(
                "press",
                &json!({ "pressed": "Tab", "focused": "[7] input \"Privacy policy\"" }),
                &json!({ "tab_id": 9, "key": "Tab" })
            ),
            "pressed Tab in tab 9 — focus is now on [7] input \"Privacy policy\""
        );
        assert_eq!(
            describe("type", &json!({}), &json!({ "tab_id": 9, "text": "hello" })),
            "typed 5 characters into tab 9"
        );
        assert_eq!(
            describe(
                "navigate",
                &json!({}),
                &json!({ "tab_id": 9, "url": "https://a.test" })
            ),
            "navigated tab 9 to https://a.test"
        );
    }

    #[test]
    fn a_loaded_tab_reports_its_own_title() {
        let rendered = describe(
            "open_tab",
            &json!({ "tabId": 7, "title": "Example Domain", "url": "https://example.com/" }),
            &json!({}),
        );
        assert!(rendered.contains("Example Domain"), "{rendered}");
    }
}
