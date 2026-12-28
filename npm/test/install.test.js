'use strict';
// No network: `download` reads from an in-memory "release", and `extract` is a stand-in for unzip.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { install, binaryPath, verifyDeveloperId } = require('../lib/install');
const { sha256Hex } = require('../lib/checksum');
const { assetName, assetUrl, targetFor } = require('../lib/targets');
const { httpsGet } = require('../lib/download');

const VERSION = '0.0.1';
const NAME = assetName(VERSION, 'macos');
const ZIP = Buffer.from('PK pretend zip bytes');

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'dh-npm-test-')); }

/** A fake release: url -> bytes. Anything else is a 404. Records every URL asked for. */
function release(files) {
  const asked = [];
  const download = async (url) => {
    asked.push(url);
    if (!(url in files)) throw new Error(`GET ${url} answered 404`);
    return Buffer.from(files[url]);
  };
  return { download, asked };
}

/** The "unzip": writes a plain executable file where the real zip would put it. */
const fakeExtract = (zipFile, dir) => {
  assert.ok(fs.existsSync(zipFile));
  fs.mkdirSync(path.join(dir, 'stage'));
  fs.writeFileSync(path.join(dir, 'stage', 'deskhand'), '#!/bin/sh\necho fake deskhand\n');
  fs.writeFileSync(path.join(dir, 'stage', 'deskhand-browser-host'), '#!/bin/sh\necho fake host\n');
};

/** The fake binary is not signed; signature checking has its own tests below. */
const noVerify = () => {};

const good = () => ({
  [assetUrl(VERSION, NAME)]: ZIP,
  [assetUrl(VERSION, `${NAME}.sha256`)]: `${sha256Hex(ZIP)}  ${NAME}\n`,
});

test('installs the binary when the checksum matches', async () => {
  const root = tmp();
  const { download, asked } = release(good());
  const bin = await install({ root, version: VERSION, platform: 'darwin', arch: 'arm64', download, extract: fakeExtract, verifySignature: noVerify });
  assert.equal(bin, binaryPath(root, 'darwin', 'arm64'));
  assert.ok(fs.statSync(bin).mode & 0o100, 'executable');
  assert.deepEqual(asked, [assetUrl(VERSION, NAME), assetUrl(VERSION, `${NAME}.sha256`)]);
  assert.ok(asked.every((u) => u.startsWith('https://github.com/all3n2601/deskhand-mcp/releases/download/v0.0.1/')));
});

test('installs the browser host beside deskhand, both executable, so `deskhand browser install` finds it', async () => {
  const root = tmp();
  const bin = await install({ root, version: VERSION, platform: 'darwin', arch: 'arm64', download: release(good()).download, extract: fakeExtract, verifySignature: noVerify });
  const host = path.join(path.dirname(bin), 'deskhand-browser-host');
  assert.equal(fs.readFileSync(host, 'utf8'), '#!/bin/sh\necho fake host\n');
  assert.ok(fs.statSync(host).mode & 0o100, 'host executable');
  assert.deepEqual(fs.readdirSync(path.dirname(bin)).sort(), ['deskhand', 'deskhand-browser-host'], 'no temp files left');
});

test('a zip without the browser host installs nothing', async () => {
  const root = tmp();
  const noHost = (zipFile, dir) => { fakeExtract(zipFile, dir); fs.rmSync(path.join(dir, 'stage', 'deskhand-browser-host')); };
  await assert.rejects(
    install({ root, version: VERSION, platform: 'darwin', arch: 'arm64', download: release(good()).download, extract: noHost, verifySignature: noVerify }),
    /deskhand-browser-host/);
  assert.equal(fs.existsSync(path.join(root, 'vendor')), false);
});

test('a host not signed by our team installs nothing, not even deskhand', async () => {
  const root = tmp();
  const refuseHost = (file) => { if (path.basename(file) === 'deskhand-browser-host') throw new Error('not signed by Apple Team'); };
  await assert.rejects(
    install({ root, version: VERSION, platform: 'darwin', arch: 'arm64', download: release(good()).download, extract: fakeExtract, verifySignature: refuseHost }),
    /not signed/);
  assert.equal(fs.existsSync(path.join(root, 'vendor')), false);
});

test('REFUSES on a checksum mismatch: nothing is unpacked and no binary is left behind', async () => {
  const root = tmp();
  const files = good();
  files[assetUrl(VERSION, `${NAME}.sha256`)] = `${sha256Hex(Buffer.from('something else'))}  ${NAME}\n`;
  const { download } = release(files);
  let extracted = false;
  await assert.rejects(
    install({ root, version: VERSION, platform: 'darwin', arch: 'arm64', download, extract: (...a) => { extracted = true; fakeExtract(...a); } }),
    /SHA-256 mismatch/);
  assert.equal(extracted, false, 'must not unpack an unverified download');
  assert.equal(fs.existsSync(path.join(root, 'vendor')), false, 'must leave no binary');
});

