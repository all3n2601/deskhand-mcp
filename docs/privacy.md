# Privacy policy

*Last updated: 30 December 2026.*

deskhand is open-source software that runs on your own computer. The project does not operate a service, has no accounts, and **collects no data from you**. This page says what the software handles on your machine, and what it does and does not send anywhere. The browser extension has its own, more detailed page: [Extension privacy policy](extension-privacy.md).

Public link for this policy: <https://all3n2601.github.io/deskhand-mcp/privacy.html> (source: [`docs/privacy.md`](https://github.com/all3n2601/deskhand-mcp/blob/main/docs/privacy.md)).

## What the project collects

Nothing. There is no telemetry, analytics, crash reporting, automatic update check or account in deskhand, the `deskhand` command-line tool, the daemon, the MCP server, or the browser extension. The maintainers receive no data about you or your use of the software.

## What the software handles on your machine

deskhand lets an AI agent that **you** connect (an MCP client such as Claude Desktop or Cursor) read and operate apps on your computer. To do that it handles, locally:

- **What apps show.** The accessibility tree of an app (names, labels, values, text), screenshots, OCR text, window lists, menu items, the clipboard (only if you allow it), and web page content through the browser extension. This is returned to the MCP client that asked for it. What the client does with it afterwards (for example sending it to an AI model provider) is governed by that client and that provider's own privacy policy, not by deskhand. Choose clients and providers you trust, and use the policy flags (`--allow`, `--allow-sites`, `--deny-sites`, and the others in [Policy](policy.md)) to limit what an agent can see.
- **Secrets.** Password and one-time-code fields are not read. `type_secret` and `browser_request_credentials` take a value you provide and type it into the field without returning it to the agent or writing it to a log. See [Trust and control](trust.md).
- **A local audit log** (`audit.jsonl`, a hash-chained record of what the agent did: tool, app name, outcome, time). Text typed into an app is never written to it, only its length. You control its location and rotation, and can delete it. See [Audit log](audit-log.md).
- **Local state** such as policy files, recipes, traces you record with `deskhand record`, and a local socket the daemon listens on. All of it stays on your computer under your account.

## What leaves your machine

By default, once installed, nothing leaves your machine because of deskhand itself. Three things to know:

- **Installing through npm.** The `deskhand-mcp` npm launcher downloads the signed binary from this project's GitHub releases on its first run and checks its SHA-256 and Apple signature. That is an ordinary download request to GitHub (and npm, to install the launcher), which see your IP address under their own privacy policies. The project receives nothing from it. Installing from a release zip or building from source makes no such request from deskhand.
- **OpenTelemetry export** (opt-in, off unless you set `--otel-endpoint`). If you set an endpoint, the daemon pushes aggregate counters and latency histograms to a collector **you** choose. Payloads contain no app names, titles, typed text, secrets, clipboard text, URLs or file paths. Plain HTTP to a non-loopback host is refused unless you explicitly allow it. See [Observability](observability.md).
- **Anything your MCP client does.** The agent and model you connect see whatever the tools return. That is outside deskhand's control.

The browser extension makes no network requests at all; it talks only to the local `deskhand-browser-host` process through the browser's native-messaging API.

## Children

deskhand is a developer tool and is not directed at children.

## Your choices

You can stop deskhand at any time (press Escape twice, quit the process, or uninstall it), delete its local files and audit log, and remove the browser extension. Because the project holds no data about you, there is nothing to request or delete from the maintainers.

## Changes

If this policy changes, the new version is published in this repository with a new date, and the history is in git.

## Contact

Questions about privacy: open an issue at <https://github.com/all3n2601/deskhand-mcp/issues>. Security problems: use the private route in [SECURITY.md](https://github.com/all3n2601/deskhand-mcp/blob/main/SECURITY.md).
