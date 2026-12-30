# deskhand-mcp

The launcher for **deskhand**, a computer-use engine for AI agents. It reads and operates desktop apps through the accessibility tree, checks every write by reading it back, and puts policy, approvals and an audit log between the agent and your machine. It speaks the [Model Context Protocol](https://modelcontextprotocol.io) over stdio.

```sh
npm install -g deskhand-mcp
deskhand doctor                                      # checks Accessibility and Screen Recording
claude mcp add deskhand -- deskhand mcp --allow TextEdit,Notes
```

Or run it without installing: `npx -y deskhand-mcp mcp --allow TextEdit,Notes`.

Needs macOS and Node 18 or later. Switch on **Accessibility** for the app that launches deskhand (your terminal, or your MCP client) in System Settings > Privacy & Security, then restart that app. The full steps, the flags and the policy file are in the [README](https://github.com/all3n2601/deskhand-mcp#get-started) and the [quick start](https://github.com/all3n2601/deskhand-mcp/blob/main/docs/quickstart.md).

## What this package does

- It holds no engine code. It downloads the release zip and its `.sha256` for this exact version from [GitHub Releases](https://github.com/all3n2601/deskhand-mcp/releases), **verifies the SHA-256 and refuses on a mismatch**, requires the binaries to be signed by Apple Team `Y95S4NY8AF`, and unpacks them to `vendor/`.
- `bin/deskhand.js` runs that binary with your arguments (`DESKHAND_BIN` overrides which binary).
- npm 11 and later skip install scripts, so the binary is fetched on the first run if the postinstall did not (progress on stderr, because stdout is the MCP stream). `npm install -g deskhand-mcp --allow-scripts=deskhand-mcp` fetches it at install time. If the download fails, the launcher exits 127 and says why.
- Only macOS (arm64 and x64, one universal binary) has a prebuilt release. On Linux and Windows, [build from source](https://github.com/all3n2601/deskhand-mcp#build-from-source).
- It installs both files from the zip, `deskhand` and `deskhand-browser-host` (the native host the browser extension needs), side by side, each checked against the same Apple Team ID. Version 0.13.2 installs only `deskhand`: see [Browsers](https://github.com/all3n2601/deskhand-mcp#browsers) for that case.
- No runtime dependencies. Tests: `npm test` (Node 18+, no network). `server.json` is the MCP registry entry for this package. How a release is cut is in [docs/releasing.md](../docs/releasing.md).
- Privacy and terms: [privacy policy](https://github.com/all3n2601/deskhand-mcp/blob/main/docs/privacy.md), [terms of service](https://github.com/all3n2601/deskhand-mcp/blob/main/docs/terms.md). The launcher's only network use is the one-time binary download from GitHub releases.
