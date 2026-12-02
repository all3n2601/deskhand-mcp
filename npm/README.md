# deskhand-mcp

npm launcher for [Deskhand MCP](https://github.com/all3n2601/deskhand-mcp), the open-source computer-use MCP server. On first run it downloads the native binary for your platform from GitHub Releases and starts it over stdio.

Run it from any MCP client with `npx -y deskhand-mcp`. The first run downloads `deskhand-macos-universal.zip`, `deskhand-windows-x64.zip` or `deskhand-linux-<arch>.tar.gz` for this package's version from the GitHub release into `~/.cache/deskhand/<version>` (`%LOCALAPPDATA%\deskhand` on Windows); later runs start straight away. Set `COMPUTER_USE_BINARY` to run a binary you built instead. The `deskhand` name on npm belongs to an unrelated project, so use `deskhand-mcp`.

Full documentation: https://github.com/all3n2601/deskhand-mcp
