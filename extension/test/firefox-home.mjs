// Where the Firefox end-to-end test (firefox.mjs) finds its browser, where it puts the native-messaging host manifest, the
// environment every process it starts gets, and the guard that keeps the manifest out of the person's real home. Nothing runs on
// import: firefox.mjs uses it, and firefox-safety.mjs tests it with no browser and no daemon.
//
// Firefox and Firefox-based browsers (Zen) find a native-messaging host through a JSON manifest in a per-user directory:
//   macOS  <home>/Library/Application Support/Mozilla/NativeMessagingHosts
//   Linux  <home>/.mozilla/native-messaging-hosts   (and, for a profile that uses the XDG layout, <XDG_CONFIG_HOME>/mozilla/...)
// On Linux Firefox takes <home> from $HOME, so a throwaway HOME is a throwaway manifest directory. The default here is always a
// throwaway HOME inside the test's own work directory; the person's real home is used only when the caller says so explicitly
// (`--i-know-real-home` in firefox.mjs). Any other plan whose work or manifest directory resolves inside the real home (the one in
// the user database, or the $HOME the test was started with) is refused: symlinks (dangling ones too), `..` and, on macOS, a
// difference only in letter case included. When the real home cannot be told, the guard refuses rather than standing down.
//
// Windows is different: Firefox reads no directory there, only the registry. The plan (planHome) names one key and one manifest of the
// run's own; installManifests writes the manifest into the work directory, lets `deskhand browser install` write the key (it does, on
// Windows), puts the key back at once, and hands out `arm()`, which writes the one value just before the browser is started, and `cleanup()`,
// which puts the person's value back (see e2e/lib/registry.mjs for the guard, and firefox-windows.mjs for the checks).
import { copyFileSync, existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep, basename } from "node:path";
import { registryGuard, recoverLeftover } from "./e2e/lib/registry.mjs";

export const REAL_HOME_FLAG = "--i-know-real-home";
export const MANIFEST = "dev.deskhand.engine.json";
/** The one registry key a Windows run may write: the default value of this key is the path of a native-messaging host manifest. */
export const MOZILLA_KEY = "HKCU\\Software\\Mozilla\\NativeMessagingHosts\\dev.deskhand.engine";
/** The start of the name of a run's work directory: what a killed run leaves behind is recognised by it (see recoverLeftover). */
export const WORK_PREFIX = "dhff-";

// The person's real home, from the user database: not $HOME, which a caller (or this test) may have changed. No answer is an error:
// a guard with nothing to compare against would allow everything.
export function realHome() {
  let h = "";
  try { h = userInfo().homedir ?? ""; } catch { /* no entry */ }
  if (!h || !isAbsolute(h)) throw new Error("refusing to run: cannot tell the real home directory from the user database");
  return h;
}

// Which browser binaries to try, in order. Only what the person names: an argument, FIREFOX_BIN, DESKHAND_FIREFOX; and, on Linux
// (CI), `firefox` on the PATH. Never an installed macOS app by default: a bare run must not start the person's own Firefox or Zen.
export function browserCandidates({ platform, arg, env = process.env, onPath = () => "" }) {
  const named = [arg, env.FIREFOX_BIN, env.DESKHAND_FIREFOX].filter(Boolean);
  if (platform === "linux") { const p = onPath("firefox"); if (p) named.push(p); }
  return named;
}

// The directories Firefox reads user-level host manifests from, for a given home.
export function manifestDirsFor(platform, home) {
  if (platform === "darwin") return [join(home, "Library/Application Support/Mozilla/NativeMessagingHosts")];
  if (platform === "linux") return [join(home, ".mozilla/native-messaging-hosts"), join(home, ".config/mozilla/native-messaging-hosts")];
  // Windows: Firefox reads no directory, only the registry key MOZILLA_KEY, whose value is the path of a manifest wherever it is. This is
  // where the run keeps its own manifest (inside the throwaway home), not a place a browser looks.
  if (platform === "win32") return [join(home, "NativeMessagingHosts")];
  throw new Error(`unsupported platform ${platform}`);
}

