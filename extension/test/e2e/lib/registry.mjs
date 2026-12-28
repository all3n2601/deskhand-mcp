// The registry keys the Windows end-to-end runs write, and how they are put back.
//
// On Windows a browser finds a native-messaging host only through the registry. Two runs write one key each:
//   the Chromium run   HKCU\Software\Chromium\NativeMessagingHosts\dev.deskhand.engine   (the key Playwright's Chrome for Testing reads)
//   the Firefox run    HKCU\Software\Mozilla\NativeMessagingHosts\dev.deskhand.engine     (firefox.mjs, via firefox-home.mjs)
// both with the path of a host manifest as the default value; neither is Chrome's or Edge's key. `registryGuard` is how a run stays a good
// guest in the person's registry:
//   - before the write it records whether the key exists, and if it does exports a backup (`reg export`) into the run's own folder, and
//     keeps the same bytes in memory (what it puts back is what it read, not whatever the file on disk says by then);
//   - `arm(value)` writes the one value (the default one) the run needs, `restore()` removes what the run wrote and puts the backup back if
//     there was one, and removes the empty parent keys the write created if they were not there before either; `restore()` is safe to call
//     twice (a run restores from its cleanup, then from its exit handler) and never throws; after an `arm` it works again;
//   - `verify()` reads the registry again and says whether it is in the state it was in before the run;
//   - a record of what was there (`registry-guard.json`) is left in the run's folder, so that the next run can recover a killed one;
//   - the Chromium run treats a key whose value points into a `dhe2e-` work directory as a leftover of a killed run and removes it
//     (`staleMarker`); the Firefox run passes `staleMarker: null`, because there the key may be the person's own and a leftover is not
//     removed but put back: `recoverLeftover`.
// It refuses every key except `<something under HKCU>\NativeMessagingHosts\dev.deskhand.engine`. Which of them a run may use is decided by
// the caller (stack.mjs allows exactly one, firefox-home.mjs exactly one). `reg` can be replaced (lib/fake-reg.mjs) to test all of this
// without a registry.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

const realReg = (...args) => spawnSync("reg", args, { encoding: "utf8", windowsHide: true });
const SHAPE = /^HKCU\\(?:[^\\]+\\)*NativeMessagingHosts\\dev\.deskhand\.engine$/i;
const RECORD = "registry-guard.json";
const BACKUP = "registry-backup.reg";
const trim = (s) => String(s ?? "").trim();

/** True if the key exists. */
export const keyExists = (key, reg = realReg) => reg("query", key).status === 0;
/** The key's default value, or null. */
export const defaultValue = (key, reg = realReg) => {
  const o = reg("query", key, "/ve");
  return o.status === 0 ? (/REG_\w+\s+(.*?)\r?$/m.exec(o.stdout)?.[1] ?? "") : null;
};
/** The key's content as `reg export` writes it (values and subkeys), or null if there is no such key. */
const snapshot = (key, file, reg) => (reg("export", key, file, "/y").status === 0 && existsSync(file) ? readFileSync(file) : null);
/** True if the key has no values and no subkeys. */
const isEmpty = (key, reg) => { const q = reg("query", key); return q.status === 0 && q.stdout.split(/\r?\n/).filter((l) => l.trim()).length <= 1; }; // an empty key prints nothing, or only its own name

/** The keys between `HKCU\Software` and the key itself, shallowest first: what a write to a missing key creates on the way. */
const ancestorsOf = (key) => { const p = key.split("\\"); return Array.from({ length: Math.max(0, p.length - 3) }, (_, i) => p.slice(0, i + 3).join("\\")); };

const decode = (buf) => (buf[0] === 0xff && buf[1] === 0xfe ? buf.subarray(2).toString("utf16le") : buf.toString("utf8").replace(/^\uFEFF/, ""));
/**
 * Whether a `.reg` file is safe to import for `key`: the version-5 header, at least one section, every section the key itself or something
 * under it, and no section that deletes a key. `reg import` writes whatever a file says, so a file is read before it is trusted.
 */
