// Tests for scripts/release-version.mjs:  node --test scripts/test/*.test.mjs
// Each test builds a small fake repository in a temporary directory; the real tree is only read at the end.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { bump, check, moveChangelog, notes, currentVersion } from "../release-version.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const CHANGELOG = `# Changelog

## [Unreleased]

### Added
- a thing (#1)

## [0.1.0] - 2026-01-01

- first

[Unreleased]: https://example.test/compare/v0.1.0...HEAD
[0.1.0]: https://example.test/releases/tag/v0.1.0
`;

function fakeRepo(v = "0.1.0") {
  const dir = mkdtempSync(join(tmpdir(), "dh-relver-"));
  const write = (p, s) => { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), s); };
  write("Cargo.toml", `[workspace]\nmembers = ["crates/a", "crates/b"]\n`);
  write("crates/a/Cargo.toml", `[package]\nname = "dh-a"\nversion = "${v}"\n\n[dependencies]\nserde = { version = "1.0.0" }\ndh-b = { version = "${v}", path = "../b" }\n`);
  write("crates/b/Cargo.toml", `[package]\nname = "dh-b"\nversion = "${v}"\n`);
  write("Cargo.lock", `version = 4\n\n[[package]]\nname = "dh-a"\nversion = "${v}"\ndependencies = [\n "dh-b",\n]\n\n[[package]]\nname = "dh-b"\nversion = "${v}"\n\n[[package]]\nname = "serde"\nversion = "1.0.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`);
  write("extension/manifest.chrome.json", `{\n  "manifest_version": 3,\n  "version": "${v}"\n}\n`);
  write("extension/manifest.firefox.json", `{\n  "manifest_version": 3,\n  "version": "${v}"\n}\n`);
  write("npm/package.json", `{\n  "name": "x",\n  "version": "${v}"\n}\n`);
  write("npm/server.json", `{\n  "version": "${v}",\n  "packages": [\n    { "registryType": "npm", "identifier": "x", "version": "${v}" },\n    { "registryType": "oci", "identifier": "ghcr.io/o/img:${v}" }\n  ]\n}\n`);
  write("CHANGELOG.md", CHANGELOG);
  return dir;
}
const read = (dir, p) => readFileSync(join(dir, p), "utf8");

test("bump writes the version everywhere it is stated and the tree then checks clean", () => {
  const dir = fakeRepo();
  try {
    const changed = bump(dir, "0.2.0");
    assert.ok(changed.includes("Cargo.lock") && changed.includes("npm/server.json") && changed.includes("crates/a/Cargo.toml"));
    assert.deepEqual(check(dir, "0.2.0"), []);
    assert.equal(currentVersion(dir), "0.2.0");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a dependency's version, a registry package's version and the file layout are left alone", () => {
  const dir = fakeRepo();
  try {
    bump(dir, "0.2.0");
    const a = read(dir, "crates/a/Cargo.toml");
    assert.match(a, /serde = \{ version = "1\.0\.0" \}/);
    assert.match(a, /dh-b = \{ version = "0\.1\.0", path/, "dependency requirements are the lockfile's and Cargo's business, not a release's");
    assert.match(read(dir, "Cargo.lock"), /name = "serde"\nversion = "1\.0\.0"\nsource/);
    assert.match(read(dir, "npm/server.json"), /"identifier": "ghcr\.io\/o\/img:0\.2\.0"/);
    assert.match(read(dir, "npm/server.json"), /^\{\n  "version": "0\.2\.0",\n  "packages": \[\n    \{ "registryType"/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("bump refuses a version that is not newer, or not plain x.y.z", () => {
  const dir = fakeRepo();
  try {
    assert.throws(() => bump(dir, "0.1.0"), /not newer/);
    assert.throws(() => bump(dir, "0.0.9"), /not newer/);
    assert.throws(() => bump(dir, "0.2"), /not a version/);
    assert.throws(() => bump(dir, "0.2.0-rc.1"), /not a version/);
    assert.equal(currentVersion(dir), "0.1.0", "nothing was written");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("bump stops when the lockfile has no entry for a workspace crate", () => {
  const dir = fakeRepo();
  try {
    writeFileSync(join(dir, "Cargo.lock"), read(dir, "Cargo.lock").replace(/\[\[package\]\]\nname = "dh-b"\nversion = "0\.1\.0"\n\n/, ""));
    assert.throws(() => bump(dir, "0.2.0"), /Cargo\.lock has no entry for: dh-b/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("check names every file that is on another version", () => {
  const dir = fakeRepo();
  try {
    writeFileSync(join(dir, "extension/manifest.firefox.json"), `{ "version": "0.1.1" }`);
    const bad = check(dir, "0.1.0").join("\n");
    assert.match(bad, /manifest\.firefox\.json: 0\.1\.1/);
    assert.deepEqual(check(fakeRepo(), "0.3.0").length > 0, true, "the tree is at 0.1.0, not 0.3.0");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the CHANGELOG moves [Unreleased] to the version, keeps its subsections and leaves one [Unreleased] link", () => {
  const dir = fakeRepo();
  try {
    moveChangelog(dir, "0.2.0", "2026-03-04");
    const c = read(dir, "CHANGELOG.md");
    assert.match(c, /## \[Unreleased\]\n\n## \[0\.2\.0\] - 2026-03-04\n\n### Added\n- a thing \(#1\)\n\n## \[0\.1\.0\]/);
    assert.equal((c.match(/^\[Unreleased\]:/gm) ?? []).length, 1);
    assert.match(c, /^\[Unreleased\]: .*\/compare\/v0\.2\.0\.\.\.HEAD$/m);
    assert.match(c, /^\[0\.2\.0\]: .*\/releases\/tag\/v0\.2\.0$/m);
    assert.equal(notes(dir, "0.2.0"), "### Added\n- a thing (#1)");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an empty [Unreleased] is refused, and notes for a missing version say so", () => {
  const dir = fakeRepo();
  try {
    writeFileSync(join(dir, "CHANGELOG.md"), "# Changelog\n\n## [Unreleased]\n\n## [0.1.0] - 2026-01-01\n- x\n");
    assert.throws(() => moveChangelog(dir, "0.2.0", "2026-03-04"), /nothing under \[Unreleased\]/);
    assert.throws(() => notes(dir, "9.9.9"), /no CHANGELOG section for 9\.9\.9/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("notes longer than the limit are cut at a line and say where the rest is", () => {
  const dir = fakeRepo();
  try {
    writeFileSync(join(dir, "CHANGELOG.md"), `## [Unreleased]\n\n## [0.2.0] - 2026-03-04\n\n${Array.from({ length: 50 }, (_, i) => `- line ${i} ${"x".repeat(40)}`).join("\n")}\n`);
    const n = notes(dir, "0.2.0", 500);
    assert.ok(n.length < 700 && /Cut here/.test(n) && !/line 49/.test(n));
    assert.match(n, /\n- line \d+ x+\n\n_\(Cut here/, "cut at a whole line");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the real tree is consistent with its own version", () => {
  assert.deepEqual(check(repoRoot, currentVersion(repoRoot)), []);
});
