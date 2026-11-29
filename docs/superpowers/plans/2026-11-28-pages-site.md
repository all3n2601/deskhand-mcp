# GitHub Pages Site Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build an animated single-page landing site for Deskhand MCP under `docs/site/`, deployed to GitHub Pages by a workflow that only runs on `main`.

**Architecture:** Plain static files, no build step. `index.html` holds all content with the final values already in the markup, so the page is complete without JavaScript. `site.css` adds themes, layout and motion. `site.js` adds copy buttons, tabs, the tool filter, the theme toggle, scroll reveals, counters and the hero scene. A Node script, `scripts/site-check.mjs`, pins the honesty and size rules from the spec and runs first.

**Tech Stack:** HTML, CSS, vanilla JS (ES2020), Node 18+ for the check script, GitHub Actions (`actions/upload-pages-artifact`, `actions/deploy-pages`).

**Spec:** `docs/superpowers/specs/2026-11-28-pages-site-design.md`

## Global Constraints

- Branch `feat/pages-site`. Nothing is merged, pushed to `main`, or enabled in repository settings.
- Files only under `docs/site/`, plus `scripts/site-check.mjs` and `.github/workflows/pages.yml`.
- No build step, no dependencies, no CDN scripts, fonts or images from another origin. System font stack. Only `<a href>` links may point off-site.
- Total size of `docs/site/` under 150 KB.
- All asset URLs are relative with no leading slash: the site is served from `/deskhand-mcp/`.
- Brand gradient `#2563eb` to `#7c3aed` (from `.github/resources/logo/deskhand-icon.svg`).
- Light and dark themes follow `prefers-color-scheme`, with a toggle; `body` has an explicit background in both.
- Headline: "Your agent uses the computer. You keep using it."
- Install copy is "build from source". The page never contains `npx`, and never says anything is published to npm or that release binaries exist.
- Numbers shown are exactly 0.008 s, 0.041 s, 0.132 s (Zen reads, 28 November 2026). The old charts in `.github/resources/*.svg` are not used.
- Tool count is 50 (macOS); the page lists the same 50 names as the README's Tools table.
- Under `prefers-reduced-motion: reduce` nothing moves and all content is visible.
- Layout works from 320 px wide with no horizontal scroll.

## Review Focus

- JavaScript fails or is disabled: all text, counters (final values) and install commands are still in the HTML. Pinned in Task 1.
- `navigator.clipboard` is missing or rejected (non-secure context, denied permission): the copy button falls back and still reports success or failure. Pinned in Task 3.
- `localStorage` throws (private window, blocked data): theme toggle and tab memory still work for the session. Pinned in Task 3.
- 320 px viewport: command blocks scroll inside their box, the page does not scroll sideways. Pinned in Task 5.
- Tool chips drift from the README (a tool renamed or added): the check fails instead of the page lying. Pinned in Task 1.

---

### Task 1: Site check script and content skeleton

**Files:**
- Create: `scripts/site-check.mjs`
- Create: `docs/site/index.html`
- Create: `docs/site/favicon.svg` (copy of `.github/resources/logo/deskhand-icon.svg`)

**Interfaces:**
- Produces: `node scripts/site-check.mjs` exits 0 when `docs/site/` meets the rules, non-zero with one line per failure. Later tasks keep it green.
- Produces: element ids in `index.html` that later tasks hook into: `#hero-scene`, `#terminal`, `#tool-filter`, `#tool-grid` (chips are `<li data-area="See|Act|Clipboard|Browser|File picker">`), `#install-tabs`, `[data-copy]` buttons, `[data-count="0.008"]` style counters, `#theme-toggle`.