export function backupIsSafe(buf, key) {
  const lines = decode(buf).split(/\r?\n/);
  if (lines.find((l) => l.trim()) !== "Windows Registry Editor Version 5.00") return false;
  const want = key.toLowerCase();
  let sections = 0;
  for (const line of lines) {
    if (!line.startsWith("[")) continue;
    const m = /^\[(-?)HKEY_CURRENT_USER\\(.*)\]\s*$/i.exec(line);
    if (!m || m[1]) return false;
    const k = `hkcu\\${m[2]}`.toLowerCase();
    if (k !== want && !k.startsWith(want + "\\")) return false;
    sections++;
  }
  return sections > 0;
}

export function registryGuard(key, { backupDir, reg = realReg, staleMarker = /\\dhe2e-/ }) {
  if (reg === realReg && process.platform !== "win32") throw new Error("the registry guard is for Windows");
  if (!SHAPE.test(key)) throw new Error(`refusing ${key}: the guard handles only HKCU\\...\\NativeMessagingHosts\\dev.deskhand.engine`);
  const ancestors = ancestorsOf(key);
  const made = ancestors.filter((a) => !keyExists(a, reg)); // the write creates these
  const before = keyExists(key, reg);
  const value = before ? defaultValue(key, reg) : null;
  const stale = before && !!staleMarker && staleMarker.test(value ?? "");
  const backupFile = before && !stale ? join(backupDir, BACKUP) : null;
  const original = backupFile ? snapshot(key, backupFile, reg) : null;
  if (backupFile && !original) throw new Error(`the key ${key} exists but could not be backed up; not writing it`);
  if (original && !backupIsSafe(original, key)) throw new Error(`the backup of ${key} is not a registry file this guard can safely put back; not writing it`);
  const existedBefore = before && !stale;
  writeFileSync(join(backupDir, RECORD), JSON.stringify({ key, existedBefore, stale, madeAncestors: made }) + "\n");
  let done = null; // the result of the last restore: a run restores twice (its cleanup, then its exit handler) and the second must touch nothing
  const g = {
    key,
    existedBefore,
    stale,
    backupFile,
    /** Write the default value: `value` must be an absolute path with no quote in it. */
    arm(value) {
      if (typeof value !== "string" || !isAbsolute(value) || /["\r\n]/.test(value)) throw new Error(`refusing to write ${JSON.stringify(value)} to ${key}: not an absolute path`);
      const r = reg("add", key, "/ve", "/t", "REG_SZ", "/d", value, "/f");
      if (r.status !== 0) throw new Error(`cannot write ${key}: ${trim(r.stderr || r.stdout)}`);
      done = null; // there is something to put back again
      return { ok: true, detail: `${key} = ${value}` };
    },
    /** Put the registry back as it was. Never throws; returns { ok, detail }. */
    restore() {
      if (done?.ok) return done;
      try {
        if (g.existedBefore) {
          const file = join(backupDir, "registry-restore.reg");
          writeFileSync(file, original); // the bytes read before the run, not the file on disk
          const i = reg("import", file);
          if (i.status !== 0) return { ok: false, detail: `reg import of the backup failed: ${trim(i.stderr)}` };
          let v = g.verify();
          if (!v.ok) { // something else was added to the key during the run: start from nothing
            if (keyExists(key, reg)) { const d = reg("delete", key, "/f"); if (d.status !== 0) return { ok: false, detail: `reg delete failed: ${trim(d.stderr)}` }; }
            const i2 = reg("import", file);
            if (i2.status !== 0) return { ok: false, detail: `reg import of the backup failed: ${trim(i2.stderr)}; the backup is ${backupFile}` };
            v = g.verify();
          }
          rmSync(file, { force: true });
          done = v;
          return v;
        }
        if (keyExists(key, reg)) { const d = reg("delete", key, "/f"); if (d.status !== 0) return { ok: false, detail: `reg delete failed: ${trim(d.stderr)}` }; }
        for (const a of [...made].reverse()) if (keyExists(a, reg) && isEmpty(a, reg)) reg("delete", a, "/f"); // the write made these; nothing else is in them
        done = g.verify();
        return done;
      } catch (e) { return { ok: false, detail: String(e?.message ?? e) }; }
    },
    /** Is the registry as it was before the run? */
    verify() {
      if (done?.ok) return done; // the backup may be gone by now
      if (g.existedBefore) {
        const now = snapshot(key, join(backupDir, "registry-after.reg"), reg);
        return now && now.equals(original) ? { ok: true, detail: "the key is back as it was (export identical to the backup)" } : { ok: false, detail: "the key differs from its backup" };
      }
      if (keyExists(key, reg)) return { ok: false, detail: `${key} is still there` };
      for (const a of made) if (keyExists(a, reg) && isEmpty(a, reg)) return { ok: false, detail: `${a} (made by the write, empty) is still there` };
      return { ok: true, detail: stale ? "a leftover key of an earlier run was removed" : "the key is not there, as before the run" };
    },
  };
  return g;
}

const same = (a, b) => { try { return realpathSync.native(a).toLowerCase() === realpathSync.native(b).toLowerCase(); } catch { return resolve(a).toLowerCase() === resolve(b).toLowerCase(); } };

/**
 * A run that was killed (or whose restore failed) leaves its key pointing into its own work directory (`<tmpRoot>/<prefix>XXXXXX`), and
 * that directory holds what `registryGuard` recorded: whether the key was there, and a backup of it. If the key's value points into such a
 * directory, put the registry back as that record says, then remove the directory. Returns
 *   { found: false }                     the key is not there, or does not point into a work directory of this run's kind (nothing is touched)
 *   { found: true, ok: true, detail }    put back
 *   { found: true, ok: false, detail }   could not be told or done: nothing is deleted and the key is left as it is; the caller stops
 * It trusts nothing it reads: the directory must be directly in `tmpRoot` and named like a work directory, the record must be for this key,
 * and the backup is only imported if `backupIsSafe` says it names this key and nothing else.
 */
export function recoverLeftover(key, { prefix, tmpRoot, reg = realReg }) {
  if (!SHAPE.test(key)) throw new Error(`refusing ${key}: the guard handles only HKCU\\...\\NativeMessagingHosts\\dev.deskhand.engine`);
  const value = defaultValue(key, reg);
  if (value === null) return { found: false };
  const m = new RegExp(`^(.*?[\\\\/]${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[A-Za-z0-9]+)(?:[\\\\/]|$)`, "i").exec(value);
  if (!m) return { found: false };
  const work = m[1];
  const stop = (detail) => ({ found: true, ok: false, detail: `${key} points into ${work}, a leftover of a killed run, but ${detail}: the key and the folder are left as they are` });
  if (!existsSync(work) || !same(dirname(work), tmpRoot)) return stop(`that folder is not directly in ${tmpRoot} (or is gone), so it is not trusted`);
  let rec;
  try { rec = JSON.parse(readFileSync(join(work, RECORD), "utf8")); } catch { return stop("its record of what the key held before is gone"); }
  if (String(rec?.key).toLowerCase() !== key.toLowerCase() || typeof rec.existedBefore !== "boolean") return stop("its record is not for this key");
  if (rec.existedBefore) {
    let buf;
    try { buf = readFileSync(join(work, BACKUP)); } catch { return stop("its backup of the key is gone"); }
    if (!backupIsSafe(buf, key)) return stop("refusing its backup: it names a key other than this one, or deletes one");
    const i = reg("import", join(work, BACKUP));
    if (i.status !== 0) return stop(`reg import failed (${trim(i.stderr)})`);
    const now = snapshot(key, join(work, "registry-after.reg"), reg);
    if (!now || !now.equals(buf)) return stop("the key still differs from the backup after importing it");
  } else {
    if (keyExists(key, reg)) { const d = reg("delete", key, "/f"); if (d.status !== 0) return stop(`reg delete failed (${trim(d.stderr)})`); }
    const kl = key.toLowerCase();
    for (const a of [...(Array.isArray(rec.madeAncestors) ? rec.madeAncestors : [])].reverse()) {
      if (typeof a === "string" && ancestorsOf(key).some((x) => x.toLowerCase() === a.toLowerCase()) && kl.startsWith(a.toLowerCase() + "\\") && keyExists(a, reg) && isEmpty(a, reg)) reg("delete", a, "/f");
    }
  }
  try { if (basename(work).toLowerCase().startsWith(prefix.toLowerCase())) rmSync(work, { recursive: true, force: true }); } catch { /* the registry is right; a leftover folder is only untidy */ }
  return { found: true, ok: true, detail: `${key} put back as ${rec.existedBefore ? "it was" : "absent, as it was"} before the run that was killed in ${work}`, from: work };
}
