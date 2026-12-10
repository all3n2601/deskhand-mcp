// One place that owns a release's version: bumping every file, moving the CHANGELOG,
// printing release notes and checking that nothing is left on another version.
//
// CLI (run from the repo; exits 1 with a message on failure):
//   bump <v> | check <v> | notes <v>
//   release-commit <v>   reads `git log --format='%H %s' main` (newest first) on stdin and prints
//                        GITHUB_OUTPUT-ready lines, so a workflow can `>> "$GITHUB_OUTPUT"`:
//                          sha=<sha of the newest "chore(release): <v>" commit>
//                          left_out_count=<n>
//                          left_out<<DESKHAND_EOF
//                          <one "<sha> <subject>" line per commit newer than the release commit>
//                          DESKHAND_EOF
// Everything takes a `root` directory so tests can run on a copy.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const ZEN_UPDATE_URL = "https://github.com/all3n2601/deskhand-mcp/releases/latest/download/zen-updates.json";
const SEMVER = /^\d+\.\d+\.\d+$/;
const V = String.raw`\d+\.\d+\.\d+`;

const SWIFT = "macos/Sources/ServerIdentity.swift";
const CARGO_TOML = "windows-linux/Cargo.toml";
const CARGO_LOCK = "windows-linux/Cargo.lock";
const NPM = "npm/package.json";
const SERVER = "server.json";
const CHROME = "chrome-extension/manifest.json";
const FIREFOX = "firefox-extension/manifest.json";
const SITE = "docs/site/index.html";
const README = "README.md";
const CHANGELOG = "CHANGELOG.md";

const read = (root, f) => readFileSync(join(root, f), "utf8");
const write = (root, f, text) => writeFileSync(join(root, f), text);
const json = (root, f) => JSON.parse(read(root, f));

export function currentVersion(root) {
  return json(root, NPM).version;
}

const cmp = (a, b) => {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
};

// Each edit returns the new text; the same patterns are used by check() to read versions back.
const pkgVersion = (name) => new RegExp(String.raw`(name = "${name}"\nversion = ")(${V})(")`);
const jsonVersions = (text, v) => text.replace(new RegExp(String.raw`("version": ")${V}(")`, "g"), `$1${v}$2`);
const pill = new RegExp(String.raw`v(${V})( is on npm)`, "g");
const meta = new RegExp(String.raw`(Version )(${V})( is on npm)`, "g");
const tag = new RegExp(String.raw`(<span class="tag">)v(${V})(</span>)`, "g");
const xpi = new RegExp(String.raw`\[deskhand-zen-(${V})\.xpi\]\(firefox-extension/signed/deskhand-zen-(${V})\.xpi\)`, "g");
const swift = new RegExp(String.raw`(let serverVersion = ")(${V})(")`);

