#!/usr/bin/env node
// The Firefox add-on is signed by Mozilla (AMO, unlisted channel) so it can be installed and updated from a GitHub
// release without the add-on store. This script is the part of that which is plain data, and has no secret:
//
//   node scripts/firefox-addon.mjs stage <built-dir> <out-dir>      copy the built add-on and give its manifest the update_url
//   node scripts/firefox-addon.mjs verify <version> [--built DIR]   the signed add-on of <version> is signed and is the built one
//   node scripts/firefox-addon.mjs updates <version> <xpi>          the update manifest (firefox-updates.json) for that file
//
// `extension/build.sh firefox` writes the built add-on (extension/dist/firefox). The manifest in the source tree has
// no update_url, because an add-on listed in the store must not have one: `stage` adds it to the copy that is sent
// to Mozilla for signing, so only the self-hosted file carries it. Mozilla signs each version once, so the signed file
// is committed (extension/signed/deskhand-firefox-<version>.xpi) by the prepare-release workflow, and `verify`
// makes a release stop when that file is missing, unsigned or stale (the source changed after it was signed).
// Needs `unzip` for verify. No dependencies (Node 18 or later).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

export const REPO_URL = "https://github.com/all3n2601/deskhand-mcp";
export const UPDATE_URL = `${REPO_URL}/releases/latest/download/firefox-updates.json`;
export const xpiName = (version) => `deskhand-firefox-${version}.xpi`;
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** The manifest the signed add-on carries: the built one plus the update_url. */
export function stagedManifest(manifest) {
  const gecko = manifest.browser_specific_settings?.gecko;
  if (!gecko?.id) throw new Error("the Firefox manifest has no browser_specific_settings.gecko.id");
  return { ...manifest, browser_specific_settings: { ...manifest.browser_specific_settings, gecko: { ...gecko, update_url: UPDATE_URL } } };
}

export function stage(builtDir, outDir) {
  const manifestFile = join(builtDir, "manifest.json");
  if (!existsSync(manifestFile)) throw new Error(`no manifest.json in ${builtDir}: run extension/build.sh firefox first`);
  rmSync(outDir, { recursive: true, force: true });
  cpSync(builtDir, outDir, { recursive: true });
  writeFileSync(join(outDir, "manifest.json"), `${JSON.stringify(stagedManifest(JSON.parse(readFileSync(manifestFile, "utf8"))), null, 2)}\n`);
}

function filesUnder(dir, prefix = "") {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? filesUnder(full, `${prefix}${name}/`) : [`${prefix}${name}`];
  });
}

/** The problems with the signed add-on `xpi` (empty when it is signed and is `builtDir`, version `version`). */
export function verify(xpi, builtDir, version) {
  if (!existsSync(xpi)) return [`no signed add-on ${basename(xpi)}: run the prepare-release workflow for ${version}`];
  const built = JSON.parse(readFileSync(join(builtDir, "manifest.json"), "utf8"));
  const bad = [];
  if (built.version !== version) bad.push(`the built add-on is version ${built.version}, expected ${version}`);
  const entries = execFileSync("unzip", ["-Z1", xpi], { encoding: "utf8" }).split("\n").filter(Boolean);
  if (!entries.includes("META-INF/mozilla.rsa")) bad.push("the add-on carries no Mozilla signature (META-INF/mozilla.rsa)");
  const unpack = (name) => execFileSync("unzip", ["-p", xpi, name], { maxBuffer: 64 * 1024 * 1024 });
  const packed = entries.filter((n) => !n.startsWith("META-INF/") && !n.endsWith("/"));
  const source = filesUnder(builtDir);
  for (const name of source) if (!packed.includes(name)) bad.push(`${name} is in the built add-on but not in the signed one`);
  for (const name of packed) {
    if (!source.includes(name)) { bad.push(`${name} is in the signed add-on but not in the built one`); continue; }
    if (name === "manifest.json") {
      // web-ext re-indents the manifest when it packs it, so compare what it says.
      try { assert.deepEqual(JSON.parse(unpack(name)), stagedManifest(built)); } catch { bad.push("manifest.json differs from the built one (plus update_url): the signed add-on is stale, bump the version and sign again"); }
    } else if (!unpack(name).equals(readFileSync(join(builtDir, name)))) {
      bad.push(`${name} differs from the built add-on: the signed add-on is stale, bump the version and sign again`);
    }
  }
  return bad;
}

/** The update manifest Firefox polls (the add-on's update_url points at the latest release's copy). */
export function updateManifest(addonId, version, sha256Hex) {
  return { addons: { [addonId]: { updates: [{ version, update_link: `${REPO_URL}/releases/download/v${version}/${xpiName(version)}`, update_hash: `sha256:${sha256Hex}` }] } } };
}

function cli(argv) {
  const [cmd, a, b] = argv;
  try {
    if (cmd === "stage" && a && b) {
      stage(resolve(a), resolve(b));
      console.log(`staged ${a} -> ${b} (update_url set)`);
    } else if (cmd === "verify" && a) {
      const i = argv.indexOf("--built");
      const built = i >= 0 ? resolve(argv[i + 1]) : join(root, "extension/dist/firefox");
      const bad = verify(join(root, "extension/signed", xpiName(a)), built, a);
      if (bad.length) { console.error(`FAIL: ${bad.join("\n      ")}`); process.exit(1); }
      console.log(`ok: ${xpiName(a)} is signed and is the built add-on`);
    } else if (cmd === "updates" && a && b) {
      const manifest = JSON.parse(readFileSync(join(root, "extension/manifest.firefox.json"), "utf8"));
      const digest = createHash("sha256").update(readFileSync(b)).digest("hex");
      process.stdout.write(`${JSON.stringify(updateManifest(manifest.browser_specific_settings.gecko.id, a, digest), null, 2)}\n`);
    } else {
      console.error("usage: firefox-addon.mjs stage <built-dir> <out-dir> | verify <version> [--built DIR] | updates <version> <xpi>");
      process.exit(2);
    }
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) cli(process.argv.slice(2));
