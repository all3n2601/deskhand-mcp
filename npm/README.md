# deskhand

npm launcher for [Computer Use](https://github.com/all3n2601/deskhand), the open-source Deskhand MCP server. On first run it downloads the signed native binary for your platform from GitHub Releases and starts it over stdio.

```sh
claude mcp add deskhand -- npx -y deskhand
```

macOS (universal), Windows x64 and Linux x64/arm64 (glibc 2.39+, X11) are prebuilt. Elsewhere, build from source and set `COMPUTER_USE_BINARY` to the result. Full documentation: https://github.com/all3n2601/deskhand
