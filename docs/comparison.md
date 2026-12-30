# deskhand compared with other computer-use tools

Written 29 December 2026. Every fact about another project below comes from that project's own repository, README or documentation, read on that date (the links are at the end). Star counts are GitHub's, taken the same day. Where a project's documents do not say, the cell says **not found in docs**: we looked and did not find it, which is not the same as "no". Things about deskhand come from this repository ([trust](trust.md), [policy](policy.md), [tools](tools.md)).

Projects change quickly: if a row is out of date, [open an issue](https://github.com/all3n2601/deskhand-mcp/issues) with a link.

## The short version

- deskhand is built for **a person who has to say what an agent may touch, approve the risky parts and check afterwards**: policy and approvals the model cannot change, a stored-secret path the model never sees, writes read back, a hash-chained audit log.
- It is **not** the most capable or the most widely used project here. [Munim Computer Use](https://github.com/munimtechnologies/munim-computer-use) and [Cua Driver](https://github.com/trycua/cua) work on all three desktop platforms with signed or scripted installs and can act in the background without bringing an app forward. deskhand's signed download is macOS only, and its pointer tools work in the background only on macOS ([limits](../README.md#limits)).
- For the browser alone, [Playwright MCP](https://github.com/microsoft/playwright-mcp), [Browser Use](https://github.com/browser-use/browser-use) and [Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp) are much more widely used. deskhand's browser tools exist so one agent can use desktop apps and signed-in browser pages under the same rules.

## Desktop and browser tools side by side

| | deskhand | Munim Computer Use | Cua Driver | Windows-MCP | Peekaboo |
| --- | --- | --- | --- | --- | --- |
| Platforms | macOS (signed download); Linux and Windows build from source and run in CI | macOS, Windows, Linux | macOS, Windows, Linux | Windows 10/11 | macOS 15+ |
| Reads the UI through | accessibility tree with ids; OCR only for apps with an empty tree | accessibility tree with ids, OCR fallback, screenshots | accessibility tree plus screenshots | UI Automation tree, optional screenshot | accessibility inspection with numbered ids, screenshots |
| Browser | Chrome and Firefox through an extension, on tabs the agent opened or took over | Chrome through an extension | Chrome through CDP | DOM mode for browsers | not found in docs |
| Acts in the background without bringing the app forward | yes on macOS; elsewhere accessibility actions yes, pointer tools need the app in front by default | yes on macOS | "when the app and platform support it" | partly (direct input needs a "desktop ownership" lease) | claims it for background clicks |
| Per-app / per-site rules | allow, deny, ask for apps and sites; capabilities per app (read, act, input, screenshot, clipboard, files, foreground); hot-reloaded policy file | allow, ask, block per app and site; a "read only" level | manifest that allow-lists tools, apps, files, clipboard and browser origins | tool allow and exclude lists, control policies (relaxed, balanced, strict) | background-only agent policy |
| Human approval of a risky action | yes (`ask` rules; approval dialog, Touch ID mode, MCP elicitation) | yes (ask rules) | no built-in approval dialog | a consent countdown before AI control | foreground actions need explicit consent |
| Stored secrets the model never sees | `type_secret` from the keychain or a vault file, bound to apps, and, on web pages, to sites you list (in [PR #76](https://github.com/all3n2601/deskhand-mcp/pull/76), not yet released); `browser_request_credentials` (you type it) | `browser_request_credentials` | refuses input to OS credential prompts; no vault found | not found in docs | not found in docs |
| Stop key | Escape twice | Escape twice | not found in docs | takeover hotkey | not found in docs |
| Audit log | hash-chained, verifiable, exportable, with a proof | recording of calls and screenshots (`start_recording`) | content-free activity events and trajectory recording | "no comprehensive audit logging by default" (its SECURITY.md) | not found in docs |
| Writes verified by reading back | yes (`verify_failed` when the app did not take it) | not found in docs | not found in docs | not found in docs | not found in docs |
| License | Apache-2.0 | Apache-2.0 | MIT (an optional extension is not) | MIT | MIT |
| Install | `npm install -g deskhand-mcp` (downloads a signed binary); source builds elsewhere | `npx -y munim-computer-use` or a release binary | `curl \| bash` or `irm \| iex` | `uvx windows-mcp serve` (needs Python 3.14+) | Homebrew or npm |
| Latest release seen, stars | 0.13.4 | 0.21.0 (2026-12-29), 57 stars | 0.88.2 (2026-12-29), 37,381 stars (whole repo, which also holds other projects) | 0.9.1 (2026-12-02), 13,329 stars | 4.11.1 (2026-12-23), 5,693 stars |

## Browser-first and model-vendor tools

| | Playwright MCP | Browser Use | Chrome DevTools MCP | Anthropic computer use | OpenAI computer use |
| --- | --- | --- | --- | --- | --- |
| What it is | MCP server over Playwright | Python library and CLI that drives Chrome | MCP server over Chrome DevTools | an API tool; you run the environment (reference demo: Linux desktop in Docker) | an API tool (you run the driver) or a hosted browser in the Agents API |
| Reads the page through | accessibility snapshots; screenshots with a flag | the model writes Python over a persistent session; accessibility ids in one mode; screenshots unless turned off | accessibility-tree text snapshots, screenshots | screenshots | screenshots |
| Scope | browser only | browser only | Chrome only, debugging-oriented | whatever you connect it to | whatever you connect it to (or OpenAI's hosted browser) |
| Site rules | allowed and blocked origins (the project says "not a security boundary") | allowed and prohibited domains ("a guard for an aligned model, not a sandbox") | none | none built in; the docs advise a VM and a domain allow-list | per-origin approval in the hosted browser |
| Secrets | a secrets file ("a convenience and not a security feature") | `sensitive_data` with `type_secret`, domain-scoped; the project says the model can still read it in some paths | none | none; the docs say to avoid sensitive data | an authentication event whose values stay outside the model's input (hosted browser) |
| License | Apache-2.0 | MIT | BSD-3-Clause | the demo is MIT | the sample app is MIT |
| Latest release seen, stars | 0.0.88 (2026-12-17), 41,649 | 1.0.12 (2026-12-08), 124,646 | 1.17.0 (2026-12-17), 64,955 | demo repo 22,885 stars (the quickstarts repo) | sample app 1,965 stars |

Also looked at and left out of the tables: [UI-TARS Desktop](https://github.com/bytedance/UI-TARS-desktop) (archived; last release 2026-10-08), [Terminator](https://github.com/mediar-ai/terminator) (Windows only; last release 2026-04-05), [Ghost OS](https://github.com/ghostwright/ghost-os) (macOS; last release March 2026), [Stagehand](https://github.com/browserbase/stagehand) (browser; its hosted MCP server needs a Browserbase key and the open-source MCP repo is archived). Open Interpreter's `--os` mode is deprecated in the current main project, so it is not a current computer-use option.

## Where deskhand is ahead, where it is behind

**Ahead (and checkable in this repository):**
- Every call passes a policy and approval layer the model cannot change, written to a hash-chained audit log you can verify (`deskhand audit --verify`) and export with a proof.
- A write is read back; a field that did not keep the value is `verify_failed`, not success.
- A stored secret is typed by the daemon and never returned, with a binding to apps and, on the web, to https sites you name. See [trust](trust.md) for what that does and does not protect.
- A small footprint: 60 tools in 50.8 KB of tool list, 5.4 ms to start ([numbers](benchmark.md), measured against Munim 0.20.1).

**Behind:**
- Signed downloads are macOS only; Linux and Windows are built from source and have much less real-app evidence.
- Background pointer input is macOS only, and not for a minimized window or a hidden app; Munim and Cua document it more widely.
- Far fewer users: it is a young project, and the browser side has been run against test pages and a few real application forms, not a wide range of signed-in sites.
- No visual perception beyond OCR for empty trees; tools built on screenshots and vision models cover apps whose UI is not accessible, and deskhand does not.

## What these tables do not claim

- Nothing here is a ranking by speed or task success. The only measurements are the ones in [benchmark.md](benchmark.md), and they cover start-up and tool-list size, not how well a model completes tasks.
- Several projects say their own site or secret controls are guard rails, not security boundaries (Playwright MCP, Browser Use, Munim). deskhand says the same about its heuristics (the taint guard, the risky-label gate); see [what is and is not a boundary](trust.md).
- "Not found in docs" means we did not find it in the project's documents on that date, not that it lacks the feature; for some rows (stop key, read-back, audit) we read less deeply than for others.

## Sources

All read 29 December 2026.

- Munim Computer Use: https://github.com/munimtechnologies/munim-computer-use
- Cua Driver: https://github.com/trycua/cua (driver README: libs/cua-driver/README.md; docs: https://cua.ai/docs/cua-driver/concepts/platform-support and /guides/permissions)
- Windows-MCP: https://github.com/CursorTouch/Windows-MCP (and its SECURITY.md)
- Peekaboo: https://github.com/openclaw/Peekaboo
- Playwright MCP: https://github.com/microsoft/playwright-mcp
- Browser Use: https://github.com/browser-use/browser-use
- Chrome DevTools MCP: https://github.com/ChromeDevTools/chrome-devtools-mcp
- Anthropic computer use: https://platform.claude.com/docs/en/agents-and-tools/tool-use/computer-use-tool and https://github.com/anthropics/claude-quickstarts/tree/main/computer-use-demo
- OpenAI computer use: https://developers.openai.com/api/docs/guides/tools-computer-use and https://developers.openai.com/api/docs/guides/agents-api/tools/computer-use
- Stagehand: https://github.com/browserbase/stagehand; UI-TARS Desktop: https://github.com/bytedance/UI-TARS-desktop; Terminator: https://github.com/mediar-ai/terminator; Ghost OS: https://github.com/ghostwright/ghost-os