/** Only the one key: any other (another Mozilla name, Zen, HKLM, Chrome, Edge, Chromium, a subkey) is refused, in any letter case. */
export function assertRegistryKey(key) {
  if (typeof key !== "string" || key.toLowerCase() !== MOZILLA_KEY.toLowerCase()) {
    throw new Error(`refusing to touch the registry key ${JSON.stringify(key)}: the only key this test writes is ${MOZILLA_KEY}`);
  }
}

/** Only the plan's own manifest, inside the work directory, as the value: not a path elsewhere, another file, a relative one or one with a quote. */
export function assertRegistryValue(plan, value) {
  assertRegistryKey(plan?.registry?.key);
  const same = (a, b) => resolve(a).toLowerCase() === resolve(b).toLowerCase();
  const own = plan.manifestDirs?.[0] ? join(plan.manifestDirs[0], MANIFEST) : "";
  const ok = typeof value === "string" && isAbsolute(value) && !/["\r\n]/.test(value) && own !== "" && same(value, own) && isInside(value, plan.work, true);
  if (!ok) throw new Error(`refusing to write ${JSON.stringify(value)} as the value of ${MOZILLA_KEY}: it is not this run's own manifest (${own}) inside ${plan.work}`);
}

const MAX_LINKS = 40;
// `p` made absolute with every symlink on it followed, dangling ones included (a link whose target does not exist yet still says
// where a write through it would land), with the OS's own spelling of every part that exists (realpathSync.native: on a
// case-insensitive volume /users/x becomes /Users/x). A loop of links, or one that cannot be read, is an error: fail closed.
export function resolveReal(p, depth = 0) {
  if (depth > MAX_LINKS) throw new Error(`refusing to run: too many symlinks resolving ${p}`);
  const abs = resolve(p);
  // the longest prefix that is really there (lstat: a dangling link is there, as a link)
  let cur = abs;
  const rest = [];
  for (;;) {
    let st = null;
    try { st = lstatSync(cur); } catch { /* not there */ }
    if (st) {
      if (st.isSymbolicLink() && !existsSync(cur)) {
        // dangling: follow its target by hand, then the rest of the path from there
        let target;
        try { target = readlinkSync(cur); } catch (e) { throw new Error(`refusing to run: cannot read the symlink ${cur}: ${e.message}`); }
        return resolveReal(join(resolve(dirname(cur), target), ...rest), depth + 1);
      }
      break;
    }
    const up = dirname(cur);
    if (up === cur) break;
    rest.unshift(basename(cur));
    cur = up;
  }
  let real;
  try { real = realpathSync.native(cur); } catch (e) { throw new Error(`refusing to run: cannot resolve ${cur}: ${e.message}`); }
  return rest.length ? join(real, ...rest) : real;
}

// Whether `child` is `parent` or inside it, after both are resolved. `fold`: compare ignoring letter case (macOS volumes are
// case-insensitive by default, and the parts that do not exist yet have no spelling of the OS's to take).
export function isInside(child, parent, fold = false) {
  if (!parent) throw new Error("refusing to run: no directory to compare against");
  let c = resolveReal(child), p = resolveReal(parent);
  if (fold) { c = c.toLowerCase(); p = p.toLowerCase(); }
  const rel = relative(p, c);
  return rel === "" || (!rel.startsWith(".." + sep) && rel !== ".." && !isAbsolute(rel));
}

// The homes a throwaway plan must keep out of: the user database's, and the $HOME this test was started with if it differs.
function guardedHomes(home, envHome) {
  return [...new Set([home, envHome].filter((h) => typeof h === "string" && h !== "" && isAbsolute(h)))];
}

// The plan: which HOME the browser (and the daemon, the host and `deskhand browser install`) run with, where the manifest goes,
// and the environment to give them. Throws if a work or manifest directory would land inside a guarded home without `useRealHome`.
//   work          the test's private work directory (the throwaway HOME is <work>/home)
//   useRealHome   the caller passed REAL_HOME_FLAG: the manifest goes into the real home (the old behaviour, for Zen on macOS)
//   home          the real home (default: the user database's; empty or relative is refused)
//   env           the environment the test was started with (its HOME is guarded too)
export function planHome({ platform, work, useRealHome = false, home, env = process.env }) {
  if (home === undefined) home = realHome();
  if (!home || !isAbsolute(home)) throw new Error("refusing to run: cannot tell the real home directory");
  if (!work || !isAbsolute(work)) throw new Error("the work directory must be an absolute path");
  if (platform === "win32") return planWindows({ work, useRealHome, home, env });
  const fold = platform === "darwin";
  const guarded = guardedHomes(home, env.HOME);
  if (useRealHome) return { home, real: true, fold, guarded, manifestDirs: manifestDirsFor(platform, home), env: { ...env } };
  for (const g of guarded) {
    if (isInside(work, g, fold)) {
      throw new Error(`refusing to run: the work directory ${work} is inside the home ${g}, so the throwaway native-messaging manifest would be too; ` +
        `set TMPDIR outside your home, or pass ${REAL_HOME_FLAG} to use the real home on purpose`);
    }
  }
  const throwaway = join(work, "home");
  const manifestDirs = manifestDirsFor(platform, throwaway);
  for (const d of manifestDirs) for (const g of guarded) {
    if (isInside(d, g, fold)) throw new Error(`refusing to run: the manifest directory ${d} resolves inside the home ${g}; pass ${REAL_HOME_FLAG} to allow that`);
  }
  const fake = {
    HOME: throwaway,
    XDG_CONFIG_HOME: join(throwaway, ".config"),
    XDG_DATA_HOME: join(throwaway, ".local/share"),
    XDG_CACHE_HOME: join(throwaway, ".cache"),
    XDG_STATE_HOME: join(throwaway, ".local/state"),
  };
  // macOS Cocoa reads its home from the user database, not $HOME; CFFIXED_USER_HOME is how one process is given another.
  // Whether a given Firefox build honours it for the manifest directory is not known here: if it does not, the extension never
  // connects (or the own-host check fails) and the test says so. The script itself writes nothing in the real home either way.
  if (platform === "darwin") fake.CFFIXED_USER_HOME = throwaway;
  return { home: throwaway, real: false, fold, guarded, manifestDirs, env: { ...env, ...fake } };
}

// The Windows plan. The temp folder is inside the person's profile there, and that is fine: no browser reads a home directory for a host
// (it reads MOZILLA_KEY), so what is guarded is the person's own Mozilla data (profiles, caches), which the work directory must stay out of.
function planWindows({ work, useRealHome, home, env }) {
  if (useRealHome) throw new Error(`${REAL_HOME_FLAG} does not apply on Windows: Firefox reads the registry key ${MOZILLA_KEY}, not a home directory (the run writes it, and puts it back, itself)`);
  const abs = (p) => typeof p === "string" && p !== "" && isAbsolute(p);
  const guarded = [...new Set([join(home, "AppData", "Roaming", "Mozilla"), join(home, "AppData", "Local", "Mozilla"),
    abs(env.APPDATA) && join(env.APPDATA, "Mozilla"), abs(env.LOCALAPPDATA) && join(env.LOCALAPPDATA, "Mozilla")].filter(Boolean))];
  for (const g of guarded) {
    if (isInside(work, g, true)) throw new Error(`refusing to run: the work directory ${work} is inside ${g}, which holds the person's own Mozilla data`);
  }
  const throwaway = join(work, "home");
  const manifestDirs = manifestDirsFor("win32", throwaway);
  for (const d of manifestDirs) for (const g of guarded) {
    if (isInside(d, g, true)) throw new Error(`refusing to run: the manifest directory ${d} resolves inside ${g}`);
  }
  const fake = {
    HOME: throwaway, USERPROFILE: throwaway,
    APPDATA: join(throwaway, "AppData", "Roaming"), LOCALAPPDATA: join(throwaway, "AppData", "Local"),
    XDG_CONFIG_HOME: join(throwaway, ".config"), XDG_DATA_HOME: join(throwaway, ".local/share"), XDG_CACHE_HOME: join(throwaway, ".cache"), XDG_STATE_HOME: join(throwaway, ".local/state"),
  };
  return {
    home: throwaway, work, real: false, fold: true, guarded, manifestDirs, env: { ...env, ...fake },
    makeDirs: [fake.APPDATA, fake.LOCALAPPDATA, fake.XDG_CONFIG_HOME, fake.XDG_DATA_HOME, fake.XDG_CACHE_HOME, fake.XDG_STATE_HOME],
    registry: { key: MOZILLA_KEY, manifest: join(manifestDirs[0], MANIFEST) },
  };
}

// The environment of each process firefox.mjs starts. One place, so the test can check every one of them runs in the plan's HOME.
export function processEnvs(plan, { bridge }) {
  return {
    install: { ...plan.env },
    daemon: { ...plan.env, DESKHAND_TAB_LEASE_SECS: "0" }, // the tab goes with its session, as the checks here expect (a lease keeps it 15 minutes)
    browser: { ...plan.env, MOZ_HEADLESS: "1", DESKHAND_BRIDGE: bridge },
    mcp: { ...plan.env },
    doctor: { ...plan.env },
  };
}

// The last line of defence, run just before writing: the directory about to receive a manifest must be one of the plan's, and
// (unless the plan is the real home, on purpose) outside every guarded home.
export function assertWritable(plan, dir) {
  const same = (a, b) => (plan.fold ? resolveReal(a).toLowerCase() === resolveReal(b).toLowerCase() : resolveReal(a) === resolveReal(b));
  if (!plan.manifestDirs.some((d) => same(d, dir))) throw new Error(`refusing to write ${dir}: not a directory of this test's plan`);
  if (!plan.real) for (const g of plan.guarded) if (isInside(dir, g, plan.fold)) throw new Error(`refusing to write ${dir}: inside the home ${g} (pass ${REAL_HOME_FLAG})`);
}

// Put the manifest where the plan says, with `deskhand browser install` run in the plan's environment. Returns what was done and a
// cleanup for the end of the run. With the real home: installed only if missing (and then removed at the end), else left alone.
//   deskhand   the deskhand binary          hostDir   where the host copy goes          env   processEnvs(...).install
//   (Windows only)  reg, run   the `reg` and the process runner, replaceable for a test (e2e/lib/fake-reg.mjs)       tmpRoot   the temp folder
//   Returns { usedExisting, cleanup, arm, recovered? }. `arm()` is called once, just before the browser is started: on Windows it writes the
//   one registry value (until then the person's value is in place); everywhere else it does nothing.
export function installManifests(plan, opts) {
  if (plan.registry) return installOnWindows(plan, opts);
  const { deskhand, hostDir, env, log = () => {} } = opts;
  const first = plan.manifestDirs[0];
  const firstFile = join(first, MANIFEST);
  const install = () => {
    assertWritable(plan, first);
    const r = spawnSync(deskhand, ["browser", "install", "--browser", "firefox", "--host-dir", hostDir, "--dir", first], { encoding: "utf8", env });
    if (r.status !== 0) throw new Error("cannot install the native host manifest: " + (r.stderr || r.stdout || r.error?.message));
  };
  if (plan.real) {
    if (existsSync(firstFile)) { log(`${REAL_HOME_FLAG}: using the existing ${firstFile} (left in place)`); return { usedExisting: true, cleanup: () => {}, arm: () => {} }; }
    install();
    log(`${REAL_HOME_FLAG}: installed ${firstFile} (removed again at the end)`);
    return { usedExisting: false, cleanup: () => spawnSync(deskhand, ["browser", "uninstall", "--browser", "firefox", "--dir", first], { env }), arm: () => {} };
  }
  install();
  // the same file wherever this Firefox may look for it (the XDG layout on Linux): all inside the throwaway HOME
  for (const d of plan.manifestDirs.slice(1)) { assertWritable(plan, d); mkdirSync(d, { recursive: true }); copyFileSync(firstFile, join(d, MANIFEST)); }
  log(`native host manifest in a throwaway HOME: ${plan.manifestDirs.join(", ")}`);
  return { usedExisting: false, cleanup: () => {}, arm: () => {} }; // the work directory, and the throwaway HOME in it, is removed at the end
}

// Windows. In this order, each step after the one before it succeeded:
//   1. refuse a plan that names any key, value or directory but the plan's own;
//   2. recover what a killed earlier run left (its key still points into its own work directory): put the person's value back first;
//   3. start the guard: it records whether MOZILLA_KEY exists, backs it up (in the work directory) and keeps the bytes;
//   4. `deskhand browser install --browser firefox --dir <plan dir> --host-dir <host dir>`: writes the manifest and copies the host; on
//      Windows it also writes MOZILLA_KEY itself (there is no way to ask it not to), so
//   5. the key is put back at once (it stays as the person had it while the extension is built and the daemon started), and
//   6. `arm()` writes the one value just before the browser starts, `cleanup()` puts the person's value back (also from a failed step).
function installOnWindows(plan, { deskhand, hostDir, env, log = () => {}, reg, run = spawnSync, tmpRoot }) {
  assertRegistryKey(plan.registry?.key);
  assertRegistryValue(plan, plan.registry.manifest);
  const dir = plan.manifestDirs[0];
  assertWritable(plan, dir);
  const recovered = recoverLeftover(MOZILLA_KEY, { prefix: WORK_PREFIX, tmpRoot: tmpRoot ?? dirname(plan.work), ...(reg ? { reg } : {}) });
  if (recovered.found) {
    if (!recovered.ok) throw new Error(`cannot recover the registry key of a killed earlier run: ${recovered.detail}`);
    log(`recovered after a killed earlier run: ${recovered.detail}`);
  }
  const guard = registryGuard(MOZILLA_KEY, { backupDir: plan.work, staleMarker: null, ...(reg ? { reg } : {}) });
  log(`${MOZILLA_KEY}: ${guard.existedBefore ? `exists, backed up to ${guard.backupFile} (put back exactly at the end)` : "does not exist (removed again at the end)"}`);
  let r;
  try {
    r = run(deskhand, ["browser", "install", "--browser", "firefox", "--host-dir", hostDir, "--dir", dir], { encoding: "utf8", env, windowsHide: true });
  } catch (e) { r = { status: 1, stderr: e.message }; }
  if (r.status !== 0) {
    const why = "cannot install the native host manifest: " + (r.stderr || r.stdout || r.error?.message);
    const undone = guard.restore();
    throw new Error(undone.ok ? why : `${why}; the registry key could not be put back: ${undone.detail}`);
  }
  const parked = guard.restore();
  if (!parked.ok) throw new Error(`the registry key could not be put back after the install: ${parked.detail}`);
  log(`native host manifest in the work directory: ${plan.registry.manifest}`);
  return {
    usedExisting: false, recovered: recovered.found ? recovered : null, guard,
    arm: () => {
      assertRegistryKey(plan.registry.key);
      assertRegistryValue(plan, plan.registry.manifest);
      if (!existsSync(plan.registry.manifest)) throw new Error(`refusing to point ${MOZILLA_KEY} at ${plan.registry.manifest}: the file is not there`);
      const w = guard.arm(plan.registry.manifest);
      log(`armed: ${w.detail}`);
      return w;
    },
    cleanup: () => guard.restore(),
  };
}
