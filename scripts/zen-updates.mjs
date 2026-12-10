// Builds zen-updates.json, the update manifest the Zen add-on polls
// (manifest.json's update_url points at its releases/latest/download copy).
//
//   node scripts/zen-updates.mjs <version> <path to the signed .xpi> > zen-updates.json
import crypto from "node:crypto";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const ADDON_ID = "deskhand-zen@all3n2601.github.io";
const REPO = "https://github.com/all3n2601/deskhand-mcp";

export function updateManifest(version, sha256Hex) {
  return {
    addons: {
      [ADDON_ID]: {
        updates: [
          {
            version,
            update_link: `${REPO}/releases/download/v${version}/deskhand-zen-${version}.xpi`,
            update_hash: `sha256:${sha256Hex}`,
          },
        ],
      },
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [version, xpi] = process.argv.slice(2);
  if (!version || !xpi) {
    console.error("usage: node scripts/zen-updates.mjs <version> <path to xpi>");
    process.exit(2);
  }
  const digest = crypto.createHash("sha256").update(fs.readFileSync(xpi)).digest("hex");
  process.stdout.write(`${JSON.stringify(updateManifest(version, digest), null, 2)}\n`);
}
