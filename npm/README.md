# deskhand (npm launcher, unpublished scaffold)

**This package is not published.** It is a skeleton for `npx deskhand-mcp mcp`, kept here so the download-and-verify logic is reviewed and tested before anything ships. `package.json` is `"private": true`. See [docs/releasing.md](../docs/releasing.md) for what the owner must do to publish it.

- `lib/postinstall.js` downloads the release zip and its `.sha256` for this version from GitHub Releases, **verifies the SHA-256, and refuses on mismatch**, then unpacks the binary to `vendor/`.
- `bin/deskhand.js` runs that binary with your arguments (`DESKHAND_BIN` overrides which binary).
- No runtime dependencies; tests: `npm test` (Node 18+, no network).
- `server.json` is the MCP registry entry for this package.

**npm 11 and later skip install scripts**, so the binary is fetched on the first run if the postinstall did not (progress on stderr, checked against the release's SHA-256, and required to be signed by Apple Team `Y95S4NY8AF` before it is installed). If that download fails, the launcher exits 127 and says why; `npm install -g deskhand-mcp --allow-scripts=deskhand-mcp` also fetches it at install time.

Until it is published, build from source: see [docs/quickstart.md](../docs/quickstart.md).
