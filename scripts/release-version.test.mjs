// Version-independent: every expectation is derived from the version the files are at now,
// so this keeps passing after each release bumps them.
//
//   node scripts/release-version.test.mjs
//   RELEASE_VERSION_ROOT=<dir> node scripts/release-version.test.mjs   # test another checkout's files
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { bump, check, currentVersion, findReleaseCommit, moveChangelog, notes, ZEN_UPDATE_URL } from "./release-version.mjs";

const repo = process.env.RELEASE_VERSION_ROOT
  ? resolve(process.env.RELEASE_VERSION_ROOT)
  : fileURLToPath(new URL("..", import.meta.url));
const FILES = [
  "macos/Sources/ServerIdentity.swift", "windows-linux/Cargo.toml", "windows-linux/Cargo.lock", "npm/package.json",
  "server.json", "chrome-extension/manifest.json", "firefox-extension/manifest.json", "docs/site/index.html", "README.md", "CHANGELOG.md",
];
function copy() {
  const tmp = mkdtempSync(join(tmpdir(), "release-version-"));
  for (const f of FILES) { mkdirSync(dirname(join(tmp, f)), { recursive: true }); cpSync(join(repo, f), join(tmp, f)); }
  return tmp;
}
const read = (root, f) => readFileSync(join(root, f), "utf8");
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const count = (text, re) => (text.match(re) || []).length;

// The versions under test, all relative to what the files declare today.
const cur = currentVersion(repo);
const [major, minor, patch] = cur.split(".").map(Number);
const next = `${major}.${minor + 1}.0`;
const nextPatch = `${major}.${minor + 1}.1`;
const lower = patch > 0 ? `${major}.${minor}.${patch - 1}` : minor > 0 ? `${major}.${minor - 1}.0` : `${major - 1}.0.0`;
const ANY_TAG = /<span class="tag">v\d+\.\d+\.\d+<\/span>/g;
const original = { html: read(repo, "docs/site/index.html") };

// bump then check is consistent, and only "is published" text moves
{
  const tmp = copy();
  assert.equal(currentVersion(tmp), cur);
  const changed = bump(tmp, next);
  assert.ok(changed.includes("server.json") && changed.includes("README.md"));
  assert.deepEqual(check(tmp, next), []);
  assert.ok(read(tmp, "macos/Sources/ServerIdentity.swift").includes(`let serverVersion = "${next}"`));
  assert.ok(read(tmp, "windows-linux/Cargo.toml").includes(`name = "deskhand-native"\nversion = "${next}"`));
  assert.ok(read(tmp, "windows-linux/Cargo.lock").includes(`name = "deskhand-native"\nversion = "${next}"`));
  const server = JSON.parse(read(tmp, "server.json"));
  assert.equal(server.version, next);
  assert.equal(server.packages[0].version, next);
  for (const f of ["npm/package.json", "chrome-extension/manifest.json", "firefox-extension/manifest.json"]) {
    assert.equal(JSON.parse(read(tmp, f)).version, next, f);
  }
  const html = read(tmp, "docs/site/index.html");
  assert.ok(html.includes(`v${next} is on npm`), "status pill");
  assert.ok(html.includes(`Version ${next} is on npm`), "meta description");
  const tags = count(original.html, ANY_TAG);
  assert.ok(tags > 0, "the site has availability tags");
  assert.equal(count(html, new RegExp(`<span class="tag">v${esc(next)}</span>`, "g")), tags, "every availability tag moves");
  // Dated observations, such as the doctor sentence ("... at version 0.11.0."), stay as they were.
  const dated = (text) => [...text.matchAll(/\bversion \d+\.\d+\.\d+/g)].map((m) => m[0]);
  assert.deepEqual(dated(html), dated(original.html), "lower-case 'version x.y.z' observations are untouched");
  const doctor = original.html.match(/<code>deskhand doctor<\/code>[^<]*/);
  if (doctor) assert.ok(html.includes(doctor[0]), "the doctor sentence is a dated observation");
  assert.ok(read(tmp, "README.md").includes(`[deskhand-zen-${next}.xpi](firefox-extension/signed/deskhand-zen-${next}.xpi)`));
  assert.equal(JSON.parse(read(tmp, "firefox-extension/manifest.json")).browser_specific_settings.gecko.update_url, ZEN_UPDATE_URL);
}

// bump twice leaves one update_url
{
  const tmp = copy();
  bump(tmp, next);
  for (const f of ["firefox-extension/manifest.json", "npm/package.json"]) {
    writeFileSync(join(tmp, f), read(tmp, f).replace(`"version": "${next}"`, `"version": "${cur}"`));
  }
  bump(tmp, next);
  assert.equal(read(tmp, "firefox-extension/manifest.json").split("update_url").length - 1, 1);
}

