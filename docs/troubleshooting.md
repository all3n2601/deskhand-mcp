# Troubleshooting

Start with the health check, then find your symptom below.

| Platform | Command |
| -------- | ------- |
| macOS | `npx -y deskhand-mcp doctor` (or `deskhand doctor` from a build) prints a JSON report: permissions, Chrome and Zen bridges, native-host manifests, stray processes, and recommendations. |
| Windows, Linux | `deskhand check-native-host` looks the Chrome host up the way Chrome does and names the step that would fail. |

The support directory is `~/Library/Application Support/deskhand` on macOS. `deskhand identity` prints it.

## "Chrome's native host is not connected"

The browser tools talk to Chrome through the Deskhand extension, which starts a small native host. This error means no host is connected right now. Work down the list.

1. **Is Chrome running, with the extension enabled?** The host only exists while Chrome does. Chrome itself starts it, so nothing happens in the background until Chrome is open. After launch it can take up to about 20 seconds to connect.
2. **Let it retry before you reload anything.** The extension reconnects by itself: quick retries at 1, 2, 4, 8 and 16 seconds, then once a minute from an alarm, and opening a page wakes it. Reloading the extension at `chrome://extensions` is the last resort, not the first.
3. **Run `doctor`.** If it reports the extension and server on different versions, reload the extension so it matches the binary.
4. **Check the host is installed.** Run `deskhand install-native-host` again. It writes the native-messaging manifests and the wrapper scripts, and copies the binary to `<support dir>/deskhand` when it was running from `~/Desktop`, `~/Documents` or `~/Downloads`.
5. **Read the host log.** `<support dir>/native-host.log` records every host start (time, process and parent ids), the bridge connection, and the reason each host exited. A start with no "connected to the bridge" line means no server owns the bridge, so start your agent first. A start that never logs at all means Chrome could not launch the wrapper: check that `<support dir>/native-host` exists and that the binary it runs does too.

### The host starts and then hangs (macOS)

Chrome refused to run the host, or it never logged a start. The usual cause is a wrapper that points at a binary inside `~/Desktop`, `~/Documents` or `~/Downloads`. macOS protects those folders, and a process Chrome launches there can stall before it runs any code. `install-native-host` avoids this by running a copy kept in the support directory, so re-run it after you rebuild or move the binary.

### Windows

Two causes look fine from the inside. An installer run by an MSIX-packaged app writes to a private copy of the registry and `%LOCALAPPDATA%` that Chrome never reads, and one run by a sandbox with its own Windows account writes to that account's registry. `check-native-host` detects both. Run `install-native-host` again from your own terminal. See [browser-tools.md](browser-tools.md#chrome-native-messaging-troubleshooting).

## Zen (Firefox) does not connect

- Install the signed add-on, `deskhand-zen-<version>.xpi`, from the [latest release](https://github.com/all3n2601/deskhand-mcp/releases/latest) and run `deskhand install-native-host`. A signed add-on survives restarts; one loaded from `about:debugging` is temporary and disappears when the browser closes.
- Pass `browser: "zen"` to the browser tools. Zen has its own socket, so Chrome and Zen connect independently.
- The add-on was built and tested on Zen. Other Firefox builds are untested.
- `doctor` reports whether Zen is connected and which add-on version it sees.

## Tools return `foreground_required`

Background-only mode (`COMPUTER_USE_BACKGROUND_ONLY=1`) refused an action that would move your pointer, take focus or open a window. This is the guarantee working. Use a tool that does not need the foreground, or do that step yourself. See [reliability.md](reliability.md).

## macOS permissions

Deskhand needs Accessibility and Screen Recording. `deskhand request-permissions` asks for both, and `doctor` reports which is missing.

## `npx -y deskhand-mcp` fails to start

The launcher downloads the binary for your platform and version on first run, then caches it. If the download fails, check that you can reach github.com. `COMPUTER_USE_BINARY` points the launcher at a binary you already have. The unrelated `deskhand` package on npm is not this project; the package is `deskhand-mcp`.

## Reporting a bug

Open an issue with the bug form and include: your OS and version, the Deskhand version (the release you downloaded, or `npm ls deskhand-mcp`), the `doctor` report, and the last lines of `native-host.log`. Remove anything private first. Report security problems privately, as described in [SECURITY.md](../SECURITY.md).
