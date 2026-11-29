# GitHub Pages site for Deskhand MCP: design

Status: proposed, waiting for approval. Size: a project, written short because the content already exists (the README) and the approach was chosen in conversation.

## Intent

A public landing page for Deskhand MCP at `https://all3n2601.github.io/deskhand-mcp/`. The visitor is an agent developer deciding whether to try it. In the first minute they should understand what it does, see it, and copy the install command.

The main point to land: **the agent works beside you and your mouse, keyboard and foreground window stay yours.** The animation exists to show that, not to decorate.

## Goals

- A beautiful, animated, fast page that works on a phone.
- The main action is copying the `claude mcp add` command; Codex and Cursor registrations are one tab away.
- Every claim on the page comes from the README, which states only what was built, run or read in source. The page does not make claims the README does not.
- Light and dark themes that follow the visitor's system setting, with a toggle.
- Lives on the branch `feat/pages-site`. Nothing is merged or enabled in repository settings until the owner says so.

## Non-goals

- A docs site: no search, sidebar or per-doc pages. The README and `docs/` stay the reference; the page links to them.
- Any build step or dependency. No framework, no bundler, no npm install.
- A new brand. It reuses the existing icon and its blue-to-violet gradient (`#2563eb` to `#7c3aed`).

## Anti-goals (a failure even if it works)

- Inventing install paths. There is no `npx` command and nothing is published to npm, and no release binaries exist. The page says "build from source".
- Reusing the old benchmark charts in `.github/resources/*.svg`. They show numbers the rewritten README no longer stands behind. Only the three measured Zen numbers are shown.
- Hiding limits. The "known problems" and "not verified" content is on the page, not buried.
- Motion that cannot be turned off. `prefers-reduced-motion` gets a static page with the same content.

## Approaches considered

1. **One hand-written static page (chosen).** `docs/site/index.html` with inline CSS and a small amount of JavaScript. No build. Full control of the animation. Cost: adding more pages later means copying the layout by hand.
2. Docs framework (Starlight, VitePress, Docusaurus). Gives search and rendered docs, but adds Node tooling to CI and a template look. Worth it only if a docs site is wanted.
3. Jekyll with a theme. No workflow needed, but little design control; does not fit "beautiful and animated".

## Page design

One scrolling page, sections in this order:

1. **Hero.** Headline "Your agent uses the computer. You keep using it." Under it, the install command with a copy button. Behind or beside it, the signature animation (below).
2. **The animation: two cursors.** A mock desktop with two windows, an editor and a form. The user's cursor types in the editor. A second cursor in the brand gradient, labelled "agent", moves through the form, clicks and fills fields one by one by element id (labels like `e12`), while the user's cursor never leaves the editor. A small readout shows "pointer: yours / focus: yours" staying fixed. It loops, and pauses when off screen.
3. **A tool call, live.** A terminal block that types out a short real sequence (`get_app_state`, `edit_text` returning `verified: value is now …`, a `foreground_required` refusal in strict mode). The strings are the ones quoted in the README.
4. **Why it is different.** Cards for the verified properties: background by design, strict mode, policy you control, machine-readable errors, verified edits, one shared runtime, Chrome and Zen. Each reveals on scroll.
5. **Tools.** The 50 tools grouped as in the README (See, Act, Clipboard, Browser, File picker), shown as chips with a filter.
6. **Measurements.** The three Zen numbers (0.008 s, 0.041 s, 0.132 s) with counters that animate once, plus the README's "not measured" list beside them.
7. **Install.** Build-from-source steps for macOS and for Windows/Linux, then the Claude Code, Codex and Cursor registrations as tabs, with copy buttons.
8. **Honest limits.** Known problems and unverified items, from the README.
9. **Footer.** Links to the README, docs, contributing, security and the repository; credit to Munim Computer Use; Apache-2.0 notice.

Motion rules: transform and opacity only; one `IntersectionObserver` for reveals; the hero loop is driven by CSS and a small script and pauses when hidden; everything under `prefers-reduced-motion: reduce` renders in its final state with no movement.

## Constraints

- Static files under `docs/site/`, deployed by a GitHub Actions workflow (`actions/upload-pages-artifact` and `actions/deploy-pages`) that only runs on pushes to `main`. The branch holds the workflow but nothing deploys until Pages is enabled in repository settings, which is the owner's call.
- No external requests: system font stack, inline SVG, no CDN scripts. This keeps the page fast and private.
- Accessible: semantic headings, contrast checked in both themes, keyboard-operable tabs and copy buttons, the animation marked decorative with the same information in text.
- Weight target: under 150 KB total.

## Decided by the owner

- Audience: agent developers; main action: copy the `claude mcp add` command.
- Animated, polished look; work stays on a branch.

## Left to the builder

- Exact typography, spacing and easing; the mock desktop's drawing.
- Whether the terminal block and the two-cursor scene share one timeline.
- Wording of section copy, within the README's claims.
- Preview and verification: render it in a browser at phone and desktop widths in light and dark before calling it done.

## Open points for the owner

- The repo's Pages source must be set to "GitHub Actions" in Settings before the workflow can deploy. I will not change it.
- If the old SVG charts should come back, the README would need to restore the numbers they show first.