test('an existing good binary survives a refused update', async () => {
  const root = tmp();
  await install({ root, version: VERSION, platform: 'darwin', arch: 'arm64', download: release(good()).download, extract: fakeExtract, verifySignature: noVerify });
  const bin = binaryPath(root, 'darwin', 'arm64');
  const before = fs.readFileSync(bin, 'utf8');
  const bad = good();
  bad[assetUrl(VERSION, NAME)] = 'tampered';
  await assert.rejects(install({ root, version: VERSION, platform: 'darwin', arch: 'arm64', download: release(bad).download, extract: fakeExtract }), /mismatch/);
  assert.equal(fs.readFileSync(bin, 'utf8'), before);
});

test('refuses when the release has no checksum asset', async () => {
  const root = tmp();
  const files = good();
  delete files[assetUrl(VERSION, `${NAME}.sha256`)];
  await assert.rejects(install({ root, version: VERSION, platform: 'darwin', arch: 'arm64', download: release(files).download, extract: fakeExtract }), /404/);
  assert.equal(fs.existsSync(path.join(root, 'vendor')), false);
});

test('refuses an empty or mislabelled checksum asset', async () => {
  for (const text of ['', `${sha256Hex(ZIP)}  not-our-file.zip\n`]) {
    const root = tmp();
    const files = good();
    files[assetUrl(VERSION, `${NAME}.sha256`)] = text;
    await assert.rejects(install({ root, version: VERSION, platform: 'darwin', arch: 'arm64', download: release(files).download, extract: fakeExtract }));
    assert.equal(fs.existsSync(path.join(root, 'vendor')), false);
  }
});

test('says what to do on a platform with no release', () => {
  assert.throws(() => targetFor('linux', 'x64'), /build it from source/i);
  assert.throws(() => targetFor('darwin', 'ia32'), /no prebuilt/);
});

test('refuses odd version strings (they end up in a URL)', () => {
  assert.throws(() => assetName('1.0.0/../../evil', 'macos'), /odd version/);
  assert.throws(() => assetUrl('1.0.0?x=y', 'a.zip'), /odd version/);
  assert.equal(assetUrl('0.12.2', 'deskhand-0.12.2-macos.zip'), 'https://github.com/all3n2601/deskhand-mcp/releases/download/v0.12.2/deskhand-0.12.2-macos.zip');
});

test('versions are X.Y.Z with an optional pre-release, nothing else', () => {
  for (const v of ['0.0.1', '1.2.3', '0.1.0-rc.1', '0.1.0-rc-1', '2.0.0-alpha.2.beta-3']) {
    assert.equal(assetName(v, 'macos'), `deskhand-${v}-macos.zip`, v);
  }
  for (const v of ['1.2', '1.2.3.4', '1.2.3-', '1.2.3-rc..1', '1.2.3-rc.', '1.2.3+build.5', 'v1.2.3', '1.2.3-rc_1', '1.2.3-rc/..', '']) {
    assert.throws(() => assetName(v, 'macos'), /odd version/, JSON.stringify(v));
  }
});

test('the real downloader refuses plain http before it connects', async () => {
  await assert.rejects(httpsGet('http://example.com/x'), /non-HTTPS/);
});

test('a binary not signed by our team is refused after the checksum matched, and nothing is installed', async () => {
  const root = tmp();
  const refuse = () => { throw new Error('the binary is not signed by Apple Team Y95S4NY8AF'); };
  await assert.rejects(
    install({ root, version: VERSION, platform: 'darwin', arch: 'arm64', download: release(good()).download, extract: fakeExtract, verifySignature: refuse }),
    /not signed by Apple Team/);
  assert.equal(fs.existsSync(binaryPath(root, 'darwin', 'arm64')), false);
});

test('the signature check runs on the unpacked binary, for the platform being installed', async () => {
  const seen = [];
  await install({ root: tmp(), version: VERSION, platform: 'darwin', arch: 'arm64', download: release(good()).download, extract: fakeExtract,
    verifySignature: (file, platform) => seen.push([path.basename(file), platform]) });
  assert.deepEqual(seen, [['deskhand-browser-host', 'darwin'], ['deskhand', 'darwin']]);
});

test('the real check refuses an unsigned file on macOS and does nothing elsewhere', (t) => {
  const file = path.join(tmp(), 'deskhand');
  fs.writeFileSync(file, '#!/bin/sh\n');
  fs.chmodSync(file, 0o755);
  assert.doesNotThrow(() => verifyDeveloperId(file, 'linux'));
  if (process.platform !== 'darwin') return t.skip('codesign only exists on macOS');
  assert.throws(() => verifyDeveloperId(file, 'darwin'), /not signed by Apple Team/);
});