// refusals
{
  const tmp = copy();
  assert.throws(() => bump(tmp, cur), /is not newer/);
  assert.throws(() => bump(tmp, lower), /is not newer/);
  assert.throws(() => bump(tmp, "1.2"), /not a version/);
  assert.throws(() => bump(tmp, `v${next}`), /not a version/);
  assert.equal(currentVersion(tmp), cur, "a refused bump changes nothing");
}

// a half-applied bump is named by check
{
  const tmp = copy();
  bump(tmp, next);
  writeFileSync(join(tmp, "server.json"), read(repo, "server.json"));
  const bad = check(tmp, next);
  assert.equal(bad.length, 1, bad.join("\n"));
  assert.match(bad[0], /server\.json/);
}

// a stale meta description is named by check
{
  const tmp = copy();
  bump(tmp, next);
  const site = "docs/site/index.html";
  writeFileSync(join(tmp, site), read(tmp, site).replace(`Version ${next} is on npm`, `Version ${cur} is on npm`));
  const bad = check(tmp, next);
  assert.equal(bad.length, 1, bad.join("\n"));
  assert.ok(bad[0].startsWith(`${site}: meta description version is ${cur}, expected ${next}`), bad[0]);
}

// changelog
{
  const tmp = copy();
  // [Unreleased] is empty right after a release, so give it a known entry first.
  const seeded = read(tmp, "CHANGELOG.md").replace("## [Unreleased]\n", "## [Unreleased]\n\n### Added\n\n- release-version fixture entry\n");
  writeFileSync(join(tmp, "CHANGELOG.md"), seeded);
  const firstRef = seeded.match(/^\[(?!Unreleased\])[^\]]+\]: /m);
  moveChangelog(tmp, next, "2026-12-11");
  assert.ok(read(tmp, "CHANGELOG.md").includes(`## [Unreleased]\n\n## [${next}] - 2026-12-11`));
  assert.ok(notes(tmp, next).includes("release-version fixture entry"));
  assert.doesNotMatch(notes(tmp, next), /^## |^\[.*\]: /m);
  const log = read(tmp, "CHANGELOG.md");
  const fresh = `[Unreleased]: https://github.com/all3n2601/deskhand-mcp/compare/v${next}...HEAD\n[${next}]: https://github.com/all3n2601/deskhand-mcp/releases/tag/v${next}\n`;
  assert.ok(log.includes(firstRef ? fresh + firstRef[0] : fresh), "new link references go above the existing ones");
  assert.equal(log.split("[Unreleased]: ").length - 1, 1);
  // a second release updates [Unreleased] rather than duplicating it
  writeFileSync(join(tmp, "CHANGELOG.md"), read(tmp, "CHANGELOG.md").replace("## [Unreleased]\n", "## [Unreleased]\n\n### Fixed\n\n- x\n"));
  moveChangelog(tmp, nextPatch, "2026-12-12");
  const log2 = read(tmp, "CHANGELOG.md");
  assert.equal(log2.split("[Unreleased]: ").length - 1, 1);
  assert.ok(log2.includes(`compare/v${nextPatch}...HEAD\n[${nextPatch}]: `));
  assert.equal(notes(tmp, nextPatch), "### Fixed\n\n- x");
  assert.throws(() => moveChangelog(tmp, `${major}.${minor + 1}.2`, "2026-12-12"), /nothing under \[Unreleased\]/);
  assert.throws(() => notes(tmp, "999.0.0"), /no CHANGELOG section/);
}

// findReleaseCommit: the newest chore(release) commit, and what main gained after it
{
  const log = [
    "dddd docs: later work",
    "cccc fix: more later work",
    "bbbb chore(release): 0.12.0 (#40)",
    "aaaa chore(release): 0.12.0",
    "9999 feat: older",
  ];
  const hit = findReleaseCommit(log, "0.12.0");
  assert.equal(hit.sha, "bbbb", "newest match wins, squash suffix matches");
  assert.deepEqual(hit.leftOut, ["dddd docs: later work", "cccc fix: more later work"]);
  assert.deepEqual(findReleaseCommit(["bbbb chore(release): 0.12.0", "1 x"], "0.12.0"), { sha: "bbbb", leftOut: [] });
  assert.throws(() => findReleaseCommit(["1111 chore(release): 0.12.01"], "0.12.0"), /no chore\(release\): 0\.12\.0 commit on main/);
  assert.throws(() => findReleaseCommit(["1111 chore(release): 0.12.0x"], "0.12.0"), /no chore/);
  assert.throws(() => findReleaseCommit(["1111 feat: other", ""], "0.12.0"), /no chore\(release\): 0\.12\.0 commit on main/);
}

console.log(`release-version tests passed (files at ${cur}, bumped to ${next})`);
