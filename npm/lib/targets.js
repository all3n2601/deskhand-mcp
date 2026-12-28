'use strict';
// Which release asset belongs to which platform. Only macOS has a signed release today (the zip is one
// universal binary for arm64 and x86_64: scripts/release-macos.sh). Other platforms get a clear message.

const REPO = 'all3n2601/deskhand-mcp';

// The Apple Team ID the release binaries are signed with (the part in brackets of the Developer ID name). The
// .sha256 comes from the same release as the zip, so on its own it proves the download is intact, not who made
// it; the installer also requires this signer before it installs anything.
const TEAM_ID = 'Y95S4NY8AF';

const TARGETS = {
  darwin: { key: 'macos', archs: ['arm64', 'x64'] },
};

/** `{key}` for a supported platform/arch, or throws an Error that says what to do instead. */
function targetFor(platform, arch) {
  const t = TARGETS[platform];
  if (!t || !t.archs.includes(arch)) {
    throw new Error(
      `no prebuilt deskhand for ${platform}/${arch}. Build it from source instead: ` +
      `https://github.com/${REPO}#build-from-source (cargo build --release -p deskhand-cli)`);
  }
  return { key: t.key };
}

// X.Y.Z with an optional pre-release (1.2.3-rc.1); the same pattern as scripts/check-versions.mjs and
// scripts/release-macos.sh.
const VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/** The zip asset's name, as scripts/release-macos.sh writes it. The version is held to a plain pattern. */
function assetName(version, key) {
  if (!VERSION_RE.test(version)) throw new Error(`refusing odd version ${JSON.stringify(version)}`);
  return `deskhand-${version}-${key}.zip`;
}

/** The HTTPS URL of a release asset on GitHub. The only place a download may come from. */
function assetUrl(version, name) {
  if (!VERSION_RE.test(version)) throw new Error(`refusing odd version ${JSON.stringify(version)}`);
  return `https://github.com/${REPO}/releases/download/v${version}/${name}`;
}

module.exports = { REPO, TEAM_ID, targetFor, assetName, assetUrl, VERSION_RE };
