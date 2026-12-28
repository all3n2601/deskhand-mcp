// The Windows side of the Firefox end-to-end test (firefox.mjs), with no browser, no daemon and no real registry. Firefox on Windows finds
// a native-messaging host only through the registry, so a run has to write exactly one value, the default value of
//     HKCU\Software\Mozilla\NativeMessagingHosts\dev.deskhand.engine        (the path of a manifest in the run's own throwaway folder)
// and put back what was there. This checks the code that decides that (firefox-home.mjs: planHome, assertRegistryKey, installManifests) and the
// guard it uses (e2e/lib/registry.mjs, the one the Chromium run uses too), against an in-memory `reg` (e2e/lib/fake-reg.mjs): it runs on every
// OS and touches nothing. The same properties against the real key are firefox-cleanup-check.mjs (Windows only).
//   node extension/test/firefox-windows.mjs   -> exit 0 pass, 1 fail
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MANIFEST, MOZILLA_KEY, WORK_PREFIX, planHome, assertRegistryKey, assertRegistryValue, assertWritable, installManifests, manifestDirsFor, isInside, resolveReal } from "./firefox-home.mjs";
import { registryGuard, recoverLeftover } from "./e2e/lib/registry.mjs";
import { fakeRegistry } from "./e2e/lib/fake-reg.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const PARENT = MOZILLA_KEY.slice(0, MOZILLA_KEY.lastIndexOf("\\"));
const ORIGINAL = "C:\\Users\\someone\\AppData\\Local\\Temp\\dh-bro-install-15332\\dev.deskhand.engine.json"; // a leftover of the person's, as found on the first machine