function setUpdateUrl(text) {
  if (/"update_url"/.test(text)) return text.replace(/("update_url":\s*")[^"]*(")/, `$1${ZEN_UPDATE_URL}$2`);
  return text.replace(/^(\s*)("id": "deskhand-zen@all3n2601\.github\.io",?)$/m, (_, ind, id) =>
    `${ind}${id.replace(/,$/, "")},\n${ind}"update_url": "${ZEN_UPDATE_URL}"${id.endsWith(",") ? "," : ""}`);
}

export function bump(root, version) {
  if (!SEMVER.test(version)) throw new Error(`not a version: ${version}`);
  const current = currentVersion(root);
  if (cmp(version, current) <= 0) throw new Error(`${version} is not newer than ${current}`);

  const edits = {
    [SWIFT]: (t) => t.replace(swift, `$1${version}$3`),
    [CARGO_TOML]: (t) => t.replace(/^(version = ")\d+\.\d+\.\d+(")/m, `$1${version}$2`),
    [CARGO_LOCK]: (t) => t.replace(pkgVersion("deskhand-native"), `$1${version}$3`),
    [NPM]: (t) => jsonVersions(t, version),
    [SERVER]: (t) => jsonVersions(t, version),
    [CHROME]: (t) => jsonVersions(t, version),
    [FIREFOX]: (t) => setUpdateUrl(jsonVersions(t, version)),
    [SITE]: (t) => t.replace(pill, `v${version}$2`).replace(meta, `$1${version}$3`).replace(tag, `$1v${version}$3`),
    [README]: (t) => t.replace(xpi, `[deskhand-zen-${version}.xpi](firefox-extension/signed/deskhand-zen-${version}.xpi)`),
  };
  const changed = [];
  for (const [file, edit] of Object.entries(edits)) {
    const before = read(root, file);
    const after = edit(before);
    if (after !== before) { write(root, file, after); changed.push(file); }
  }
  return changed;
}

// The text between "## [Unreleased]" and the next "## " heading.
function unreleased(text) {
  const m = text.match(/^## \[Unreleased\][ \t]*\n([\s\S]*?)(?=^## |(?![\s\S]))/m);
  if (!m) throw new Error("CHANGELOG has no ## [Unreleased] heading");
  return m;
}

export function moveChangelog(root, version, date) {
  const text = read(root, CHANGELOG);
  const m = unreleased(text);
  if (!m[1].trim()) throw new Error("CHANGELOG has nothing under [Unreleased]");
  const body = m[1].replace(/^\n+/, "").replace(/\s+$/, "");
  const replaced = `## [Unreleased]\n\n## [${version}] - ${date}\n\n${body}\n\n`;
  const moved = text.slice(0, m.index) + replaced + text.slice(m.index + m[0].length);
  write(root, CHANGELOG, addLinkReferences(moved, version));
}

// Newest first, like the existing block: [Unreleased] compares against the new tag.
const REPO_URL = "https://github.com/all3n2601/deskhand-mcp";
const LINK_REF = /^\[[^\]]+\]: \S+[ \t]*$/;
function addLinkReferences(text, version) {
  const lines = text.replace(/^\[Unreleased\]: .*\n/m, "").split("\n");
  const fresh = [`[Unreleased]: ${REPO_URL}/compare/v${version}...HEAD`, `[${version}]: ${REPO_URL}/releases/tag/v${version}`];
  const first = lines.findIndex((l) => LINK_REF.test(l));
  if (first >= 0) lines.splice(first, 0, ...fresh);
  else {
    while (lines.length && lines[lines.length - 1] === "") lines.pop();
    lines.push("", ...fresh, "");
  }
  return lines.join("\n");
}

export function notes(root, version) {
  const esc = version.replace(/\./g, "\\.");
  const m = read(root, CHANGELOG).match(new RegExp(String.raw`^## \[${esc}\][^\n]*\n([\s\S]*?)(?=^## |(?![\s\S]))`, "m"));
  if (!m) throw new Error(`no CHANGELOG section for ${version}`);
  return m[1].split("\n").filter((l) => !LINK_REF.test(l)).join("\n").trim();
}

// logLines: `git log --format='%H %s' main`, newest first. The release commit is the newest line
// whose subject is "chore(release): <version>", optionally followed by a space (a squash adds " (#40)").
export function findReleaseCommit(logLines, version) {
  const prefix = `chore(release): ${version}`;
  const i = logLines.findIndex((line) => {
    const subject = line.slice(line.indexOf(" ") + 1);
    return line.includes(" ") && (subject === prefix || subject.startsWith(`${prefix} `));
  });
  if (i < 0) throw new Error(`no chore(release): ${version} commit on main`);
  return { sha: logLines[i].split(" ")[0], leftOut: logLines.slice(0, i) };
}

export function check(root, version) {
  const bad = [];
  const expect = (file, label, found) => {
    const wrong = [...new Set(found)].filter((v) => v !== version);
    if (found.length === 0) bad.push(`${file}: no ${label} found`);
    else if (wrong.length) bad.push(`${file}: ${label} is ${wrong.join(", ")}, expected ${version}`);
  };
  const all = (re, text, i = 1) => [...text.matchAll(re)].map((m) => m[i]);
  const attempt = (file, fn) => { try { fn(); } catch (e) { bad.push(`${file}: ${e.message}`); } };

  attempt(SWIFT, () => expect(SWIFT, "serverVersion", all(new RegExp(swift, "g"), read(root, SWIFT), 2)));
  attempt(CARGO_TOML, () => expect(CARGO_TOML, "package version", all(/^version = "(\d+\.\d+\.\d+)"/gm, read(root, CARGO_TOML))));
  attempt(CARGO_LOCK, () => expect(CARGO_LOCK, "deskhand-native version", all(new RegExp(pkgVersion("deskhand-native"), "g"), read(root, CARGO_LOCK), 2)));
  attempt(NPM, () => expect(NPM, "version", [json(root, NPM).version]));
  attempt(SERVER, () => { const s = json(root, SERVER); expect(SERVER, "version", [s.version, s.packages?.[0]?.version].filter(Boolean)); });
  attempt(CHROME, () => expect(CHROME, "version", [json(root, CHROME).version]));
  attempt(FIREFOX, () => {
    const m = json(root, FIREFOX);
    expect(FIREFOX, "version", [m.version]);
    const url = m.browser_specific_settings?.gecko?.update_url;
    if (url !== ZEN_UPDATE_URL) bad.push(`${FIREFOX}: gecko update_url is ${url ?? "missing"}, expected ${ZEN_UPDATE_URL}`);
  });
  attempt(SITE, () => {
    const html = read(root, SITE);
    expect(SITE, "status pill version", all(new RegExp(pill), html));
    expect(SITE, "meta description version", all(new RegExp(meta), html, 2));
    expect(SITE, "availability tag version", all(new RegExp(tag), html, 2));
  });
  attempt(README, () => expect(README, ".xpi link version", [...read(root, README).matchAll(xpi)].flatMap((m) => [m[1], m[2]])));
  return bad;
}

function cli(argv) {
  const [cmd, version] = argv;
  const root = fileURLToPath(new URL("..", import.meta.url));
  try {
    if (cmd === "bump" && version) {
      const changed = bump(root, version);
      moveChangelog(root, version, new Date().toISOString().slice(0, 10));
      console.log([...changed, CHANGELOG].join("\n"));
    } else if (cmd === "check" && version) {
      const bad = check(root, version);
      if (bad.length) { console.error(`Not consistent with ${version}:\n${bad.map((b) => `  ${b}`).join("\n")}`); process.exit(1); }
      console.log(`everything is at ${version}`);
    } else if (cmd === "notes" && version) {
      console.log(notes(root, version));
    } else if (cmd === "release-commit" && version) {
      const lines = readFileSync(0, "utf8").split("\n").filter((l) => l.trim());
      const { sha, leftOut } = findReleaseCommit(lines, version);
      console.log([`sha=${sha}`, `left_out_count=${leftOut.length}`, "left_out<<DESKHAND_EOF", ...leftOut, "DESKHAND_EOF"].join("\n"));
    } else {
      console.error("usage: release-version.mjs bump <version> | check <version> | notes <version> | release-commit <version> < git-log");
      process.exit(2);
    }
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) cli(process.argv.slice(2));
