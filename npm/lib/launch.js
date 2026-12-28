'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { binaryPath } = require('./install');

/** The binary to run: $DESKHAND_BIN if set (for a build you made yourself), else the downloaded one. */
function resolveBinary(root, env = process.env, platform = process.platform, arch = process.arch) {
  if (env.DESKHAND_BIN) return env.DESKHAND_BIN;
  const bin = binaryPath(root, platform, arch);
  if (!fs.existsSync(bin)) {
    throw Object.assign(new Error(`no deskhand binary at ${bin}. Run \`npm rebuild deskhand-mcp\` to download it (npm 11 and later skip a package's install scripts unless you allow them: \`npm install -g deskhand-mcp --allow-scripts=deskhand-mcp\`), or set DESKHAND_BIN to one you built (cargo build --release -p deskhand-cli).`), { code: 'NO_BINARY' });
  }
  return bin;
}

/**
 * The binary to run, fetching it first if it is not there. npm 11 and later skip a package's install scripts
 * unless the person allows them, so `npx deskhand-mcp mcp` can start with no binary: the first run downloads it
 * (the same verified install the postinstall does: zip and .sha256 fetched, SHA-256 compared, nothing unpacked
 * on a mismatch). Progress goes to `log` (stderr: stdout is the MCP stream). Only a missing binary on a
 * supported platform downloads; DESKHAND_BIN and DESKHAND_SKIP_DOWNLOAD are honoured, and an unsupported
 * platform is still the "build from source" error.
 */
async function ensureBinary(root, { env = process.env, platform = process.platform, arch = process.arch, install, download, log = () => {} } = {}) {
  try {
    return resolveBinary(root, env, platform, arch);
  } catch (e) {
    if (e.code !== 'NO_BINARY' || env.DESKHAND_SKIP_DOWNLOAD) throw e;
    const { version } = require(path.join(root, 'package.json'));
    log(`first run: fetching deskhand ${version} (one time, checked against its published SHA-256)`);
    try {
      return await install({ root, version, platform, arch, download, log });
    } catch (err) {
      throw new Error(`${e.message}\nThe automatic download failed: ${err.message}`);
    }
  }
}

module.exports = { resolveBinary, ensureBinary, defaultRoot: path.join(__dirname, '..') };
