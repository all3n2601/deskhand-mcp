'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { resolveBinary, ensureBinary } = require('../lib/launch');
const { binaryPath } = require('../lib/install');

const launcher = path.join(__dirname, '..', 'bin', 'deskhand.js');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dh-npm-launch-'));

test('the downloaded binary is found by platform and arch', () => {
  const root = tmp();
  const bin = binaryPath(root, 'darwin', 'arm64');
  assert.throws(() => resolveBinary(root, {}, 'darwin', 'arm64'), /npm rebuild deskhand-mcp/);
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '');
  assert.equal(resolveBinary(root, {}, 'darwin', 'arm64'), bin);
});

test('DESKHAND_BIN wins over the downloaded binary', () => {
  assert.equal(resolveBinary('/nowhere', { DESKHAND_BIN: '/my/build' }, 'linux', 'x64'), '/my/build');
});

test('an unsupported platform is an error that says how to build from source', () => {
  assert.throws(() => resolveBinary('/nowhere', {}, 'linux', 'x64'), /from source/i);
});

test('the launcher runs the binary with the same arguments and exit code', () => {
  const dir = tmp();
  const fake = path.join(dir, 'fake-deskhand');
  fs.writeFileSync(fake, '#!/bin/sh\necho "args: $@"\nexit 7\n', { mode: 0o755 });
  const r = spawnSync(process.execPath, [launcher, 'mcp', '--allow', 'TextEdit'], { env: { ...process.env, DESKHAND_BIN: fake }, encoding: 'utf8' });
  assert.equal(r.status, 7);
  assert.equal(r.stdout.trim(), 'args: mcp --allow TextEdit');
});

test('the launcher passes stdin through (an MCP server reads it)', () => {
  const dir = tmp();
  const fake = path.join(dir, 'fake-deskhand');
  fs.writeFileSync(fake, '#!/bin/sh\nread line\necho "got: $line"\n', { mode: 0o755 });
  const r = spawnSync(process.execPath, [launcher, 'mcp'], { env: { ...process.env, DESKHAND_BIN: fake }, input: 'hello\n', encoding: 'utf8' });
  assert.equal(r.stdout.trim(), 'got: hello');
});

test('with no binary the launcher exits 127 and explains', (t) => {
  let present = false;
  try { present = fs.existsSync(binaryPath(path.join(__dirname, '..'))); } catch { /* unsupported platform: no binary can exist */ }
  if (present) return t.skip('a downloaded binary is installed in this checkout');
  const r = spawnSync(process.execPath, [launcher, 'doctor'], { env: { ...process.env, DESKHAND_BIN: '', DESKHAND_SKIP_DOWNLOAD: '1' }, encoding: 'utf8' });
  // on a supported platform the vendor folder is empty in a fresh checkout; elsewhere the platform error shows
  assert.equal(r.status, 127);
  assert.match(r.stderr, /deskhand: /);
});

// npm 11 skips the postinstall, so the first run fetches the binary (install is injected: no network here).
const pkgRoot = () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'deskhand-mcp', version: '9.9.9' }));
  return root;
};

test('a missing binary is fetched on the first run, for this version, and logged', async () => {
  const root = pkgRoot();
  const calls = [];
  const logs = [];
  const install = async (o) => { calls.push(o); return '/installed/deskhand'; };
  const got = await ensureBinary(root, { env: {}, platform: 'darwin', arch: 'arm64', install, log: (m) => logs.push(m) });
  assert.equal(got, '/installed/deskhand');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].version, '9.9.9');
  assert.equal(calls[0].root, root);
  assert.match(logs.join('\n'), /first run/);
});

test('an installed binary is used without downloading anything', async () => {
  const root = pkgRoot();
  const bin = binaryPath(root, 'darwin', 'arm64');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '');
  const install = async () => { throw new Error('must not download'); };
  assert.equal(await ensureBinary(root, { env: {}, platform: 'darwin', arch: 'arm64', install }), bin);
});

test('DESKHAND_BIN and DESKHAND_SKIP_DOWNLOAD never download', async () => {
  const install = async () => { throw new Error('must not download'); };
  assert.equal(await ensureBinary(pkgRoot(), { env: { DESKHAND_BIN: '/mine' }, platform: 'darwin', arch: 'arm64', install }), '/mine');
  await assert.rejects(ensureBinary(pkgRoot(), { env: { DESKHAND_SKIP_DOWNLOAD: '1' }, platform: 'darwin', arch: 'arm64', install }), /no deskhand binary/);
});

test('an unsupported platform is the build-from-source error, not a download', async () => {
  const install = async () => { throw new Error('must not download'); };
  await assert.rejects(ensureBinary(pkgRoot(), { env: {}, platform: 'linux', arch: 'x64', install }), /from source/i);
});

test('a failed download keeps the explanation and adds why it failed', async () => {
  const install = async () => { throw new Error('GET https://x answered 404'); };
  await assert.rejects(ensureBinary(pkgRoot(), { env: {}, platform: 'darwin', arch: 'arm64', install }),
    (e) => /npm rebuild deskhand-mcp/.test(e.message) && /automatic download failed: GET https:\/\/x answered 404/.test(e.message));
});

test('every npm command the missing-binary message gives names this package', () => {
  const name = require('../package.json').name;
  let msg = '';
  try { resolveBinary(tmp(), {}, 'darwin', 'arm64'); } catch (e) { msg = e.message; }
  const names = [...msg.matchAll(/npm (?:install -g|rebuild) ([\w@/-]+)/g)].map((m) => m[1]);
  assert.ok(names.length >= 2, msg);
  for (const n of names) assert.equal(n, name);
  assert.ok(msg.includes(`--allow-scripts=${name}`), msg);
});
