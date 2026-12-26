// Tests for scripts/firefox-addon.mjs:  node --test scripts/test/*.test.mjs
// A fake "signed" add-on is a zip that has META-INF/mozilla.rsa; the real signature is Mozilla's and is not checked here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { stage, stagedManifest, verify, updateManifest, UPDATE_URL, xpiName } from "../firefox-addon.mjs";

const haveZip = spawnSync("zip", ["-v"]).status === 0 && spawnSync("unzip", ["-v"]).status === 0;
const skip = haveZip ? false : "needs zip and unzip";

const MANIFEST = { manifest_version: 3, name: "x", version: "1.2.3", browser_specific_settings: { gecko: { id: "x@y.z", strict_min_version: "115.0" } } };

function built() {
  const dir = mkdtempSync(join(tmpdir(), "dh-ffaddon-"));
  mkdirSync(join(dir, "built/icons"), { recursive: true });
  writeFileSync(join(dir, "built/manifest.json"), `${JSON.stringify(MANIFEST, null, 2)}\n`);
  writeFileSync(join(dir, "built/background.js"), "console.log(1);\n");
  writeFileSync(join(dir, "built/icons/icon-48.png"), Buffer.from([137, 80, 78, 71, 0, 1, 2]));
  return dir;
}
// Zips a staged copy of the built add-on, adding the Mozilla signature file unless `unsigned`.
function sign(dir, { unsigned = false, mutate } = {}) {
  stage(join(dir, "built"), join(dir, "staged"));
  if (mutate) mutate(join(dir, "staged"));
  if (!unsigned) { mkdirSync(join(dir, "staged/META-INF"), { recursive: true }); writeFileSync(join(dir, "staged/META-INF/mozilla.rsa"), "sig"); }
  const xpi = join(dir, xpiName("1.2.3"));
  assert.equal(spawnSync("zip", ["-qr", xpi, "."], { cwd: join(dir, "staged") }).status, 0);
  return xpi;
}

test("the staged manifest gets the update_url and nothing else changes", () => {
  const m = stagedManifest(MANIFEST);
  assert.equal(m.browser_specific_settings.gecko.update_url, UPDATE_URL);
  assert.equal(m.browser_specific_settings.gecko.id, "x@y.z");
  assert.equal(m.browser_specific_settings.gecko.strict_min_version, "115.0");
  assert.equal(MANIFEST.browser_specific_settings.gecko.update_url, undefined, "the input is not modified");
  assert.throws(() => stagedManifest({ version: "1" }), /gecko\.id/);
});

test("a signed add-on that is the built one passes", { skip }, () => {
  const dir = built();
  try { assert.deepEqual(verify(sign(dir), join(dir, "built"), "1.2.3"), []); } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a missing file, a missing signature and a wrong version are each reported", { skip }, () => {
  const dir = built();
  try {
    assert.match(verify(join(dir, "nope.xpi"), join(dir, "built"), "1.2.3").join(), /no signed add-on nope\.xpi/);
    assert.match(verify(sign(dir, { unsigned: true }), join(dir, "built"), "1.2.3").join(), /no Mozilla signature/);
    assert.match(verify(sign(dir), join(dir, "built"), "9.9.9").join(), /built add-on is version 1\.2\.3, expected 9\.9\.9/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a signed add-on is stale when the source changed after signing, in a file or in the manifest", { skip }, () => {
  const dir = built();
  try {
    const xpi = sign(dir);
    writeFileSync(join(dir, "built/background.js"), "console.log(2);\n");
    assert.match(verify(xpi, join(dir, "built"), "1.2.3").join(), /background\.js differs/);
    writeFileSync(join(dir, "built/background.js"), "console.log(1);\n");
    writeFileSync(join(dir, "built/manifest.json"), `${JSON.stringify({ ...MANIFEST, name: "other" })}\n`);
    assert.match(verify(xpi, join(dir, "built"), "1.2.3").join(), /manifest\.json differs/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a file only in the signed add-on, or only in the built one, is reported", { skip }, () => {
  const dir = built();
  try {
    const extra = sign(dir, { mutate: (s) => writeFileSync(join(s, "evil.js"), "x") });
    assert.match(verify(extra, join(dir, "built"), "1.2.3").join(), /evil\.js is in the signed add-on but not in the built one/);
    const xpi = sign(dir);
    writeFileSync(join(dir, "built/new.js"), "x");
    assert.match(verify(xpi, join(dir, "built"), "1.2.3").join(), /new\.js is in the built add-on but not in the signed one/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the update manifest names the add-on, the release asset and the file's hash", () => {
  const u = updateManifest("x@y.z", "1.2.3", "ab".repeat(32));
  assert.deepEqual(Object.keys(u.addons), ["x@y.z"]);
  assert.deepEqual(u.addons["x@y.z"].updates, [{ version: "1.2.3", update_link: "https://github.com/all3n2601/deskhand-mcp/releases/download/v1.2.3/deskhand-firefox-1.2.3.xpi", update_hash: `sha256:${"ab".repeat(32)}` }]);
});

test("the real Firefox manifest has no update_url (a store-listed add-on must not), and a gecko id", () => {
  const m = JSON.parse(readFileSync(new URL("../../extension/manifest.firefox.json", import.meta.url), "utf8"));
  assert.equal(m.browser_specific_settings.gecko.update_url, undefined);
  assert.ok(m.browser_specific_settings.gecko.id);
});
