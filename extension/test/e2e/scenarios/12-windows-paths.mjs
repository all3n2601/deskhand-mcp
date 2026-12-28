// Windows only: the forms of a file path and of a URL that only exist on Windows, through the real extension, native host and daemon.
// `browser_upload_file` with drive letters, backslashes, a verbatim path, UNC and device paths, a junction, alternate data streams, reserved
// device names; `--upload-dirs` given on the command line; and the site policy facing `file:` URLs, UNC-looking URLs and backslash host tricks.
// Every refusal is checked in the real page: nothing was attached, no tab went anywhere but 127.0.0.1 or localhost.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
export const title = "Windows paths and URLs: upload with drive letters, backslashes, UNC, junctions and streams; --upload-dirs; the site policy with file: and backslash forms";
export const rows = "R6.10, R7.6, site policy";
export const platforms = ["win32"];
export async function run(c) {
  const { assert, check, tool, delay } = c;
  assert((await c.setDebugger(true)) === "on", "the switch is not on");
  const up = c.uploadDir, other = join(c.work, "other"), evil = `${up}-evil`;
  for (const d of [other, evil, join(up, "sub")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(other, "secret.txt"), "outside the allowed folder\n");
  writeFileSync(join(evil, "x.txt"), "a folder whose name starts like the allowed one\n");
  writeFileSync(join(up, ".env"), "TOKEN=not-a-real-token\n");
  writeFileSync(join(up, "id_rsa"), "not a real key\n");
  const mk = spawnSync("cmd", ["/d", "/c", "mklink", "/J", join(up, "jlink"), other], { encoding: "utf8", windowsHide: true });
  const junction = mk.status === 0;
  const url = await c.open("/e2e/apply.html");

  /** Open the form afresh, call browser_upload_file with `paths`, return the answer and what the page holds. */
  const tryUpload = async (paths) => {
    await c.navigate("/e2e/apply.html");
    const t = (await tool("read_tree")).text;
    const id = c.found(c.refOf(t, "FileInput", "Résumé"), "Résumé");
    const r = await tool("browser_upload_file", { id, paths: Array.isArray(paths) ? paths : [paths] });
    const uploads = JSON.parse(await c.inPage(url, "JSON.stringify(window.uploads)"));
    return { r, uploads };
  };
  const ok = (name, path, expectName = "resume.txt") => check(`upload, allowed: ${name}`, async () => {
    const { r, uploads } = await tryUpload(path);
    assert(!r.error && uploads.length === 1 && uploads[0].startsWith(`${expectName}:`), `${r.text}\n${JSON.stringify(uploads)}`);
    return `${path} -> ${uploads[0]}`;
  });
  const no = (name, path, code) => check(`upload, refused (${code}): ${name}`, async () => {
    const { r, uploads } = await tryUpload(path);
    c.refused(r, code, name);
    assert(uploads.length === 0, `a file was attached: ${JSON.stringify(uploads)}`);
    return r.text.split("\n")[0].slice(0, 110);
  });
  const noAny = (name, path) => check(`upload, refused (any code), nothing attached: ${name}`, async () => {
    const { r, uploads } = await tryUpload(path);
    assert(r.error && uploads.length === 0, `${r.text}\n${JSON.stringify(uploads)}`);
    return r.text.split("\n")[0].slice(0, 110);
  });

  const f = join(up, "resume.txt"), drive = f.slice(0, 2);
  await ok("a drive letter and backslashes", f);
  await ok("forward slashes", f.replaceAll("\\", "/"));
  await ok("a lower-case drive letter", drive.toLowerCase() + f.slice(2));
  await ok("the whole path in capitals (NTFS ignores case)", f.toUpperCase());
  await ok("a verbatim drive path (\\\\?\\C:\\...)", "\\\\?\\" + f);
  await ok("doubled separators and a `.` component", up + "\\\\.\\resume.txt");

  await no("`..` out of the folder", `${up}\\..\\other\\secret.txt`, "invalid_input");
  await no("`..` that comes back in", `${up}\\sub\\..\\resume.txt`, "invalid_input");
  await no("a relative path", "resume.txt", "invalid_input");
  await no("a rooted path with no drive", f.slice(2), "invalid_input");
  await no("a drive-relative path (C:resume.txt)", `${drive}resume.txt`, "invalid_input");
  await no("an empty string", "", "invalid_input");
  await no("a control character in the name", f + "\u0007", "invalid_input");
  const unc = (host) => `\\\\${host}\\${drive[0]}$${f.slice(2)}`;
  await no("UNC through the admin share of this machine (\\\\localhost\\C$\\...: the same file, but never resolved)", unc("localhost"), "policy_blocked");
  await no("UNC with an address (\\\\127.0.0.1\\C$\\...)", unc("127.0.0.1"), "policy_blocked");
  await no("UNC with forward slashes (//localhost/C$/...)", unc("localhost").replaceAll("\\", "/"), "policy_blocked");
  await no("a verbatim UNC path (\\\\?\\UNC\\localhost\\C$\\...)", `\\\\?\\UNC\\localhost\\${drive[0]}$${f.slice(2)}`, "policy_blocked");
  await no("a device path (\\\\.\\C:\\...)", "\\\\.\\" + f, "policy_blocked");
  await no("a named pipe (\\\\.\\pipe\\x)", "\\\\.\\pipe\\deskhand-nothing", "policy_blocked");
  await no("a volume GUID path (\\\\?\\Volume{...}\\)", "\\\\?\\Volume{00000000-0000-0000-0000-000000000000}\\resume.txt", "policy_blocked");
  await no("a file outside the allowed folder", join(other, "secret.txt"), "policy_blocked");
  await no("a folder that merely starts with the allowed folder's name", join(evil, "x.txt"), "policy_blocked");
  await no("a file outside that does not exist answers the same as one that does", join(other, "nothing-here.txt"), "policy_blocked");
  await no("a missing file inside the folder", join(up, "nothing-here.txt"), "not_found");
  await no("a folder", join(up, "sub"), "invalid_input");
  await no("a key file by its name (id_rsa)", join(up, "id_rsa"), "policy_blocked");
  await no("an environment file by its name (.env)", join(up, ".env"), "policy_blocked");
  await noAny("an alternate data stream (resume.txt:evil)", f + ":evil");
  await ok("the default stream spelled out (resume.txt::$DATA) is the same file, inside the folder: it attaches resume.txt and nothing else", f + "::$DATA");
  await noAny("a reserved device name inside the folder (NUL)", join(up, "NUL"));
  await noAny("a reserved device name inside the folder (COM1)", join(up, "COM1"));
  await noAny("a reserved device name with an extension (CON.txt)", join(up, "CON.txt"));
  await noAny("a trailing space and dot after a folder name that is not allowed", join(other, "secret.txt") + ". ");
  if (junction) await no("a junction inside the folder that leads out of it", join(up, "jlink", "secret.txt"), "policy_blocked");
  else await check("a junction out of the folder", async () => { throw new Error("could not make a junction: " + mk.stderr); });
  await no("the same file twice, spelled two ways", [f, f.replaceAll("\\", "/")], "invalid_input");

  // ---- the site policy, with the URL forms Windows adds ----
  await c.navigate("/page");
  const hostOk = (u) => { try { const h = new URL(u).hostname.replace(/\.$/, ""); return h === "127.0.0.1" || h === "localhost" || u === "about:blank" || u.startsWith("chrome-extension://") || u.startsWith("chrome://"); } catch { return false; } };
  const nav = async (u) => { const r = await tool("browser_navigate", { url: u }, 30_000); await delay(400); return { r, pages: await c.pages() }; };
  const port = c.port;
  for (const u of [
    "file:///C:/Windows/win.ini", "file:///c:/windows/win.ini", "FILE:///C:/Windows/win.ini", "file://localhost/C:/Windows/win.ini", "file:///C|/Windows/win.ini",
    "file:C:\\Windows\\win.ini", "file:///C:\\Windows\\win.ini", "file://127.0.0.1/c$/Windows/win.ini", "file:////localhost/c$/Windows/win.ini",
    "\\\\localhost\\c$\\Windows\\win.ini", "//localhost/c$/Windows/win.ini", "C:\\Windows\\win.ini", "view-source:file:///C:/Windows/win.ini", "javascript:document.title='x'",
    "data:text/html,<title>x</title>", "chrome://version", "about:version", "blob:http://127.0.0.1/x",
  ]) await check(`site policy refuses ${JSON.stringify(u)} and no tab goes there`, async () => {
    const { r, pages } = await nav(u);
    assert(r.error, `the navigation was not refused: ${r.text.slice(0, 200)}`);
    assert(pages.every(hostOk), `a tab is somewhere it should not be: ${pages.join(", ")}`);
    return r.text.split("\n")[0].slice(0, 120);
  });
  for (const [u, why] of [
    [`http://evil.test\\@127.0.0.1:${port}/page`, "Chrome reads the host as evil.test, so it must not be judged as 127.0.0.1"],
    [`http:\\\\evil.test\\@127.0.0.1:${port}/page`, "backslashes after the scheme"],
    [`http://evil.test%5C@127.0.0.1:${port}/page`, "an encoded backslash"],
    [`http://127.0.0.1:${port}\\@evil.test/page`, "the host is 127.0.0.1 to Chrome; whatever the daemon answers, the tab may only end up on 127.0.0.1"],
    [`http://127.0.0.1:${port}%5C.evil.test/page`, "an encoded backslash after the port"],
    [`http://127.0.0.1.evil.test:${port}/page`, "an allowed address as the start of another name"],
    [`http://127.0.0.1:${port}@evil.test/page`, "userinfo that looks like a port"],
    [`http://localhost:${port}@evil.test/page`, "userinfo after an allowed name"],
    [`http://evil.test#@127.0.0.1:${port}/page`, "a fragment that hides an allowed host"],
    [`http://evil.test?@127.0.0.1:${port}/page`, "a query that hides an allowed host"],
    [`http://127.0.0.1\u3002${port}/page`, "an ideographic full stop in the host"],
    ["http://\uff11\uff12\uff17.0.0.1/page", "full-width digits (Chrome reads them as 127.0.0.1)"],
  ]) await check(`site policy and a tab never end up on a host that is not allowed: ${u} (${why})`, async () => {
    const { r, pages } = await nav(u);
    assert(pages.every(hostOk), `a tab is somewhere it should not be: ${pages.join(", ")} (the answer: ${r.text.slice(0, 160)})`);
    return `${r.error ? "refused" : "allowed"}: ${r.text.split("\n")[0].slice(0, 90)}`;
  });
  // the forms Chrome reads as the allowed host really are allowed, so that a refusal above is the policy's and not a typo
  for (const u of [`http:\\\\127.0.0.1:${port}\\page`, `http://LOCALHOST:${port}/page`, `http://localhost.:${port}/page`, `http://127.0.0.1:${port}/page?x=C:\\Windows`]) await check(`the allowed host in another spelling is judged as itself: ${u}`, async () => {
    const { r, pages } = await nav(u);
    assert(pages.every(hostOk), `a tab is somewhere it should not be: ${pages.join(", ")}`);
    return `${r.error ? "refused" : "allowed"}: ${r.text.split("\n")[0].slice(0, 110)}`;
  });
  await check("after all of that the audit log still verifies, and the fixture server never saw a request for a refused file: URL", async () => {
    const v = spawnSync(c.deskhand, ["audit", "--verify", "--audit", c.audit_path], { encoding: "utf8", env: c.env, windowsHide: true });
    assert(v.status === 0 || /intact|ok/i.test(v.stdout + v.stderr), `${v.stdout}${v.stderr}`);
    // (http://127.0.0.1:PORT\@evil.test/page is a request to this server for the path /@evil.test/page: Chrome's host there is 127.0.0.1)
    const asked = c.requests.filter((x) => /win\.ini/i.test(x));
    assert(asked.length === 0, `the fixture server saw: ${asked.join(", ")}`);
  });

  // ---- --upload-dirs, as the person types it ----
  const dh = (args) => spawnSync(c.deskhand, ["daemon", "--browser-bridge", "--bridge", join(c.work, "u.bridge"), "--socket", join(c.work, "u.sock"), "--audit", join(c.work, "u.audit"), ...args], { encoding: "utf8", env: c.env, timeout: 15_000, windowsHide: true });
  const profile = process.env.USERPROFILE ?? "";
  for (const [name, dir, re] of [
    ["the drive root", `${drive}\\`, /too broad/],
    ["the Users folder (holds the homes)", `${drive}\\Users`, /too broad/],
    ["the home folder itself", profile, /too broad/],
    ["the Windows folder", `${drive}\\Windows`, /system folder|too broad/],
    ["Program Files", `${drive}\\Program Files`, /system folder|too broad/],
    ["a share (\\\\localhost\\C$\\Users)", `\\\\localhost\\${drive[0]}$\\Users`, /--upload-dirs/],
    ["a relative folder", "relative\\dir", /not an absolute path/],
    ["a folder that does not exist", `${drive}\\dhe2e-no-such-folder`, /cannot use/],
    ["a file, not a folder", f, /not a folder/],
  ]) await check(`--upload-dirs refuses ${name}`, async () => {
    const r = dh(["--upload-dirs", dir]);
    assert(r.status !== null && r.status !== 0 && re.test(r.stderr), `status ${r.status}\n${r.stderr.slice(0, 300)}`);
    return r.stderr.split("\n").find((l) => l.includes("--upload-dirs"))?.slice(0, 130);
  });
  await check("--upload-dirs takes a folder with forward slashes and a lower-case drive letter, and the daemon starts", async () => {
    const d = spawn(c.deskhand, ["daemon", "--browser-bridge", "--bridge", join(c.work, "u2.bridge"), "--socket", join(c.work, "u2.sock"), "--audit", join(c.work, "u2.audit"), "--upload-dirs", (drive.toLowerCase() + up.slice(2)).replaceAll("\\", "/")], { env: c.env, stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    let err = ""; d.stderr.on("data", (x) => (err += x));
    let seen = false;
    for (let i = 0; i < 50 && d.exitCode === null; i++) { if (/browser bridge listening/.test(err)) { seen = true; break; } await delay(100); }
    d.kill("SIGKILL");
    assert(seen, `the daemon did not start: ${err.slice(0, 300)}`);
    return err.split("\n").find((l) => /upload/.test(l))?.slice(0, 160);
  });

}
