// Two safety properties of the Windows Firefox run (firefox.mjs), proved against the REAL registry key it writes, with no Firefox at all:
//   1. a start that fails after the key is armed (the "browser" is node.exe, which exits at once, so the BiDi endpoint never comes up) leaves the
//      key exactly as it was: byte for byte (`reg export`), and nothing of the run left in the temp folder;
//   2. a run that is killed hard while the key is armed (taskkill /F: no handler of any kind can run) leaves it pointing into its own work
//      directory, and the next run puts the person's value back before it writes anything, and says so.
// The key is the one MOZILLA_KEY (the person's, if they have one: it is exported first and checked at the end; this check puts it back by
// itself if anything above failed to). Nothing else in the registry is written. Needs a built deskhand (cargo build -p deskhand-cli, or
// DESKHAND_BIN). Run one at a time, and not while a Firefox the person uses is running: the key points at this run's manifest for a few seconds.
//   node extension/test/firefox-cleanup-check.mjs      (exit 0 passed, 1 failed, 77 skipped: not Windows or no build)
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MOZILLA_KEY, WORK_PREFIX } from "./firefox-home.mjs";
import { backupIsSafe, defaultValue, keyExists } from "./e2e/lib/registry.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const SKIP = 77;
if (process.platform !== "win32") { console.log(`skipped: the registry is Windows only (this is ${process.platform})`); process.exit(SKIP); }
const deskhand = process.env.DESKHAND_BIN || join(root, "target/debug/deskhand.exe");
if (!existsSync(deskhand)) { console.log(`skipped: no ${deskhand} (cargo build -p deskhand-cli, or set DESKHAND_BIN)`); process.exit(process.env.DESKHAND_REQUIRE_FIREFOX === "1" ? 1 : SKIP); }

let bad = 0;
const check = (title, ok, note = "") => { console.log(`${ok ? "PASS" : "FAIL"} ${title}${ok ? "" : "  " + note}`); if (!ok) bad++; };
const reg = (...a) => spawnSync("reg", a, { encoding: "utf8", windowsHide: true });
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const scratch = mkdtempSync(join(tmpdir(), "dhffchk-"));
const exportKey = (name) => { const f = join(scratch, name); return reg("export", MOZILLA_KEY, f, "/y").status === 0 ? readFileSync(f) : null; };

// what the person's key is now: the reference for every check, and what this check puts back if a check above failed to
const original = exportKey("original.reg");
const originalValue = defaultValue(MOZILLA_KEY);
console.log(`before: ${MOZILLA_KEY} ${original ? `exists = ${originalValue}` : "does not exist"}`);
const sameAsOriginal = () => { const now = exportKey("now.reg"); return original ? !!now && now.equals(original) : now === null; };

// a private temp folder: only this check's runs put their work directories (dhff-*) there, so a leftover cannot be mistaken
const tmp = join(scratch, "tmp");
mkdirSync(tmp);
const env = { ...process.env, TEMP: tmp, TMP: tmp, TMPDIR: tmp, DESKHAND_BIN: deskhand };
const run = (args) => spawnSync(process.execPath, [join(here, "firefox.mjs"), ...args], { encoding: "utf8", env, timeout: 120_000, windowsHide: true });
const workDirs = () => readdirSync(tmp).filter((f) => f.startsWith(WORK_PREFIX));

try {
  // 1. a failed start, after the key was armed
  {
    const r = run([process.execPath]); // node.exe as the browser: `node --headless` exits at once
    const out = r.stdout + r.stderr;
    check("a start that fails after the key is armed exits 1 and says why", r.status === 1 && /BiDi endpoint did not come up/.test(out), `status ${r.status}\n${out.slice(-500)}`);
    check("the run armed the key (so the restore is a real one) and reported it back as it was", /armed: /.test(out) && /registry: ok/.test(out), out.slice(-500));
    check("the key is exactly as it was before (export identical)", sameAsOriginal());
    check("no work directory of the run is left", workDirs().length === 0, workDirs().join(", "));
  }

  // 2. a run killed hard while the key is armed
  {
    const code = `
      const home = await import(process.env.DH_HOME_MJS);
      const { mkdtempSync, mkdirSync } = await import("node:fs"); const { join } = await import("node:path"); const { tmpdir } = await import("node:os");
      const work = mkdtempSync(join(tmpdir(), home.WORK_PREFIX));
      const plan = home.planHome({ platform: "win32", work, home: home.realHome(), env: process.env });
      for (const d of plan.makeDirs) mkdirSync(d, { recursive: true });
      const envs = home.processEnvs(plan, { bridge: join(work, "b.sock") });
      const done = home.installManifests(plan, { deskhand: process.env.DESKHAND_BIN, hostDir: join(work, "host"), env: envs.install, log: console.log });
      done.arm();
      console.log("ARMED " + work);
      setInterval(() => {}, 1000);`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], { env: { ...env, DH_HOME_MJS: pathToFileURL(join(here, "firefox-home.mjs")).href }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let out = "";
    child.stdout.on("data", (d) => { out += d; }); child.stderr.on("data", (d) => { out += d; });
    for (let i = 0; i < 150 && !/ARMED /.test(out) && child.exitCode === null; i++) await delay(200);
    const deadWork = /ARMED (.*)/.exec(out)?.[1]?.trim();
    check("(a run is up, with the key armed)", !!deadWork && defaultValue(MOZILLA_KEY)?.toLowerCase().startsWith(join(deadWork, "home").toLowerCase()), `${out.slice(-400)} / ${defaultValue(MOZILLA_KEY)}`);
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
    await delay(500);
    check("(killed hard) the key is left pointing into the dead run's work directory: nothing could clean up", !!deadWork && defaultValue(MOZILLA_KEY)?.toLowerCase().startsWith(deadWork.toLowerCase()) && existsSync(deadWork), String(defaultValue(MOZILLA_KEY)));
    const r = run([process.execPath]); // the next run: recovers first, then fails its start the same way as above
    const next = r.stdout + r.stderr;
    check("the next run recovers it before it writes anything, and says so", /recovered after a killed earlier run/.test(next), next.slice(0, 600));
    check("the key is exactly as it was before the killed run (export identical to the original)", sameAsOriginal());
    check("the dead run's work directory is gone", !!deadWork && !existsSync(deadWork), String(deadWork));
    check("and no work directory is left at all", workDirs().length === 0, workDirs().join(", "));
  }
} finally {
  // the safety net: whatever happened above, the key ends as it was found
  if (!sameAsOriginal()) {
    console.log("the key is not as it was found: this check puts it back");
    if (original && backupIsSafe(original, MOZILLA_KEY)) {
      writeFileSync(join(scratch, "put-back.reg"), original);
      reg("delete", MOZILLA_KEY, "/f"); reg("import", join(scratch, "put-back.reg"));
    } else if (!original && keyExists(MOZILLA_KEY)) reg("delete", MOZILLA_KEY, "/f");
  }
  const ok = sameAsOriginal();
  check("and the key is as it was found when this check ends", ok);
  console.log(`after: ${MOZILLA_KEY} ${keyExists(MOZILLA_KEY) ? `= ${defaultValue(MOZILLA_KEY)}` : "does not exist"}`);
  if (ok) rmSync(scratch, { recursive: true, force: true }); else console.log(`kept ${scratch} (it holds the export of the original)`);
}
console.log(bad ? `${bad} check(s) failed` : "all checks passed");
process.exit(bad ? 1 : 0);
