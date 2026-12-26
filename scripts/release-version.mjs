#!/usr/bin/env node
// One place that owns a release's version: bumping every file that states it, moving the CHANGELOG, printing
// release notes and checking that nothing is left on another version.
//
//   node scripts/release-version.mjs bump <version>     every version file, then the CHANGELOG ([Unreleased] becomes <version>)
//   node scripts/release-version.mjs check <version>    exit 1 unless every version statement says <version>
//   node scripts/release-version.mjs notes <version>    the CHANGELOG section of <version>, for a pull request or a release
//
// The files are the ones scripts/check-versions.mjs reads: each workspace crate's Cargo.toml and its entry in
// Cargo.lock, both browser extension manifests, npm/package.json, and npm/server.json (its version, each package's
// version, and the tag of the OCI image). `bump` finishes by running that check, so a file this script does not
// know about makes it fail instead of leaving a release half bumped. Every function takes a `root` directory so
// tests can run on a copy. No dependencies (Node 18 or later).
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { check as checkVersions, collect } from "./check-versions.mjs";

export const REPO_URL = "https://github.com/all3n2601/deskhand-mcp";
// X.Y.Z, nothing else: a pre-release is cut by hand, not by this script.
const SEMVER = /^\d+\.\d+\.\d+$/;
const V = String.raw`\d+\.\d+\.\d+`;
// A pull request body is limited to 65,536 characters; leave room for the checklist the workflow adds.
export const NOTES_LIMIT = 60000;

const read = (root, f) => readFileSync(join(root, f), "utf8");
const write = (root, f, text) => writeFileSync(join(root, f), text);

const cmp = (a, b) => {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
};

export function currentVersion(root) {
  return JSON.parse(read(root, "npm/package.json")).version;
}

/** The workspace members' directories, read the way check-versions.mjs reads them. */
function memberDirs(root) {
  const m = read(root, "Cargo.toml").match(/members\s*=\s*\[([^\]]*)\]/);
  if (!m) throw new Error("root Cargo.toml has no [workspace] members list");
  return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
}

// Replaces the version line of the [package] section and nothing else (a dependency's `version = "..."` is untouched).
function setCrateVersion(text, version) {
  let inPackage = false;
  let done = false;
  const out = text.split("\n").map((line) => {
    const header = line.trim().match(/^\[([^\]]+)\]$/);
    if (header) inPackage = header[1].trim() === "package";
    if (inPackage && !done && /^version\s*=\s*"[^"]*"\s*$/.test(line)) { done = true; return `version = "${version}"`; }
    return line;
  });
  if (!done) throw new Error("no `version = \"...\"` line in the [package] section");
  return out.join("\n");
}

const crateName = (text) => {
  const m = text.match(/^\[package\][^[]*?^name\s*=\s*"([^"]+)"/ms);
  if (!m) throw new Error("no package name");
  return m[1];
};

// Cargo.lock: the version line that follows `name = "<crate>"` for each workspace crate. A registry package with
// the same name has a `source` line and is not a workspace crate, so those entries are left alone.
function setLockVersions(text, names, version) {
  const blocks = text.split(/\n\n/);
  const wanted = new Set(names);
  const seen = new Set();
  const out = blocks.map((block) => {
    const name = block.match(/^name = "([^"]+)"$/m)?.[1];
    if (!name || !wanted.has(name) || /^source = /m.test(block)) return block;
    seen.add(name);
    return block.replace(/^version = "[^"]*"$/m, `version = "${version}"`);
  });
  const missing = [...wanted].filter((n) => !seen.has(n));
  if (missing.length) throw new Error(`Cargo.lock has no entry for: ${missing.join(", ")}`);
  return out.join("\n\n");
}

