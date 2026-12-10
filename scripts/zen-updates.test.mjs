// The Zen add-on's update manifest: Firefox-family browsers poll it to find new versions.
//
//   node scripts/zen-updates.test.mjs
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { updateManifest } from "./zen-updates.mjs";

const hex = "ab".repeat(32);
assert.deepEqual(updateManifest("0.12.0", hex), {
  addons: {
    "deskhand-zen@all3n2601.github.io": {
      updates: [
        {
          version: "0.12.0",
          update_link:
            "https://github.com/all3n2601/deskhand-mcp/releases/download/v0.12.0/deskhand-zen-0.12.0.xpi",
          update_hash: `sha256:${hex}`,
        },
      ],
    },
  },
});

// The CLI hashes the given file.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zen-updates-"));
const xpi = path.join(dir, "deskhand-zen-0.12.0.xpi");
fs.writeFileSync(xpi, "not really an xpi");
const digest = crypto.createHash("sha256").update(fs.readFileSync(xpi)).digest("hex");
const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "zen-updates.mjs");
const out = JSON.parse(execFileSync("node", [script, "0.12.0", xpi], { encoding: "utf8" }));
assert.deepEqual(out, updateManifest("0.12.0", digest));
fs.rmSync(dir, { recursive: true });
console.log("zen-updates tests passed");
