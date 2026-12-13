# deskhand-mcp

**Deskhand MCP lets an AI agent use your computer while you keep using it.**

It is an [MCP](https://modelcontextprotocol.io) server for coding agents (Claude Code, Codex, T3 Code, Cursor, or any MCP client over stdio). The agent reads apps through their accessibility trees and acts by element id, and the `browser_*` tools work in tabs of the Chrome or Firefox (Zen) you already use, with your logins.

This package is the launcher. On first run it downloads the native binary for your platform from [GitHub Releases](https://github.com/all3n2601/deskhand-mcp/releases/latest) and starts it over stdio. Nothing to build or install first.

## Quick start

Register it with your agent:

```sh
# Claude Code. Add `--scope user` to register it for every project.
claude mcp add deskhand -- npx -y deskhand-mcp
```

```toml
# Codex: ~/.codex/config.toml
[mcp_servers.deskhand]
command = "npx"
args = ["-y", "deskhand-mcp"]
```

```json
// Cursor: ~/.cursor/mcp.json
{ "mcpServers": { "deskhand": { "command": "npx", "args": ["-y", "deskhand-mcp"] } } }
```

On macOS, grant permissions once, then check the setup:

```sh
npx -y deskhand-mcp request-permissions   # Accessibility and Screen Recording
npx -y deskhand-mcp doctor                # JSON report: permissions, bridges, extensions
```

To use your browser, add its extension and run `npx -y deskhand-mcp install-native-host`. The steps for Chrome and Zen are in the [browser control section](https://github.com/all3n2601/deskhand-mcp#browser-control-chrome-and-firefox) of the main README. Apps work without this step.

## What the launcher does

- Downloads `deskhand-macos-universal.zip`, `deskhand-windows-x64.zip` or `deskhand-linux-<arch>.tar.gz` for this package's version from the matching GitHub release.
- Keeps it in `~/.cache/deskhand/<version>` (`%LOCALAPPDATA%\deskhand` on Windows). Later runs start straight away.
- Set `COMPUTER_USE_BINARY` to run a binary you built instead.

## Platforms

macOS is the platform Deskhand is built and tested on. Windows and Linux builds are published and their unit tests pass, but they have not been run against a real Windows or Linux desktop, so treat them as less proven.

## Names

The package is `deskhand-mcp`. The `deskhand` name on npm belongs to an unrelated project. The server is also listed in the MCP Registry as `io.github.all3n2601/deskhand-mcp`.

## More

- [Full documentation and README](https://github.com/all3n2601/deskhand-mcp)
- [Troubleshooting](https://github.com/all3n2601/deskhand-mcp/blob/main/docs/troubleshooting.md)
- [Changelog](https://github.com/all3n2601/deskhand-mcp/blob/main/CHANGELOG.md)
- [Site](https://all3n2601.github.io/deskhand-mcp/)
- [Report an issue](https://github.com/all3n2601/deskhand-mcp/issues)

Apache-2.0.