- [ ] **Step 1: Write the failing check.** `scripts/site-check.mjs` reads `docs/site/index.html` and the README and asserts: exactly one `<h1>` containing the headline; no `npx`; the three numbers present; no `src=`, `<link href>` or `url(` pointing to `http`; every `<script>`/`<link>` is relative without a leading slash; exactly 50 tool chips whose names equal the backticked names in the README's `## Tools (50)` table; `claude mcp add deskhand -- /path/to/deskhand` present; every `<button>` has text or `aria-label`; each `data-count` element contains its final number as text; total bytes of `docs/site/` under 150 000; `site.css` contains `prefers-reduced-motion` and both `prefers-color-scheme: dark` and `[data-theme="dark"]` (checked from Task 2 on, skipped while the file does not exist).
- [ ] **Step 2: Run it to verify it fails.** Run `node scripts/site-check.mjs`. Expected: failures for the missing `docs/site/index.html`.
- [ ] **Step 3: Write `index.html`** as the nine sections from the spec, in order, with real content from the README (copy the wording, do not paraphrase claims). Include the hero headline, install command and copy button, the 50 tool chips grouped by area, the three measurement figures with "not measured" list, the build-from-source steps with Claude Code, Codex and Cursor registrations as three `<pre>` blocks, the known problems, and the footer with credits and the Apache-2.0 notice. The hero scene and terminal are empty containers with a text fallback inside. Reference `site.css`, `site.js` (deferred) and `favicon.svg` by relative path.
- [ ] **Step 4: Run the check.** `node scripts/site-check.mjs`. Expected: exit 0.
- [ ] **Step 5: Commit.** `git add scripts/site-check.mjs docs/site && git commit -m "feat(site): content skeleton and honesty checks"`

### Task 2: Styles, themes and layout

**Files:**
- Create: `docs/site/site.css`

**Interfaces:**
- Consumes: the ids and `data-*` hooks from Task 1.
- Produces: CSS custom properties on `:root` (`--bg`, `--fg`, `--muted`, `--card`, `--line`, `--accent-a: #2563eb`, `--accent-b: #7c3aed`, `--gradient`), redefined for dark under `@media (prefers-color-scheme: dark)` guarded by `:root:not([data-theme="light"])` and again under `:root[data-theme="dark"]`. Classes `.reveal` (hidden until `.is-visible`), `.is-visible`, `.chip`, `.tab[aria-selected="true"]`.

- [ ] **Step 1: Run the check with the CSS rule enabled** (`node scripts/site-check.mjs`). Expected: FAIL, `site.css` missing.
- [ ] **Step 2: Write `site.css`.** Mobile-first. Fluid type with `clamp()`, 16 px side gutters, content max width about 1100 px, sections spaced generously, cards with a subtle gradient border, command blocks with `overflow-x: auto`. Hero uses the gradient as a soft blurred glow behind the scene. `.reveal` fades and rises with `transform`/`opacity` only. A `@media (prefers-reduced-motion: reduce)` block removes every animation and transition and shows `.reveal` content as visible.
- [ ] **Step 3: Run the check.** Expected: exit 0.
- [ ] **Step 4: Open `docs/site/index.html` in a browser at 390 px and 1280 px, light and dark.** Expected: readable, no horizontal scroll, text contrast comfortable in both themes. Fix what is not.
- [ ] **Step 5: Commit.** `git commit -am "feat(site): themes, layout and motion rules"` (add the new file first)

### Task 3: Interactions

**Files:**
- Create: `docs/site/site.js`
- Test: `scripts/site-check.mjs` (add a `node:vm`-free syntax check: `node --check docs/site/site.js`)

**Interfaces:**
- Consumes: Task 1 hooks and Task 2 classes.
- Produces: `initCopyButtons(root: ParentNode): void`, `initTabs(root: ParentNode): void`, `initToolFilter(root: ParentNode): void`, `initTheme(root: HTMLElement): void`, `initReveals(root: ParentNode): void`, `initCounters(root: ParentNode): void`. Each is a no-op when its elements are missing. `site.js` calls all of them on `DOMContentLoaded`. Storage reads and writes go through `safeStorage.get(key)` and `safeStorage.set(key, value)`, which swallow exceptions.