export async function run() {
  let bad = 0;
  const check = (n, ok, extra = "") => { console.log(`${ok ? "ok  " : "FAIL"} ${n}${ok ? "" : "  " + extra}`); if (!ok) bad++; };
  const throws = (f, re) => { try { f(); return false; } catch (e) { return re.test(e.message); } };

  // a pretend real home; the temp folder is inside it, as it is on Windows (%TEMP% is under the profile)
  const t = resolveReal(mkdtempSync(join(tmpdir(), "dhffwin-")));
  const home = join(t, "RealHome");
  const tmpRoot = join(home, "AppData", "Local", "Temp");
  mkdirSync(tmpRoot, { recursive: true });
  let n = 0;
  const newWork = (prefix = WORK_PREFIX) => { const w = join(tmpRoot, `${prefix}${String(++n).padStart(6, "0")}`); mkdirSync(w, { recursive: true }); return w; };
  const plan = (work, extra = {}) => planHome({ platform: "win32", work, home, env: { PATH: "x" }, ...extra });
  const same = (a, b) => resolve(a).toLowerCase() === resolve(b).toLowerCase();

  // what `deskhand browser install --browser firefox` does on Windows: copies the host, writes the manifest in --dir, AND writes the registry value itself
  const fakeDeskhand = (fake, { fail = false } = {}) => {
    const runs = [];
    const fn = (cmd, args, opts) => {
      runs.push({ cmd, args, env: opts?.env });
      if (fail) return { status: 1, stdout: "", stderr: "boom" };
      const dir = args[args.indexOf("--dir") + 1];
      mkdirSync(dir, { recursive: true }); mkdirSync(args[args.indexOf("--host-dir") + 1], { recursive: true });
      const file = join(dir, MANIFEST);
      writeFileSync(file, "{}\n");
      fake.reg("add", MOZILLA_KEY, "/ve", "/t", "REG_SZ", "/d", file, "/f");
      return { status: 0, stdout: `wrote ${file}`, stderr: "" };
    };
    fn.runs = runs;
    return fn;
  };
  const touched = (fake) => fake.calls.filter((c) => ["add", "delete", "export"].includes(c[0])).map((c) => c[1]);
  const only = (fake, allowed) => touched(fake).every((k) => allowed.some((a) => a.toLowerCase() === k.toLowerCase()));

  // ---- 1. the plan ----
  check("windows: the plan's manifest directory is the one manifestDirsFor gives, inside the throwaway HOME", (() => {
    const w = newWork(); const p = plan(w);
    return p.manifestDirs.length === 1 && same(p.manifestDirs[0], manifestDirsFor("win32", p.home)[0]) && isInside(p.manifestDirs[0], p.home) && isInside(p.home, w);
  })());
  const w0 = newWork(); const p0 = plan(w0);
  check("windows: a temp folder inside the real home is fine (nothing reads a home directory: the browser reads one registry key)", p0.real === false && p0.fold === true);
  check("windows: the plan names exactly one registry key, the Mozilla one, and a manifest of its own for it to point at", p0.registry?.key === MOZILLA_KEY && same(p0.registry.manifest, join(p0.manifestDirs[0], MANIFEST)) && isInside(p0.registry.manifest, w0), JSON.stringify(p0.registry));
  check("windows: the key is HKCU\\Software\\Mozilla\\NativeMessagingHosts\\dev.deskhand.engine", MOZILLA_KEY === "HKCU\\Software\\Mozilla\\NativeMessagingHosts\\dev.deskhand.engine");
  check("windows: every process of the run is told a throwaway HOME, USERPROFILE, APPDATA and LOCALAPPDATA", ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"].every((k) => p0.env[k] && isInside(p0.env[k], p0.home)) && p0.env.PATH === "x", JSON.stringify(p0.env));
  check("windows: --i-know-real-home does not apply (there is no home directory to use: it is refused, not ignored)", throws(() => plan(newWork(), { useRealHome: true }), /Windows/));
  check("windows: a work directory inside the person's own Mozilla profile folders is refused", ["Roaming", "Local"].every((d) => throws(() => plan(join(home, "AppData", d, "Mozilla", "x")), /refusing/)));
  check("windows: a relative work directory is refused", throws(() => plan("rel/w"), /absolute/));
  check("windows: assertWritable allows the plan's directory and nothing else", !throws(() => assertWritable(p0, p0.manifestDirs[0]), /./) && throws(() => assertWritable(p0, join(home, "AppData", "Roaming", "Mozilla", "NativeMessagingHosts")), /refusing/) && throws(() => assertWritable(p0, tmpRoot), /refusing/));

  // ---- 2. the one key, and nothing else under HKCU\Software\Mozilla ----
  check("the Mozilla key is accepted, in any letter case", !throws(() => assertRegistryKey(MOZILLA_KEY), /./) && !throws(() => assertRegistryKey(MOZILLA_KEY.toUpperCase()), /./));
  const others = [
    "HKCU\\Software\\Mozilla", "HKCU\\Software\\Mozilla\\Firefox", "HKCU\\Software\\Mozilla\\Firefox\\Launcher", "HKCU\\Software\\Mozilla\\NativeMessagingHosts",
    "HKCU\\Software\\Mozilla\\NativeMessagingHosts\\other.host", "HKCU\\Software\\Mozilla\\NativeMessagingHosts\\dev.deskhand.engine\\sub", MOZILLA_KEY + "\\",
    "HKCU\\Software\\Mozilla\\Zen\\NativeMessagingHosts\\dev.deskhand.engine", "HKCU\\Software\\Mozilla\\Zen Browser\\NativeMessagingHosts\\dev.deskhand.engine",
    "HKLM\\Software\\Mozilla\\NativeMessagingHosts\\dev.deskhand.engine", "HKLM\\SOFTWARE\\WOW6432Node\\Mozilla\\NativeMessagingHosts\\dev.deskhand.engine",
    "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\dev.deskhand.engine", "HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\dev.deskhand.engine",
    "HKCU\\Software\\Chromium\\NativeMessagingHosts\\dev.deskhand.engine", "HKEY_CURRENT_USER\\Software\\Mozilla\\Firefox", "", "HKCU",
  ];
  check("every other key is refused (other Mozilla names, Zen, HKLM, Chrome, Edge, Chromium, a subkey, a trailing backslash)", others.every((k) => throws(() => assertRegistryKey(k), /refusing/)), others.filter((k) => !throws(() => assertRegistryKey(k), /refusing/)).join(" | "));
  const guardRefuses = (k) => { try { registryGuard(k, { backupDir: w0, reg: fakeRegistry().reg, staleMarker: null }); return false; } catch { return true; } };
  check("the guard has a shape check of its own: it refuses HKLM, another host's name, the parent and a subkey", ["HKLM\\Software\\Mozilla\\NativeMessagingHosts\\dev.deskhand.engine", "HKCU\\Software\\Mozilla\\NativeMessagingHosts\\com.other.host", PARENT, MOZILLA_KEY + "\\sub", "HKCU\\Software\\Mozilla"].every(guardRefuses));
  const manifestOk = join(p0.manifestDirs[0], MANIFEST);
  check("the value must be the plan's own manifest, inside the work directory", !throws(() => assertRegistryValue(p0, manifestOk), /./));
  const badValues = [join(home, "AppData", "Roaming", "Mozilla", "NativeMessagingHosts", MANIFEST), join(tmpRoot, MANIFEST), join(p0.manifestDirs[0], "other.json"), join(p0.manifestDirs[0], "..", "..", "..", MANIFEST), "dev.deskhand.engine.json", `${manifestOk}" /f`, ORIGINAL, ""];
  check("any other value is refused (a path elsewhere, another file, a relative one, a quote, the old leftover)", badValues.every((v) => throws(() => assertRegistryValue(p0, v), /refusing/)), badValues.filter((v) => !throws(() => assertRegistryValue(p0, v), /refusing/)).join(" | "));

  // ---- 3. installing: write once, park at once, arm just before the browser, restore exactly ----
  for (const [label, originalValue] of [["a key the person already had (a leftover from before)", ORIGINAL], ["no key at all", null]]) {
    const fake = fakeRegistry({ [PARENT]: null, ...(originalValue ? { [MOZILLA_KEY]: originalValue } : {}) });
    const w = newWork(); const p = plan(w);
    const deskhand = fakeDeskhand(fake);
    const before = fake.dump();
    const done = installManifests(p, { deskhand: "deskhand", hostDir: join(w, "host"), env: { E: "1" }, reg: fake.reg, run: deskhand });
    check(`${label}: deskhand browser install ran once, for firefox, into the plan's directory, with the plan's environment`, deskhand.runs.length === 1 && deskhand.runs[0].args.slice(0, 4).join(" ") === "browser install --browser firefox" && same(deskhand.runs[0].args[deskhand.runs[0].args.indexOf("--dir") + 1], p.manifestDirs[0]) && deskhand.runs[0].env?.E === "1", JSON.stringify(deskhand.runs));
    check(`${label}: the manifest is in the throwaway directory`, existsSync(join(p.manifestDirs[0], MANIFEST)));
    check(`${label}: straight after the install the registry is as it was (the install's own write is parked, not left in place)`, JSON.stringify(fake.dump()) === JSON.stringify(before), fake.dump().join(" | "));
    check(`${label}: nothing is armed yet, so a browser started now would not see this run's key`, fake.value(MOZILLA_KEY) === originalValue);
    done.arm();
    check(`${label}: arm() points the key at the plan's manifest (the only value set)`, same(fake.value(MOZILLA_KEY) ?? "", p.registry.manifest), String(fake.value(MOZILLA_KEY)));
    const r = done.cleanup();
    check(`${label}: cleanup() puts it back exactly`, fake.value(MOZILLA_KEY) === originalValue && JSON.stringify(fake.dump()) === JSON.stringify(before) && r?.ok !== false, fake.dump().join(" | "));
    check(`${label}: a second cleanup() is harmless`, (done.cleanup(), JSON.stringify(fake.dump()) === JSON.stringify(before)));
    check(`${label}: every write, delete and export named the one key`, only(fake, [MOZILLA_KEY]), touched(fake).join(" | "));
    check(`${label}: every read was of the key or of the two keys above it (to know whether the write made them)`, fake.calls.filter((c) => c[0] === "query").every((c) => [MOZILLA_KEY, PARENT, "HKCU\\Software\\Mozilla"].some((k) => k.toLowerCase() === c[1].toLowerCase())));
    check(`${label}: HKLM and every other browser's key were never named`, fake.calls.flat().every((a) => !/HKLM|Google|Chrome|Edge|Chromium|Zen/i.test(String(a))));
  }
  {
    // the person's key, with a second value on it and a subkey: restored byte for byte, not just its default value
    const fake = fakeRegistry({ [MOZILLA_KEY]: ORIGINAL, [MOZILLA_KEY + "\\child"]: "kept" });
    fake.set(MOZILLA_KEY, "extra", "Other");
    const before = fake.dump(); const w = newWork(); const p = plan(w);
    const done = installManifests(p, { deskhand: "d", hostDir: join(w, "host"), env: {}, reg: fake.reg, run: fakeDeskhand(fake) });
    done.arm(); fake.set(MOZILLA_KEY, "overwritten", "Other"); done.cleanup();
    check("a key with another value and a subkey comes back byte for byte", JSON.stringify(fake.dump()) === JSON.stringify(before), fake.dump().join(" | "));
  }
  {
    // a key that was missing, with none of its parents: the write makes them, the restore removes exactly those, and only when they are empty
    const fake = fakeRegistry({});
    const before = fake.dump(); const w = newWork(); const p = plan(w);
    const done = installManifests(p, { deskhand: "d", hostDir: join(w, "host"), env: {}, reg: fake.reg, run: fakeDeskhand(fake) });
    done.arm(); done.cleanup();
    check("no Mozilla key at all before: none after (the parents the write made are removed, nothing else)", JSON.stringify(fake.dump()) === JSON.stringify(before) && only(fake, [MOZILLA_KEY, PARENT, "HKCU\\Software\\Mozilla"]), fake.dump().join(" | ") + " / " + touched(fake).join(" | "));
  }
  {
    const fake = fakeRegistry({ [PARENT]: null, [PARENT + "\\com.someone.else"]: "C:\\theirs.json", "HKCU\\Software\\Mozilla\\Firefox": null });
    const before = fake.dump(); const w = newWork(); const p = plan(w);
    const done = installManifests(p, { deskhand: "d", hostDir: join(w, "host"), env: {}, reg: fake.reg, run: fakeDeskhand(fake) });
    done.arm(); done.cleanup();
    check("another host's key, and Mozilla's own Firefox key, next to it are not touched", JSON.stringify(fake.dump()) === JSON.stringify(before) && only(fake, [MOZILLA_KEY]), touched(fake).join(" | "));
  }
  {
    // a failed install: the error is raised and the key is as it was
    const fake = fakeRegistry({ [MOZILLA_KEY]: ORIGINAL }); const before = fake.dump(); const w = newWork(); const p = plan(w);
    check("a failed `deskhand browser install` is an error, and the key is as it was", throws(() => installManifests(p, { deskhand: "d", hostDir: join(w, "host"), env: {}, reg: fake.reg, run: fakeDeskhand(fake, { fail: true }) }), /cannot install/) && JSON.stringify(fake.dump()) === JSON.stringify(before));
  }
  {
    // a install that wrote the key and then failed: still put back
    const fake = fakeRegistry({ [MOZILLA_KEY]: ORIGINAL }); const before = fake.dump(); const w = newWork(); const p = plan(w);
    const half = (cmd, args) => { fake.reg("add", MOZILLA_KEY, "/ve", "/t", "REG_SZ", "/d", join(w, "x.json"), "/f"); return { status: 1, stdout: "", stderr: "late failure" }; };
    check("an install that wrote the key and then failed leaves it as it was", throws(() => installManifests(p, { deskhand: "d", hostDir: join(w, "host"), env: {}, reg: fake.reg, run: half }), /cannot install/) && JSON.stringify(fake.dump()) === JSON.stringify(before), fake.dump().join(" | "));
  }
  {
    // a tampered plan is refused before anything is written
    const fake = fakeRegistry({ [MOZILLA_KEY]: ORIGINAL }); const before = fake.dump(); const w = newWork(); const p = plan(w); const d = fakeDeskhand(fake);
    const wrongKey = { ...p, registry: { ...p.registry, key: "HKCU\\Software\\Mozilla\\Firefox" } };
    check("a plan whose key is another one is refused before deskhand or the registry is touched", throws(() => installManifests(wrongKey, { deskhand: "d", hostDir: join(w, "host"), env: {}, reg: fake.reg, run: d }), /refusing/) && d.runs.length === 0 && touched(fake).length === 0);
    const done = installManifests(p, { deskhand: "d", hostDir: join(w, "host"), env: {}, reg: fake.reg, run: d });
    p.registry.manifest = join(tmpRoot, "elsewhere", MANIFEST);
    const callsBefore = fake.calls.length;
    check("arm() refuses a value outside the work directory and writes nothing", throws(() => done.arm(), /refusing/) && fake.calls.length === callsBefore && fake.value(MOZILLA_KEY) === ORIGINAL);
    p.registry.manifest = join(p.manifestDirs[0], MANIFEST); p.registry.key = "HKLM\\Software\\Mozilla\\NativeMessagingHosts\\dev.deskhand.engine";
    check("arm() refuses another key too", throws(() => done.arm(), /refusing/) && JSON.stringify(fake.dump()) === JSON.stringify(before));
  }
  {
    // the order firefox.mjs relies on: restoring after a process exit hook and a cleanup, in either order, ends in the same place
    const fake = fakeRegistry({ [MOZILLA_KEY]: ORIGINAL }); const before = fake.dump(); const w = newWork(); const p = plan(w);
    const done = installManifests(p, { deskhand: "d", hostDir: join(w, "host"), env: {}, reg: fake.reg, run: fakeDeskhand(fake) });
    done.arm(); done.cleanup(); rmSync(w, { recursive: true, force: true }); done.cleanup();
    check("a second cleanup after the work directory (and the backup in it) is gone leaves the restored key alone", JSON.stringify(fake.dump()) === JSON.stringify(before));
    const again = installManifests(plan(newWork()), { deskhand: "d", hostDir: join(w, "host"), env: {}, reg: fake.reg, run: fakeDeskhand(fake) });
    again.arm(); again.cleanup();
    check("and a later run, in the same process, starts and ends from the restored state", JSON.stringify(fake.dump()) === JSON.stringify(before));
  }

  // ---- 4. a killed run: the key still points into its work directory; the next run puts it back ----
  const killedRun = (originalValue, { keepRecord = true } = {}) => {
    const fake = fakeRegistry({ [PARENT]: null, ...(originalValue ? { [MOZILLA_KEY]: originalValue } : {}) });
    const before = fake.dump(); const w = newWork(); const p = plan(w);
    const done = installManifests(p, { deskhand: "d", hostDir: join(w, "host"), env: {}, reg: fake.reg, run: fakeDeskhand(fake) });
    done.arm(); // ...and the process is killed here: no cleanup, no exit handler, the work directory stays
    if (!keepRecord) rmSync(join(w, "registry-guard.json"), { force: true });
    return { fake, before, w, p };
  };
  {
    const k = killedRun(ORIGINAL);
    check("(a killed run left the key pointing into its own work directory)", same(dirname(k.fake.value(MOZILLA_KEY)), k.p.manifestDirs[0]) && existsSync(k.w));
    const r = recoverLeftover(MOZILLA_KEY, { prefix: WORK_PREFIX, tmpRoot, reg: k.fake.reg });
    check("recovery puts the person's original value back exactly", r.found && r.ok && JSON.stringify(k.fake.dump()) === JSON.stringify(k.before), JSON.stringify(r) + " " + k.fake.dump().join(" | "));
    check("and removes the dead run's work directory (it holds a private socket path and a copy of the host)", !existsSync(k.w));
    check("recovery wrote only that key", only(k.fake, [MOZILLA_KEY]));
    const nothing = recoverLeftover(MOZILLA_KEY, { prefix: WORK_PREFIX, tmpRoot, reg: k.fake.reg });
    check("a second recovery finds nothing to do", nothing.found === false);
  }
  {
    const k = killedRun(null);
    const r = recoverLeftover(MOZILLA_KEY, { prefix: WORK_PREFIX, tmpRoot, reg: k.fake.reg });
    check("a killed run that started with no key: recovery removes the key (and what the write made), as it was", r.ok && JSON.stringify(k.fake.dump()) === JSON.stringify(k.before), JSON.stringify(r) + " " + k.fake.dump().join(" | "));
  }
  {
    const k = killedRun(ORIGINAL, { keepRecord: false });
    const armed = k.fake.value(MOZILLA_KEY);
    const r = recoverLeftover(MOZILLA_KEY, { prefix: WORK_PREFIX, tmpRoot, reg: k.fake.reg });
    check("a leftover whose record is gone is reported, and the key and the folder are left alone (never guessed, never deleted)", r.found && r.ok === false && k.fake.value(MOZILLA_KEY) === armed && existsSync(k.w) && touched(k.fake).length === touched(k.fake).filter((x) => x === MOZILLA_KEY).length, JSON.stringify(r));
  }
  {
    const k = killedRun(ORIGINAL);
    const evil = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("Windows Registry Editor Version 5.00\r\n\r\n[HKEY_CURRENT_USER\\Software\\Mozilla\\Firefox]\r\n@=\"x\"\r\n\r\n", "utf16le")]);
    writeFileSync(join(k.w, "registry-backup.reg"), evil);
    const armed = k.fake.value(MOZILLA_KEY); const names = k.fake.dump().join("|");
    const imports = () => k.fake.calls.filter((c) => c[0] === "import").length;
    const i0 = imports();
    const r = recoverLeftover(MOZILLA_KEY, { prefix: WORK_PREFIX, tmpRoot, reg: k.fake.reg });
    check("a backup file that names another key is refused: nothing imported", r.found && r.ok === false && /refus/.test(r.detail) && imports() === i0 && k.fake.dump().join("|") === names && k.fake.value(MOZILLA_KEY) === armed, JSON.stringify(r));
    writeFileSync(join(k.w, "registry-backup.reg"), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("Windows Registry Editor Version 5.00\r\n\r\n[-HKEY_CURRENT_USER\\Software\\Mozilla\\Firefox]\r\n", "utf16le")]));
    check("...and so is one that deletes a key", recoverLeftover(MOZILLA_KEY, { prefix: WORK_PREFIX, tmpRoot, reg: k.fake.reg }).ok === false && imports() === i0);
  }
  {
    // a value that points into a folder of that name that is not directly in the temp folder is not a leftover of ours: it is left alone
    const fake = fakeRegistry({ [MOZILLA_KEY]: "C:\\somewhere\\else\\dhff-abcdef\\home\\NativeMessagingHosts\\" + MANIFEST });
    const r = recoverLeftover(MOZILLA_KEY, { prefix: WORK_PREFIX, tmpRoot, reg: fake.reg });
    check("a dhff- folder outside the temp folder is not trusted: reported, nothing deleted or imported", r.found && r.ok === false && touched(fake).length === 0 && !fake.calls.some((c) => c[0] === "import"), JSON.stringify(r));
    const fake2 = fakeRegistry({ [MOZILLA_KEY]: ORIGINAL });
    check("the person's own old leftover (a folder that is not one of this test's) is not a leftover of a killed run", recoverLeftover(MOZILLA_KEY, { prefix: WORK_PREFIX, tmpRoot, reg: fake2.reg }).found === false && touched(fake2).length === 0);
    check("no key at all: nothing to recover", recoverLeftover(MOZILLA_KEY, { prefix: WORK_PREFIX, tmpRoot, reg: fakeRegistry({}).reg }).found === false);
    check("recovery itself refuses any other key", throws(() => recoverLeftover("HKCU\\Software\\Mozilla\\Firefox", { prefix: WORK_PREFIX, tmpRoot, reg: fake.reg }), /refusing/));
  }
  {
    // the next run does it by itself, before it writes anything
    const k = killedRun(ORIGINAL);
    const w = newWork(); const p = plan(w);
    const done = installManifests(p, { deskhand: "d", hostDir: join(w, "host"), env: {}, reg: k.fake.reg, run: fakeDeskhand(k.fake) });
    check("a run that starts over a killed run's leftover recovers it first, and records what it found", done.recovered?.ok === true && JSON.stringify(k.fake.dump()) === JSON.stringify(k.before) && !existsSync(k.w), JSON.stringify(done.recovered));
    done.arm(); done.cleanup();
    check("...and ends with the key as the person had it", JSON.stringify(k.fake.dump()) === JSON.stringify(k.before));
    const k2 = killedRun(ORIGINAL, { keepRecord: false });
    const w2 = newWork(); const p2 = plan(w2); const d2 = fakeDeskhand(k2.fake);
    check("a leftover that cannot be recovered stops the run before anything is written", throws(() => installManifests(p2, { deskhand: "d", hostDir: join(w2, "host"), env: {}, reg: k2.fake.reg, run: d2 }), /cannot recover/) && d2.runs.length === 0);
  }

  // ---- 5. the guard itself: a backup the process holds is not trusted from disk ----
  {
    const fake = fakeRegistry({ [MOZILLA_KEY]: ORIGINAL }); const before = fake.dump(); const w = newWork();
    const g = registryGuard(MOZILLA_KEY, { backupDir: w, reg: fake.reg, staleMarker: null });
    g.arm(join(w, "m.json"));
    writeFileSync(g.backupFile, "garbage that is not a registry file");
    const r = g.restore();
    check("restore uses the backup the guard holds in memory: a file changed on disk in the meantime does not matter", r.ok && JSON.stringify(fake.dump()) === JSON.stringify(before), JSON.stringify(r));
    check("the guard writes a record (key, whether it existed) next to the backup, for the next run to find", JSON.parse(readFileSync(join(w, "registry-guard.json"), "utf8")).existedBefore === true);
    const g2 = registryGuard(MOZILLA_KEY, { backupDir: newWork(), reg: fake.reg, staleMarker: null });
    check("a value that merely contains dhe2e- is not a leftover when the guard is told there is no marker", g2.stale === false && g2.existedBefore === true);
  }
  {
    const fake = fakeRegistry({}); const w = newWork();
    const g = registryGuard(MOZILLA_KEY, { backupDir: w, reg: fake.reg, staleMarker: null });
    check("arm() refuses a value that is not an absolute path", throws(() => g.arm("relative.json"), /refusing/) && throws(() => g.arm('C:\\x"y.json'), /refusing/) && !fake.exists(MOZILLA_KEY));
  }

  // ---- 6. firefox.mjs itself takes all of it from firefox-home.mjs and the shared helpers ----
  const src = readFileSync(resolve(here, "firefox.mjs"), "utf8");
  check("(source) firefox.mjs no longer skips Windows", !/os !== "darwin" && os !== "linux"\) skip/.test(src) && /win32/.test(src));
  check("(source) it kills a process tree and finds host processes through e2e/lib/procs.mjs, not pgrep / process.kill(-pid) / SIGSTOP", /procs\.mjs/.test(src) && !/spawnSync\("pgrep"/.test(src) && !/process\.kill\(-browser\.pid/.test(src) && !/"SIGSTOP"/.test(src));
  check("(source) it never writes the registry itself (no reg add / reg delete / winreg in firefox.mjs)", !/\breg(\.exe)?["'`, ]+(add|delete|import)/i.test(src) && !/Registry\.(Set|Remove)/i.test(src) && !/HKCU|HKLM/.test(src));
  const arm = src.indexOf(".arm()"), start = src.indexOf("spawn(browserPath");
  check("(source) the key is armed after everything else is ready and just before the browser is started", arm > 0 && start > 0 && arm < start && start - arm < 400, `arm at ${arm}, spawn at ${start}`);
  check("(source) the registry is restored on every way out: the cleanup list, a signal, and the process's own exit", /done\.cleanup/.test(src) && /process\.once\("exit"/.test(src));
  check("(source) the work directory is kept when the registry could not be restored (its backup is in it)", /REGISTRY NOT RESTORED/.test(src));
  const homeSrc = readFileSync(resolve(here, "firefox-home.mjs"), "utf8");
  check("(source) firefox-home.mjs reuses e2e/lib/registry.mjs for the guard", /e2e\/lib\/registry\.mjs/.test(homeSrc) && !/spawnSync\("reg"/.test(homeSrc));

  rmSync(t, { recursive: true, force: true });
  return bad;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exit((await run()) ? 1 : 0);
