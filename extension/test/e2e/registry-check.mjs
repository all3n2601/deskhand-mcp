// The Windows registry guard of the end-to-end harness, proved on a throwaway key (never one a browser reads):
//   Chrome for Testing finds the native host on Windows only through the registry, so the harness has to write one key,
//   HKCU\Software\Chromium\NativeMessagingHosts\dev.deskhand.engine. The guard (lib/registry.mjs) records whether the key was there,
//   backs it up if it was, and puts everything back afterwards: removed if it was not there (and the empty parent key the write
//   created with it), restored byte for byte if it was, a leftover of an earlier killed run removed, and all of it also when the run failed.
// Run: node extension/test/e2e/registry-check.mjs      (exit 0 passed, 1 failed, 77 skipped: not Windows)
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registryGuard } from "./lib/registry.mjs";

if (process.platform !== "win32") { console.log(`skipped: the registry is Windows only (this is ${process.platform})`); process.exit(77); }

let bad = 0;
const check = (title, ok, note = "") => { console.log(`${ok ? "PASS" : "FAIL"} ${title}${ok ? "" : "  " + note}`); if (!ok) bad++; };
const reg = (...a) => spawnSync("reg", a, { encoding: "utf8" });
const root = `HKCU\\Software\\DeskhandTest-registry-check-${process.pid}`;
const parent = `${root}\\NativeMessagingHosts`;
const leaf = `${parent}\\dev.deskhand.engine`;
const exists = (k) => reg("query", k).status === 0;
const valueOf = (k) => { const o = reg("query", k, "/ve"); return o.status === 0 ? (/REG_SZ\s+(.*)\r?$/m.exec(o.stdout)?.[1] ?? null) : null; };
const set = (k, v) => { const r = reg("add", k, "/ve", "/t", "REG_SZ", "/d", v, "/f"); if (r.status !== 0) throw new Error(r.stderr); };
const work = mkdtempSync(join(tmpdir(), "dhe2e-regchk-"));
const cleanAll = () => { reg("delete", root, "/f"); };

try {
  // 1. the key was not there: written during the run, gone afterwards, and so is the empty parent the write made
  {
    const g = registryGuard(leaf, { backupDir: work });
    check("a key that is not there is recorded as not there", g.existedBefore === false);
    set(leaf, "C:\\somewhere\\dev.deskhand.engine.json");
    check("(the run writes it)", exists(leaf));
    const r = g.restore();
    check("restore removes the key the run wrote", !exists(leaf) && r.ok, JSON.stringify(r));
    check("and the empty parent key the write made, so the registry is as it was", !exists(parent), "parent left behind");
    check("a second restore is harmless and still ok", g.restore().ok && !exists(leaf));
  }
  cleanAll();

  // 2. the key was there (the person's own): backed up, replaced during the run, restored exactly afterwards
  {
    set(leaf, "C:\\people\\own\\dev.deskhand.engine.json");
    reg("add", leaf, "/v", "Extra", "/t", "REG_SZ", "/d", "kept", "/f");
    const before = reg("export", leaf, join(work, "before.reg"), "/y").status === 0;
    const g = registryGuard(leaf, { backupDir: work });
    check("a key that is there is recorded, and a backup file is made", before && g.existedBefore === true && !!g.backupFile);
    set(leaf, "C:\\dhe2e-abc\\profile\\NativeMessagingHosts\\dev.deskhand.engine.json");
    reg("add", leaf, "/v", "Extra", "/t", "REG_SZ", "/d", "overwritten", "/f");
    const r = g.restore();
    check("restore puts the original value back", valueOf(leaf) === "C:\\people\\own\\dev.deskhand.engine.json" && r.ok, `${valueOf(leaf)} ${JSON.stringify(r)}`);
    const extra = /Extra\s+REG_SZ\s+(.*)\r?$/m.exec(reg("query", leaf).stdout)?.[1];
    check("and every other value of it", extra === "kept", String(extra));
    check("and the parent key is untouched", exists(parent));
  }
  cleanAll();

  // 2b. restore twice, the second time after the work directory (and the backup in it) is gone: that is what a run does (the cleanup, then the
  //     process's exit handler), and the second call must not delete the key the first put back
  {
    set(leaf, "C:\\people\\own\\dev.deskhand.engine.json");
    const dir = mkdtempSync(join(tmpdir(), "dhe2e-regchk2-"));
    const g = registryGuard(leaf, { backupDir: dir });
    set(leaf, "C:\\dhe2e-x\\m.json");
    g.restore();
    rmSync(dir, { recursive: true, force: true });
    g.restore();
    check("a second restore, after the backup file is gone, leaves the restored key alone", valueOf(leaf) === "C:\\people\\own\\dev.deskhand.engine.json", String(valueOf(leaf)));
  }
  cleanAll();

  // 3. a failed run (an exception between the write and the end) still restores, the way run.mjs uses it
  {
    const g = registryGuard(leaf, { backupDir: work });
    try { try { set(leaf, "C:\\x\\y.json"); throw new Error("the run failed"); } finally { g.restore(); } } catch {}
    check("a run that throws leaves nothing behind when the restore is in a finally", !exists(leaf) && !exists(parent));
  }
  cleanAll();

  // 4. a leftover of an earlier run that was killed (its value points into a dhe2e work directory) is removed, not "restored"
  {
    set(leaf, "C:\\Users\\x\\AppData\\Local\\Temp\\dhe2e-AbC123\\profile\\NativeMessagingHosts\\dev.deskhand.engine.json");
    const g = registryGuard(leaf, { backupDir: work });
    check("a leftover of a killed run is noted as one", g.stale === true && g.existedBefore === false);
    set(leaf, "C:\\dhe2e-new\\m.json");
    g.restore();
    check("and gone afterwards: a stale pointer is not put back", !exists(leaf));
  }
  cleanAll();

  // 5. verify() reports a key that is still there when it should not be
  {
    const g = registryGuard(leaf, { backupDir: work });
    set(leaf, "C:\\x.json");
    check("verify says so while the key the run wrote is still there", g.verify().ok === false);
    g.restore();
    check("and says ok after the restore", g.verify().ok === true);
  }
  cleanAll();

  // 6. it refuses a key that is not one of ours: the guard only ever deletes dev.deskhand.engine under a NativeMessagingHosts key
  {
    let refused = 0;
    for (const k of ["HKCU\\Software\\Google\\Chrome", "HKCU\\Software\\Chromium\\NativeMessagingHosts", "HKLM\\Software\\Chromium\\NativeMessagingHosts\\dev.deskhand.engine", "HKCU\\Software\\Chromium\\NativeMessagingHosts\\com.other.host"]) {
      try { registryGuard(k, { backupDir: work }); } catch { refused++; }
    }
    check("it refuses any key but <something in HKCU>\\NativeMessagingHosts\\dev.deskhand.engine", refused === 4, `refused ${refused} of 4`);
  }
} finally {
  cleanAll();
  rmSync(work, { recursive: true, force: true });
  check("the throwaway test keys are gone", !exists(root));
}
console.log(bad ? `${bad} check(s) failed` : "all checks passed");
process.exit(bad ? 1 : 0);