const jsonVersion = (text, version) => text.replace(/^(\s*"version": ")[^"]*(")/m, `$1${version}$2`);

/** Rewrites every version statement to `version`; returns the files it changed. */
export function bump(root, version) {
  if (!SEMVER.test(version)) throw new Error(`not a version: ${version}`);
  const current = currentVersion(root);
  if (cmp(version, current) <= 0) throw new Error(`${version} is not newer than ${current}`);
  const changed = [];
  const edit = (file, fn) => {
    const before = read(root, file);
    const after = fn(before);
    if (after !== before) { write(root, file, after); changed.push(file); }
  };
  const names = [];
  for (const dir of memberDirs(root)) {
    const file = `${dir}/Cargo.toml`;
    names.push(crateName(read(root, file)));
    edit(file, (t) => setCrateVersion(t, version));
  }
  edit("Cargo.lock", (t) => setLockVersions(t, names, version));
  for (const f of ["extension/manifest.chrome.json", "extension/manifest.firefox.json", "npm/package.json"]) edit(f, (t) => jsonVersion(t, version));
  // Text edits, not a JSON round trip, so the file keeps its layout: every "version", and the tag of each OCI image.
  edit("npm/server.json", (t) => t
    .replace(/("version": ")[^"]*(")/g, `$1${version}$2`)
    .replace(/("identifier": "[^"]*\/[^"]*:)[0-9A-Za-z_.-]+(")/g, `$1${version}$2`));
  return changed;
}

// The text between "## [Unreleased]" and the next "## " heading ("### " subsections stay inside it).
function unreleased(text) {
  const m = text.match(/^## \[Unreleased\][ \t]*\n([\s\S]*?)(?=^## |(?![\s\S]))/m);
  if (!m) throw new Error("CHANGELOG has no ## [Unreleased] heading");
  return m;
}

const LINK_REF = /^\[[^\]]+\]: \S+[ \t]*$/;

// Newest first: [Unreleased] compares against the new tag. Every old [Unreleased] reference goes, so there is one.
function addLinkReferences(text, version) {
  const lines = text.replace(/^\[Unreleased\]: .*\n/gm, "").split("\n");
  const fresh = [`[Unreleased]: ${REPO_URL}/compare/v${version}...HEAD`, `[${version}]: ${REPO_URL}/releases/tag/v${version}`];
  const first = lines.findIndex((l) => LINK_REF.test(l));
  if (first >= 0) lines.splice(first, 0, ...fresh);
  else {
    while (lines.length && lines[lines.length - 1] === "") lines.pop();
    lines.push("", ...fresh, "");
  }
  return lines.join("\n");
}

export function moveChangelog(root, version, date) {
  const text = read(root, "CHANGELOG.md");
  const m = unreleased(text);
  if (!m[1].trim()) throw new Error("CHANGELOG has nothing under [Unreleased]");
  const body = m[1].replace(/^\n+/, "").replace(/\s+$/, "");
  const replaced = `## [Unreleased]\n\n## [${version}] - ${date}\n\n${body}\n\n`;
  const moved = text.slice(0, m.index) + replaced + text.slice(m.index + m[0].length);
  write(root, "CHANGELOG.md", addLinkReferences(moved, version));
}

/** The CHANGELOG section of `version` without its link references; cut at `limit` characters with a pointer to the file. */
export function notes(root, version, limit = NOTES_LIMIT) {
  const esc = version.replace(/\./g, "\\.");
  const m = read(root, "CHANGELOG.md").match(new RegExp(String.raw`^## \[${esc}\][^\n]*\n([\s\S]*?)(?=^## |(?![\s\S]))`, "m"));
  if (!m) throw new Error(`no CHANGELOG section for ${version}`);
  const text = m[1].split("\n").filter((l) => !LINK_REF.test(l)).join("\n").trim();
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit);
  return `${cut.slice(0, cut.lastIndexOf("\n"))}\n\n_(Cut here: the full notes are in [CHANGELOG.md](${REPO_URL}/blob/release/v${version}/CHANGELOG.md).)_`;
}

/** Problems with the tree: every version statement must say `version`. */
export function check(root, version) {
  const bad = [];
  try {
    const { expected, problems } = checkVersions(root);
    bad.push(...problems);
    if (expected !== null && expected !== version) bad.push(`the workspace version is ${expected}, expected ${version}`);
  } catch (e) { bad.push(e.message); }
  return [...new Set(bad)];
}

// Everything `check` reads is also what `collect` lists; this is only here so a new place that states a version
// has to be added to bump() (the bump ends by checking) rather than being forgotten.
export const statedIn = (root) => collect(root).found.map((f) => f.where);

function cli(argv) {
  const [cmd, version] = argv;
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  try {
    if (cmd === "bump" && version) {
      const changed = bump(root, version);
      moveChangelog(root, version, new Date().toISOString().slice(0, 10));
      const bad = check(root, version);
      if (bad.length) throw new Error(`bumped, but the tree is not consistent with ${version}:\n${bad.map((b) => `  ${b}`).join("\n")}`);
      console.log([...changed, "CHANGELOG.md"].join("\n"));
    } else if (cmd === "check" && version) {
      const bad = check(root, version);
      if (bad.length) { console.error(`Not consistent with ${version}:\n${bad.map((b) => `  ${b}`).join("\n")}`); process.exit(1); }
      console.log(`everything is at ${version}`);
    } else if (cmd === "notes" && version) {
      console.log(notes(root, version));
    } else {
      console.error("usage: release-version.mjs bump <version> | check <version> | notes <version>");
      process.exit(2);
    }
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) cli(process.argv.slice(2));
