# Codex computer-use parity map

_Research snapshot: 4 November 2026. “Codex” below means the publicly documented OpenAI/ChatGPT computer-use surfaces, not an assertion about undocumented internals._

## Executive conclusion

Deskhand already implements much of the **execution layer** that makes computer use reliable: semantic accessibility trees, stable element IDs, OCR and screenshots, background-targeted input, browser page text and controls, stale-target checks, action-plus-observation, policy rules, credential handoff, and task-owned Chrome tabs. Its principal gap is the **intelligent workflow layer** that consistently chooses among those primitives, observes after acting, diagnoses failures, and recovers.

The closest reproducible architecture is therefore:

1. a capable host model (Codex/T3 Code or another vision-and-tool-using model) for planning and visual reasoning;
2. a skill that teaches a strict inspect → act → verify → recover workflow; and
3. this MCP as the deterministic perception, action, policy, and session boundary.

Do **not** put an opaque second “agent” inside every MCP call. OpenAI explicitly describes skills as the workflow layer around MCP tools, including call order and incomplete-result handling ([Skills](https://developers.openai.com/plugins/concepts/skills)). Keeping that seam also makes failures inspectable and preserves host-model context.

## What is public, and what is not

### Documented public facts

- ChatGPT Computer can navigate desktop apps, read information, and operate controls; Chrome can work in the user's signed-in browser, start tabs, read pages, operate controls, and fill forms. On macOS, Computer requires Screen Recording and Accessibility permissions ([Using your computer and browser](https://developers.openai.com/training/walkthroughs/using-your-computer-and-browser)).
- The Responses API computer loop is: send a task, execute returned actions, return a fresh screenshot, continue until no more computer calls, then verify the actual application result. OpenAI also supports keeping existing function or remote-MCP UI tools ([Computer use](https://developers.openai.com/api/docs/guides/tools-computer-use)).
- OpenAI distinguishes a browser driver, which can expose page text, controls, and tabs, from a screenshot-and-coordinate computer driver. The application owns sessions, permissions, and cleanup ([Browser and desktop drivers](https://developers.openai.com/api/docs/guides/tools-computer-use-sdk-drivers)).
- OpenAI documents code execution as an alternative UI interface: a persistent runtime can combine actions, loops, conditions, DOM inspection, and visual checks ([Integration recipes](https://developers.openai.com/api/docs/guides/tools-computer-use-integration)).
- The Agents API can run a browser in an OpenAI-hosted environment and stream session events, including origin approvals and authentication handoff ([Agents API computer use](https://developers.openai.com/api/docs/guides/agents-api/tools/computer-use)). This is a different deployment model from controlling local apps.
- Appshots combine a screenshot with text exposed by the frontmost app. Optional Computer History recalls activity only from enabled apps/sites and only after collection was enabled ([Using your computer and browser](https://developers.openai.com/training/walkthroughs/using-your-computer-and-browser)).

### Inference and hard limit

OpenAI's public documentation does **not** disclose the proprietary model weights, training data/mix, post-training recipes, hidden prompts, visual grounding system, or internal action-ranking policies behind Codex computer use. Those cannot be copied from documentation or reconstructed in this repository. “Same intelligence” can only mean using an equivalent capable host model and reproducing the public interaction architecture, workflow, safety boundaries, and evaluation discipline. Any claim that an MCP alone replicates Codex's model intelligence would be misleading.

## Capability comparison

| Area | OpenAI public behavior | Deskhand today | Assessment |
| --- | --- | --- | --- |
| Desktop perception | Computer reads apps; Appshots include a screenshot plus app-exposed text. The API computer tool consumes screenshots. | `get_app_state` returns a semantic accessibility tree with IDs; OCR fills gaps; `screenshot` and `zoom` provide pixel evidence ([README](../README.md#why-it-works-well)). | **Strong substrate.** Deskhand often supplies more structured local state than a screenshot-only driver. The host still needs to decide when pixels are necessary. |
| Browser perception | Browser drivers may expose page text, controls, and tabs; Chrome uses signed-in pages. | `browser_snapshot`, `browser_read`, task-owned/adopted tabs, shadow-root-aware waits, and signed-in Chrome are present ([README](../README.md#tools-50)). | **Strong.** Missing parity is mainly orchestration and progress reporting, not DOM/page access. |
| Action vocabulary | Public driver contract covers pointer, keyboard, scrolling, dragging, waiting, screenshots, and browser operations. | Element and coordinate clicks, typing, keys, scrolling, hover, drag, value/selection, activation, clipboard, waits, batches, and `open_app` are exposed ([macOS tools](../macos/Sources/ToolSchemas.swift), [Windows/Linux tools](../windows-linux/src/tools.rs)). | **Strong.** `open_app` now launches without activation where the OS provides a defensible background route and fails closed where strict mode cannot guarantee one. |
| Observe–act loop | The model repeatedly requests actions, receives an updated screenshot, and verifies the result. | Actions accept `return_state`; `run_steps` batches known actions and stops at first failure; browser actions support readiness selectors. The packaged [Deskhand skill](../skills/deskhand/SKILL.md) adds verification, recovery, and stop rules. | **Close architectural parity.** Outcome quality still depends on the host model and should be measured with evals. |
| Visual grounding | OpenAI recommends original-detail screenshots, consistent coordinate spaces, and fresh captures after missed clicks. | Captures include screen origin and pixels-per-point; full-resolution `zoom` supports small targets ([README](../README.md#why-it-works-well)). | **Strong mechanics, host-dependent reasoning.** Add a standard tree-first/screenshot-fallback policy and coordinate-validation contract. |
| Background operation | ChatGPT exposes local Computer, built-in Browser, and Chrome surfaces; public docs do not promise that every native action is invisible to foreground work. | macOS targets background windows and parks hidden/minimized windows; Windows/Linux use accessibility routes where possible. Strict background-only mode fails closed before a foreground fallback ([README](../README.md#strict-background-only-mode)). | **Deskhand advantage**, especially on macOS. Keep `foreground_required` as a typed recovery outcome. |
| Sessions and isolation | API integrations keep the environment/session alive; Agents API owns a hosted session and streams events. | Browser tabs are isolated by MCP process and optional `session_id`; local desktop apps and clipboard are explicitly not isolated ([README](../README.md#why-it-works-well)). | **Partial.** Browser session ownership is good. Desktop task state and resumable progress are not first-class MCP resources/events. |
| Safety and credentials | OpenAI documents restricted environments, confirmation for consequential actions, origin approvals, and external authentication handoff. | Per-app/per-site allow/ask/block policy, secure-field refusal, credential handoff, stale-ID checks, and strict background refusal are implemented ([README](../README.md#apps-and-sites-the-agent-may-use)). | **Strong.** Add action-level consequence metadata/approval hooks; site-origin approval alone is not confirmation for a purchase or deletion. |
| Code-driven UI work | OpenAI supports a persistent code runtime for loops, conditions, browser libraries, DOM inspection, and screenshots. | `run_steps` is a bounded linear batch; it intentionally is not arbitrary code execution. | **Gap, but optional.** Prefer a bounded plan executor first. Arbitrary local code raises a much larger security boundary and is unnecessary for most native-app workflows. |
| App launch | OpenAI's published examples include “open Spotify,” then navigate and act. | `open_app` resolves installed apps, applies app policy before launch, behaves idempotently for running apps, and defaults to no activation. | **Implemented in this working tree.** A structured readiness result remains future work. |
| History and recall | Computer History supports opt-in recall over selected apps/sites. | A cross-platform `computer-history` daemon writes filtered event segments and status ([macOS recorder](../macos/Sources/ComputerHistory.swift), [Windows/Linux recorder](../windows-linux/src/history.rs)). | **Recorder present; retrieval gap.** No MCP search/retrieval tool turns segments into model-usable recall. Privacy defaults must remain opt-in. |
| Progress and recovery | Agents API exposes session events, status, screenshots, approvals, and recovery/resume behavior. | MCP calls return text/images and explicit failures; there is no unified task timeline or resumable desktop-session object. | **Gap.** Structured outcomes and optional progress events would make host recovery more reliable. |

## Prioritized parity targets

### P0 — highest leverage

1. **`open_app` — implemented, deepen its result contract.** It resolves stable app identity, applies policy before launch, is idempotent for running apps, and respects background-only semantics. Next add structured `opened | already_running | foreground_required | blocked | not_found` outcomes and optional first-window readiness.
2. **Computer-use skill for Codex/T3 Code — implemented, evaluate and tune it.** The packaged skill establishes the target, inspects semantically first, uses visual fallback, prefers IDs, verifies task-specific predicates, recovers from stale state, and stops bounded retries. This is the public OpenAI seam between “tools” and “intelligence.”
3. **Normalize structured observations and outcomes.** Alongside human-readable text, return stable fields such as `target`, `route`, `background`, `changed`, `state_version`, `readiness`, `failure_kind`, and `recovery_hint`. A host should not need to parse prose to distinguish a stale target from a policy denial.
4. **Create parity evals.** Measure task completion, unintended foreground interruption, wrong-target actions, recovery success, steps/tool calls, and confirmation compliance across native apps and signed-in browser flows. Model quality cannot be inferred from a feature checklist.

### P1 — reliability and richer orchestration

5. **Add a bounded conditional plan executor.** Extend the idea behind `run_steps` with assertions and simple branches (`if visible`, `wait until`, `retry N`, `else stop`) while retaining per-step policy checks and limits. This captures much of the documented code-execution benefit without exposing an unrestricted local interpreter.
6. **Make desktop tasks resumable.** Introduce a task/session identifier for cached observations, state versions, retry budgets, and cleanup. Do not imply isolation of shared apps or clipboard.
7. **Expose progress/trace events.** Emit observation, action, verification, approval, and recovery events, with redaction. This approaches the inspectability of the Agents API event stream while remaining local.
8. **Standardize hybrid grounding.** Define when the skill requests tree, OCR, whole-window screenshot, or zoom; return capture coordinate metadata in a machine-readable schema; reject actions derived from stale capture versions.

### P2 — optional product parity

9. **Expose opt-in history search.** Add bounded, local retrieval over recorded segments, with app/site filters, retention controls, pause state, provenance, and sensitive-content redaction. Recording alone is not recall.
10. **Offer an optional isolated code-runtime adapter.** If browser-heavy tasks justify it, make it an explicit separately permissioned component with persistent sessions, time/step limits, network/site policy, and screenshot output—not an unrestricted shell hidden inside the MCP.
11. **Add an Appshot-style handoff.** A single “current app context” resource can package the frontmost window's screenshot plus exposed text. This is mostly a convenience layer over existing Deskhand primitives.

## Recommended intelligent-layer boundary

```text
User goal
   ↓
Host model (planning, visual understanding, judgment)
   ↓ loads
Computer-use skill (tool choice, verification, recovery, stop rules)
   ↓ calls
Deskhand MCP (state, deterministic actions, policy, background guarantees)
   ↓
OS accessibility / capture / browser extension
```

This boundary is the closest defensible replication of the public Codex design. Deskhand should become an exceptionally reliable **computer driver and safety boundary**; the skill should make its operating discipline portable; and the selected host model should supply the intelligence that no repository-level wrapper can clone.