- [ ] **Step 1: Add `node --check docs/site/site.js` to the check script.** Run it. Expected: FAIL, file missing.
- [ ] **Step 2: Implement the six functions.** Copy: use `navigator.clipboard.writeText`, fall back to a hidden `<textarea>` and `document.execCommand("copy")`, and set the button label to "Copied" or "Copy failed" for 1.5 seconds. Tabs: ARIA tabs pattern with arrow-key navigation and the choice stored through `safeStorage`. Tool filter: buttons for each area plus "All" set `hidden` on non-matching chips. Theme: toggle sets `data-theme` on `<html>`, stored through `safeStorage`. Reveals: one `IntersectionObserver` adds `.is-visible` once. Counters: animate from 0 to the number in `data-count` over 900 ms when first visible, keeping three decimals, and leave the final text untouched under reduced motion.
- [ ] **Step 3: Run the check.** Expected: exit 0.
- [ ] **Step 4: Verify in a browser:** copy button on `file://` and over `http://localhost` (fallback path), tabs by keyboard, filter shows the right counts (See 9, Act 18, Clipboard 2, Browser 19, File picker 2), theme toggle persists on reload. Fix what fails.
- [ ] **Step 5: Commit.** `git add docs/site/site.js scripts/site-check.mjs && git commit -m "feat(site): copy, tabs, filter, theme, reveals, counters"`

### Task 4: Hero scene and terminal

**Files:**
- Modify: `docs/site/site.js`, `docs/site/site.css`

**Interfaces:**
- Consumes: `#hero-scene`, `#terminal` and `safeStorage`/reveal helpers from Task 3.
- Produces: `initHeroScene(root: HTMLElement): void` and `initTerminal(root: HTMLElement): void`, both called from the `DOMContentLoaded` handler.

- [ ] **Step 1: Write the scene markup as inline SVG/HTML in `#hero-scene`** (replacing its text fallback, kept as a visually hidden description): a mock desktop with an editor window and a form window, a user cursor, an agent cursor with the gradient and an "agent" label, and the readout "pointer: yours · focus: yours".
- [ ] **Step 2: Implement `initHeroScene`.** One timeline loop: the user cursor types in the editor throughout; the agent cursor visits four form fields in order, labelled `e3`, `e7`, `e12`, `e15`, and each fills with a short value; the readout never changes. Use `transform`/`opacity` only. Pause with the `IntersectionObserver` and on `document.hidden`. Under reduced motion draw the final frame and do not loop.
- [ ] **Step 3: Implement `initTerminal`.** Type out these lines when first visible, using the README's exact strings: `get_app_state`, `edit_text`, then `appended to e3 via accessibility; verified: value is now "hello  world"`, then the strict-mode refusal beginning `error: foreground_required: background-only mode refused to activate an app`. Under reduced motion show all lines at once.
- [ ] **Step 4: Run `node scripts/site-check.mjs`.** Expected: exit 0.
- [ ] **Step 5: Verify in a browser:** the agent cursor never touches the editor, the user cursor never leaves it, the loop pauses when scrolled away, reduced motion (DevTools rendering emulation) shows a still frame and the full terminal. Commit: `git commit -am "feat(site): two-cursor hero scene and live terminal"`

### Task 5: Pages workflow and full verification

**Files:**
- Create: `.github/workflows/pages.yml`

**Interfaces:**
- Consumes: `docs/site/` as the artifact path.

- [ ] **Step 1: Write the workflow.** Triggers: `push` to `main` with `paths: docs/site/**` and `workflow_dispatch`. Permissions: `pages: write`, `id-token: write`, `contents: read`. Concurrency group `pages`, no cancel. Steps: checkout, `node scripts/site-check.mjs`, `actions/configure-pages`, `actions/upload-pages-artifact` with `path: docs/site`, `actions/deploy-pages`. Pin actions to the same major versions `ci.yml` and `publish-mcp.yml` use (`actions/checkout@v7`).
- [ ] **Step 2: Validate the YAML** (`ruby -ryaml -e 'YAML.load_file(".github/workflows/pages.yml")'` or an equivalent parser). Expected: no error.
- [ ] **Step 3: Full browser pass** with screenshots at 320, 390, 768 and 1280 px, light and dark, plus reduced motion. Expected: no horizontal scroll at 320, command blocks scroll inside their box, no console errors, no network requests to other origins.
- [ ] **Step 4: Run `node scripts/site-check.mjs` and confirm the total size.** Expected: exit 0, under 150 KB.
- [ ] **Step 5: Commit and push the branch** (`git push -u origin feat/pages-site`). Do not enable Pages and do not merge.
