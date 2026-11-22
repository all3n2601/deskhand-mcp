# Embedding Deskhand in an app

An app can ship this binary inside its own bundle and run it under its own identity, so it never shares a browser bridge, agent-cursor app or native-messaging host with a standalone install on the same machine. Pass a profile, either as a JSON object or a path to a JSON file, with `--profile <json|file>` (any position) or `COMPUTER_USE_PROFILE`:

```json
{
  "name": "example-desktop",
  "envPrefix": "EXAMPLE_DESKTOP_",
  "agentCursorName": "ExampleAgentCursor",
  "agentCursorBundleId": "com.example.agent-cursor",
  "nativeHostNames": ["com.example.desktop"],
  "extensionIds": ["abcdefghijklmnopabcdefghijklmnop"],
  "nativeHostDescription": "Example desktop control bridge"
}
```

| Key                                        | Default                                                            | Meaning                                                                                              |
| ------------------------------------------ | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `name`                                     | none (standalone paths)                                            | Moves the support dir, bridge socket and Windows pipe under this name                                |
| `supportDir`                               | `~/Library/Application Support/deskhand`, `$XDG_DATA_HOME/deskhand`, `%LOCALAPPDATA%\deskhand` | Native-host wrapper, profile copy; on macOS also the bridge socket and a bare build's overlay app |
| `bridgeSocket`                             | `<supportDir>/bridge.sock` (macOS), `$XDG_RUNTIME_DIR/<name>/bridge.sock` (Linux), `<name>-bridge-<user>` pipe (Windows) | Where the MCP server and the Chrome relay meet                                     |
| `envPrefix`                                | none                                                               | Tunables are read as `<prefix>BROWSER`, `<prefix>AGENT_CURSOR`, … before `COMPUTER_USE_*`           |
| `agentCursorName` / `agentCursorBundleId`  | `DeskhandAgentCursor` / `dev.deskhand.agent-cursor`     | The pointer overlay's app, executable and window-class name, and its macOS bundle id                 |
| `historyDir`                               | none                                                               | Default `--root` for `computer-history`                                                              |
| `nativeHostNames` / `extensionIds`         | `dev.deskhand.desktop`, `dev.deskhand.embedded` / `gkfmmnlcnghnofeehbehnijclcinfhed` | What `install-native-host` registers, and for which extension. The first name is this identity's own; later ones are aliases, written only if no other installed app owns them |

Each of `supportDir`, `bridgeSocket`, `envPrefix`, `agentCursorName`, `agentCursorBundleId` and `historyDir` can also be overridden by `COMPUTER_USE_<SNAKE_CASE>` (for example `COMPUTER_USE_SUPPORT_DIR`), which wins over the profile. `deskhand identity` prints the resolved values.

- **Browser bridge.** Run `deskhand install-native-host` with the same profile. It writes a wrapper that relays Chrome into this identity's bridge (replaying the profile), and a host manifest for each name in every Chrome/Chromium profile directory (the registry on Windows). It rewrites nothing that is already current, so an app can call it on every launch.
- **Extension.** Use the stock extension (it connects to `dev.deskhand.embedded` and `dev.deskhand.desktop`), or build a variant with its own host names, tab-group title and key: `node scripts/build-extension.mjs --out <dir> --host com.example.desktop --group-title "Example" --key <base64>`. It prints the variant's extension id for `extensionIds`.
- **macOS permissions.** The MCP server is a bare executable, so Accessibility and Screen Recording are granted to the app that spawns it. Only the agent-cursor overlay has a bundle of its own; ship `<agentCursorName>.app` (a copy of the binary plus an `LSUIElement` Info.plist) beside the binary, or it is materialised under `supportDir` on first use.
