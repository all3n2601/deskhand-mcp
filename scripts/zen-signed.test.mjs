// The signed Zen add-on must be the add-on in firefox-extension/: same version,
// same bytes. A release that ships a stale signed file would install an old
// build, and Mozilla signs each version once, so the fix is always a version bump.
//
//   node scripts/zen-signed.test.mjs
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = path.join(root, "firefox-extension");
const manifest = JSON.parse(fs.readFileSync(path.join(source, "manifest.json"), "utf8"));
const xpi = path.join(source, "signed", `deskhand-zen-${manifest.version}.xpi`);
const fail = (message) => {
  console.error(`FAIL: ${message}`);
  process.exit(1);
};

if (!fs.existsSync(xpi)) {
  fail(`no signed add-on for version ${manifest.version}: sign it (see README) or revert the version bump`);
}
const entries = execFileSync("unzip", ["-Z1", xpi], { encoding: "utf8" }).split("\n").filter(Boolean);
if (!entries.includes("META-INF/mozilla.rsa")) fail("the add-on carries no Mozilla signature");
const unpack = (name) => execFileSync("unzip", ["-p", xpi, name], { maxBuffer: 64 * 1024 * 1024 });

const packed = entries.filter((name) => !name.startsWith("META-INF/") && !name.endsWith("/"));
for (const name of packed) {
  const original = path.join(source, name);
  if (!fs.existsSync(original)) fail(`${name} is in the signed add-on but not in firefox-extension/`);
  const stale = () =>
    fail(`${name} differs from firefox-extension/${name}: the signed add-on is stale, bump the version and sign again`);
  if (name === "manifest.json") {
    // web-ext re-indents the manifest while packing, so compare what it says.
    try {
      assert.deepEqual(JSON.parse(unpack(name)), manifest);
    } catch {
      stale();
    }
  } else if (!unpack(name).equals(fs.readFileSync(original))) {
    stale();
  }
}
for (const required of ["manifest.json", "background.js", "page-scripts.js"]) {
  if (!packed.includes(required)) fail(`the signed add-on is missing ${required}`);
}
console.log(`ok: ${path.basename(xpi)} is signed and matches firefox-extension/ (${packed.length} files)`);
