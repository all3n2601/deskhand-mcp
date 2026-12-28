'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { targetFor, assetName, assetUrl, TEAM_ID } = require('./targets');
const { verifyChecksum } = require('./checksum');

/** Where the launcher looks for the binary: <package>/vendor/<key>/deskhand. */
function binaryPath(root, platform = process.platform, arch = process.arch) {
  return path.join(root, 'vendor', targetFor(platform, arch).key, 'deskhand');
}

/** Unzip with the system tool. macOS ships `unzip`; this only runs after the checksum has matched. */
function systemUnzip(zipFile, destDir) {
  const r = spawnSync('unzip', ['-o', '-q', zipFile, '-d', destDir], { stdio: ['ignore', 'ignore', 'inherit'] });
  if (r.status !== 0) throw new Error('unzip failed');
}

/**
 * Require the unpacked binary to be signed by our Developer ID team (macOS only; the launcher has no other
 * platform). A zip that someone swapped together with its .sha256 would pass the checksum but not this.
 */
function verifyDeveloperId(file, platform = process.platform) {
  if (platform !== 'darwin') return;
  const requirement = `anchor apple generic and certificate leaf[subject.OU] = "${TEAM_ID}"`;
  const r = spawnSync('/usr/bin/codesign', ['--verify', '--strict', `-R=${requirement}`, file], { encoding: 'utf8' });
  if (r.error || r.status !== 0) {
    throw new Error(`the binary is not signed by Apple Team ${TEAM_ID}: ${r.error ? r.error.message : (r.stderr || '').trim()}`);
  }
}

/**
 * The files a release zip carries, in the order they are put in place. `deskhand-browser-host` is what a browser
 * launches for the extension (`deskhand browser install` copies it from beside `deskhand`), so it must sit in the
 * same folder. `deskhand` goes last: it is the file the launcher looks for, so a run that dies halfway never
 * leaves a `deskhand` without its host.
 */
const BINARIES = ['deskhand-browser-host', 'deskhand'];

/** Find `name` in the unpacked folder (the zip keeps one parent folder, `stage/`). */
function findBinary(dir, name = 'deskhand') {
  for (const cand of [path.join(dir, name), path.join(dir, 'stage', name)]) {
    if (fs.existsSync(cand) && fs.lstatSync(cand).isFile()) return cand;
  }
  throw new Error(`the release zip does not contain a plain \`${name}\` file`);
}

/**
 * Download the release for this platform, verify it, and put the binary in place.
 *
 * The order is the point: the zip is fetched, the `.sha256` asset is fetched, the SHA-256 is compared, and
 * only if it matches is anything unpacked or made executable. On any mismatch (or a missing, empty or
 * mislabelled checksum) this throws and leaves no binary behind. `download(url) -> Promise<Buffer>` and
 * `extract(zipFile, dir)` are injected so tests run on local files with no network.
 */
async function install({ root, version, platform = process.platform, arch = process.arch, download, extract = systemUnzip, verifySignature = verifyDeveloperId, log = () => {} }) {
  const { key } = targetFor(platform, arch);
  const name = assetName(version, key);
  const zipUrl = assetUrl(version, name);
  const sumUrl = assetUrl(version, `${name}.sha256`);

  log(`downloading ${zipUrl}`);
  const zip = await download(zipUrl);
  log(`downloading ${sumUrl}`);
  const sumText = (await download(sumUrl)).toString('utf8');

  const hash = verifyChecksum(zip, sumText, name); // throws on mismatch: nothing below runs
  log(`SHA-256 ${hash} matches the release`);

  const dest = path.join(root, 'vendor', key);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'deskhand-'));
  try {
    const zipFile = path.join(work, name);
    fs.writeFileSync(zipFile, zip);
    const out = path.join(work, 'out');
    fs.mkdirSync(out);
    extract(zipFile, out);
    // Find and verify every file before any is installed: one that is missing or not ours installs nothing.
    const found = BINARIES.map((name) => [name, findBinary(out, name)]);
    for (const [, file] of found) verifySignature(file, platform); // throws: nothing is installed
    fs.mkdirSync(dest, { recursive: true });
    // Each is written beside its target and renamed into place, so two first runs at once (or a run that is
    // killed halfway) never leave a half-written binary where the launcher looks.
    for (const [name, file] of found) {
      const target = path.join(dest, name);
      const partial = `${target}.${process.pid}.tmp`;
      fs.copyFileSync(file, partial);
      fs.chmodSync(partial, 0o755);
      fs.renameSync(partial, target);
    }
    return path.join(dest, 'deskhand');
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

module.exports = { install, binaryPath, findBinary, verifyDeveloperId, BINARIES };
