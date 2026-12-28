// What the standalone live scripts (xframes-live, reconnect, dropdowns-live, batch-fill, stable-ids, gates-live) need to run on Windows as well
// as macOS. Each of them carries its own copy of the stack set-up; these are the few places where Windows differs, so a script changes a
// word at each place instead of growing a second code path. The Windows rules are those of lib/stack.mjs: the one registry key,
// HKCU\Software\Chromium\NativeMessagingHosts\dev.deskhand.engine, behind a guard that puts it back; Chrome for Testing from Playwright's cache.
import { tmpdir, platform } from "node:os";
import { join } from "node:path";
import { appendFileSync } from "node:fs";
import { findChrome, findSh, hostName, NMH_KEY } from "./stack.mjs";
import { registryGuard } from "./registry.mjs";
export { killTree, pidsMatching, suspend, resume } from "./procs.mjs";
export { findSh, hostName };

export const isWin = platform() === "win32";
/** Platforms the live scripts run on. */
export const LIVE_PLATFORMS = ["darwin", "win32"];
/** `--browser` for `deskhand browser install`: on Windows the key Chrome for Testing reads, which is Chromium's. */
export const INSTALL_BROWSER = isWin ? "chromium" : "chrome";
/** Chrome for Testing from Playwright's cache (any platform), or null. */
export const findChromeAny = () => findChrome();
/** A short temp folder: a unix socket path must fit in about 100 bytes (107 on Windows). */
export const shortTmp = () => (isWin ? tmpdir() : tmpdir().length > 40 ? "/tmp" : tmpdir());
/** A path with forward slashes, for `sh` (Git for Windows' sh converts them back). */
export const slash = (p) => p.replaceAll("\\", "/");

/**
 * Windows: record (and, if there, back up) the one registry key the run writes, and put it back when `cleanups` run (the first thing that runs
 * last: call this before anything is started) or the process exits. Elsewhere: nothing. Call it before `deskhand browser install`.
 */
export function guardRegistry(work, cleanups) {
  if (!isWin) return null;
  const guard = registryGuard(NMH_KEY, { backupDir: work });
  const log = (s) => { try { appendFileSync(join(work, "registry.log"), s + "\n"); } catch {} };
  log(`before: ${NMH_KEY} ${guard.existedBefore ? "existed (backed up to " + guard.backupFile + ")" : guard.stale ? "was a leftover of a killed run" : "did not exist"}`);
  cleanups.push(() => { const v = guard.restore(); log(`restore: ${JSON.stringify(v)}`); if (!v.ok) console.log(`REGISTRY NOT RESTORED: ${v.detail}`); });
  process.once("exit", () => { guard.restore(); });
  return guard;
}

/** Wait until the daemon (a child process with its stderr piped) is listening. On Windows `stat` cannot see an AF_UNIX socket, so its words are the signal. */
export async function daemonUp(daemon, sock, existsSync, delay) {
  if (!isWin) { for (let i = 0; i < 50 && !existsSync(sock); i++) await delay(100); return; }
  let seen = "";
  daemon.stderr?.on("data", (d) => { seen += d; });
  for (let i = 0; i < 100 && !/browser bridge listening/.test(seen); i++) await delay(100);
}
