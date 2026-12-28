// The one registry key the Windows end-to-end run writes, and how it is put back.
//
// On Windows a browser finds a native-messaging host only through the registry: `deskhand browser install --browser chromium` writes
//   HKCU\Software\Chromium\NativeMessagingHosts\dev.deskhand.engine   (default value: the path of the host manifest)
// which is the key Playwright's Chrome for Testing reads. It is not the key of Chrome, Edge or Firefox (Google\Chrome, Microsoft\Edge,
// Mozilla), and nothing here ever names those. `registryGuard` is how the run stays a good guest in the person's registry:
//   - before the write it records whether the key exists, and if it does exports a backup (`reg export`) into the run's own folder;
//   - `restore()` removes what the run wrote, puts the backup back if there was one, and removes the empty parent key the write created
//     if the parent was not there before either; it is safe to call twice and never throws;
//   - `verify()` reads the registry again and says whether it is in the state it was in before the run;
//   - a key whose value points into a `dhe2e-` work directory is a leftover of an earlier run that was killed: it is removed, not restored.
// It refuses every key except `<something under HKCU>\NativeMessagingHosts\dev.deskhand.engine`, and stack.mjs allows exactly one.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const reg = (...args) => spawnSync("reg", args, { encoding: "utf8", windowsHide: true });
const SHAPE = /^HKCU\\(?:[^\\]+\\)*NativeMessagingHosts\\dev\.deskhand\.engine$/i;

/** True if the key exists. */
export const keyExists = (key) => reg("query", key).status === 0;
/** The key's default value, or null. */
export const defaultValue = (key) => {
  const o = reg("query", key, "/ve");
  return o.status === 0 ? (/REG_\w+\s+(.*?)\r?$/m.exec(o.stdout)?.[1] ?? "") : null;
};
/** The key's content as `reg export` writes it (values and subkeys), or null if there is no such key. */
const snapshot = (key, file) => (reg("export", key, file, "/y").status === 0 && existsSync(file) ? readFileSync(file) : null);
/** True if the key has no values and no subkeys. */
const isEmpty = (key) => { const q = reg("query", key); return q.status === 0 && q.stdout.split(/\r?\n/).filter((l) => l.trim()).length <= 1; }; // an empty key prints nothing, or only its own name

export function registryGuard(key, { backupDir }) {
  if (process.platform !== "win32") throw new Error("the registry guard is for Windows");
  if (!SHAPE.test(key)) throw new Error(`refusing ${key}: the guard handles only HKCU\\...\\NativeMessagingHosts\\dev.deskhand.engine`);
  const parent = key.slice(0, key.lastIndexOf("\\"));
  const parentExisted = keyExists(parent);
  const before = keyExists(key);
  const value = before ? defaultValue(key) : null;
  const stale = before && /\\dhe2e-/.test(value ?? "");
  const backupFile = before && !stale ? join(backupDir, "registry-backup.reg") : null;
  const original = backupFile ? snapshot(key, backupFile) : null;
  if (backupFile && !original) throw new Error(`the key ${key} exists but could not be backed up; not writing it`);
  let done = null; // the result of the first restore: a run restores twice (its cleanup, then its exit handler) and the second must touch nothing
  const g = {
    key,
    existedBefore: before && !stale,
    stale,
    backupFile,
    /** Put the registry back as it was. Never throws; returns { ok, detail }. */
    restore() {
      if (done?.ok) return done;
      try {
        if (keyExists(key)) { const d = reg("delete", key, "/f"); if (d.status !== 0) return { ok: false, detail: `reg delete failed: ${d.stderr.trim()}` }; }
        if (g.existedBefore) {
          const i = reg("import", backupFile);
          if (i.status !== 0) return { ok: false, detail: `reg import of ${backupFile} failed: ${i.stderr.trim()}` };
        } else if (!parentExisted && keyExists(parent) && isEmpty(parent)) {
          reg("delete", parent, "/f"); // the write made this key; nothing else is in it
        }
        done = g.verify();
        return done;
      } catch (e) { return { ok: false, detail: String(e?.message ?? e) }; }
    },
    /** Is the registry as it was before the run? */
    verify() {
      if (done?.ok) return done; // the backup may be gone by now
      if (g.existedBefore) {
        const now = snapshot(key, join(backupDir, "registry-after.reg"));
        return now && now.equals(original) ? { ok: true, detail: "the key is back as it was (export identical to the backup)" } : { ok: false, detail: "the key differs from its backup" };
      }
      if (keyExists(key)) return { ok: false, detail: `${key} is still there` };
      if (!parentExisted && keyExists(parent) && isEmpty(parent)) return { ok: false, detail: `${parent} (made by the write, empty) is still there` };
      return { ok: true, detail: stale ? "a leftover key of an earlier run was removed" : "the key is not there, as before the run" };
    },
  };
  return g;
}
