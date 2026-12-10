import assert from "node:assert/strict";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bump, check, currentVersion, findReleaseCommit, moveChangelog, notes, ZEN_UPDATE_URL } from "./release-version.mjs";

const repo = fileURLToPath(new URL("..", import.meta.url));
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

// bump then check is consistent, and only "is published" text moves
{
  const tmp = copy();
  assert.equal(currentVersion(tmp), "0.11.0");
  const changed = bump(tmp, "0.12.0");
  assert.ok(changed.includes("server.json") && changed.includes("README.md"));
  assert.deepEqual(check(tmp, "0.12.0"), []);
  assert.match(read(tmp, "macos/Sources/ServerIdentity.swift"), /let serverVersion = "0\.12\.0"/);
  assert.match(read(tmp, "windows-linux/Cargo.toml"), /name = "deskhand-native"\nversion = "0\.12\.0"/);
  assert.match(read(tmp, "windows-linux/Cargo.lock"), /name = "deskhand-native"\nversion = "0\.12\.0"/);
  const server = JSON.parse(read(tmp, "server.json"));
  assert.equal(server.version, "0.12.0");
  assert.equal(server.packages[0].version, "0.12.0");
  for (const f of ["npm/package.json", "chrome-extension/manifest.json", "firefox-extension/manifest.json"]) {
    assert.equal(JSON.parse(read(tmp, f)).version, "0.12.0", f);
  }
  const html = read(tmp, "docs/site/index.html");
  assert.match(html, /v0\.12\.0 is on npm/);
  assert.equal((html.match(/<span class="tag">v0\.12\.0<\/span>/g) || []).length, 3);
  assert.match(html, /Version 0\.12\.0 is on npm/, "meta description");
  assert.doesNotMatch(html, /<span class="tag">v0\.11\.0<\/span>/);
  assert.match(html, /version 0\.11\.0/, "the doctor sentence is a dated observation");
  assert.match(read(tmp, "README.md"), /\[deskhand-zen-0\.12\.0\.xpi\]\(firefox-extension\/signed\/deskhand-zen-0\.12\.0\.xpi\)/);
  assert.equal(JSON.parse(read(tmp, "firefox-extension/manifest.json")).browser_specific_settings.gecko.update_url, ZEN_UPDATE_URL);
}

// bump twice leaves one update_url
{
  const tmp = copy();
  bump(tmp, "0.12.0");
  const m = read(tmp, "firefox-extension/manifest.json");
  writeFileSync(join(tmp, "firefox-extension/manifest.json"), m.replace('"version": "0.12.0"', '"version": "0.11.0"'));
  writeFileSync(join(tmp, "npm/package.json"), read(tmp, "npm/package.json").replace('"version": "0.12.0"', '"version": "0.11.0"'));
  bump(tmp, "0.12.0");
  assert.equal(read(tmp, "firefox-extension/manifest.json").split("update_url").length - 1, 1);
}

// refusals
{
  const tmp = copy();
  assert.throws(() => bump(tmp, "0.11.0"), /is not newer/);
  assert.throws(() => bump(tmp, "0.10.9"), /is not newer/);
  assert.throws(() => bump(tmp, "1.2"), /not a version/);
  assert.throws(() => bump(tmp, "v1.2.3"), /not a version/);
  assert.equal(currentVersion(tmp), "0.11.0", "a refused bump changes nothing");
}

// a half-applied bump is named by check
{
  const tmp = copy();
  bump(tmp, "0.12.0");
  writeFileSync(join(tmp, "server.json"), read(repo, "server.json"));
  const bad = check(tmp, "0.12.0");
  assert.equal(bad.length, 1, bad.join("\n"));
  assert.match(bad[0], /server\.json/);
}

// changelog
{
  const tmp = copy();
  moveChangelog(tmp, "0.12.0", "2026-12-11");
  assert.ok(read(tmp, "CHANGELOG.md").includes("## [Unreleased]\n\n## [0.12.0] - 2026-12-11"));
  assert.ok(notes(tmp, "0.12.0").includes("read_text"));
  assert.doesNotMatch(notes(tmp, "0.12.0"), /^## |^\[.*\]: /m);
  const log = read(tmp, "CHANGELOG.md");
  assert.ok(log.includes("[Unreleased]: https://github.com/all3n2601/deskhand-mcp/compare/v0.12.0...HEAD\n[0.12.0]: https://github.com/all3n2601/deskhand-mcp/releases/tag/v0.12.0\n[0.11.0]: "));
  assert.equal(log.split("[Unreleased]: ").length - 1, 1);
  // a second release updates [Unreleased] rather than duplicating it
  writeFileSync(join(tmp, "CHANGELOG.md"), read(tmp, "CHANGELOG.md").replace("## [Unreleased]\n", "## [Unreleased]\n\n### Fixed\n\n- x\n"));
  moveChangelog(tmp, "0.12.1", "2026-12-12");
  const log2 = read(tmp, "CHANGELOG.md");
  assert.equal(log2.split("[Unreleased]: ").length - 1, 1);
  assert.ok(log2.includes("compare/v0.12.1...HEAD\n[0.12.1]: "));
  assert.equal(notes(tmp, "0.12.1"), "### Fixed\n\n- x");
  assert.throws(() => moveChangelog(tmp, "0.12.2", "2026-12-12"), /nothing under \[Unreleased\]/);
  assert.throws(() => notes(tmp, "9.9.9"), /no CHANGELOG section/);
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

console.log("release-version tests passed");
