# Hero Real Footage Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the hero a real, window-by-window film of a real Claude session in T3 Code driving a separate demo Deskhand. The existing replay window stays below as a static step-by-step transcript.

**Architecture:**
- `scripts/demo-env.mjs` starts the demo setup and prints the MCP entry T3 needs.
- `scripts/film-hero.mjs` captures timestamped frames during a take.
- `scripts/compose-hero.mjs` turns frames plus the take transcript into the video files.
- The site embeds the video, with `site-check` budgets.
- The take itself is run by the controller with the user, not by a subagent (Task 5).

**Tech Stack:** Node, macOS `screencapture`, ffmpeg (libvpx-vp9, libx264), the Deskhand MCP server and the Zen add-on, `scripts/mcp-client.mjs`, plain HTML/CSS/JS.

**Spec:** `docs/superpowers/specs/2026-12-10-hero-real-footage-design.md`

## Global Constraints

- **Nothing staged.** Frames come only from `screencapture -l <window id>` (T3, TextEdit) and `browser_screenshot` of demo tabs. No frame is edited beyond crop, scale, layout, speed and burned-in captions.
- **Clean windows:**
  - The browser is headless Zen with a throwaway profile, deleted afterwards.
  - Never activate, move or resize any window.
  - TextEdit guards are as in `scripts/record-hero-replay.mjs`: refuse if TextEdit is running or restores documents; close only our own document; quit only when no documents are left.
- **Demo isolation:** the demo server uses its own `COMPUTER_USE_SUPPORT_DIR` (from `demo-env.mjs`). The user's Deskhand broker and Zen are never contacted.
- **Caption (exact; bracket only when sped up):** `A real Claude session in T3 Code driving Deskhand, filmed window by window on 10 December 2026. The browser is a throwaway profile; nothing on screen was staged.` followed by ` [N× speed.]`
- **Budgets:**
  - The page without the hero video: ≤ 400,000 bytes.
  - Each hero video file: ≤ 1,500,000 bytes.
  - The poster: ≤ 40,000 bytes.
  - The video has `preload="none"`.
- **Speed:** real time when the take is ≤ 45 s; otherwise scaled to about 30 s, with a burned-in `N× speed` badge (N rounded to one decimal).
- **Playback:** with reduced motion or no JavaScript, no autoplay (poster plus a Play button, native controls). Otherwise muted autoplay while in view, with a visible Pause/Play control.

## Review Focus

- **The T3 window shows another thread or the sidebar at some moment** (the user switches threads mid-take). `film-hero` records the window title per frame; `compose-hero` refuses frames whose title isn't the demo thread's. Test in Task 3.
- **A tab closes mid-capture.** `browser_screenshot` errors for a closed tab are skipped, not fatal. Test in Task 2.
- **Huge or odd window sizes** (Retina 3024×1898). `compose-hero` scales to a fixed 1600×900 canvas. Test in Task 3 with synthetic frames of different sizes.
- **ffmpeg output over budget.** `compose-hero` lowers the bitrate (two-pass target size) until it fits, and fails after three tries. Test in Task 3.
- **Personal data in frames.** Task 5 has a manual frame review of the kept take before commit.

---

### Task 1: Demo environment

**Files:** Create `scripts/demo-env.mjs`, `scripts/demo-env.test.mjs`.

**Interfaces:**
- CLI: `node scripts/demo-env.mjs start <server binary>` starts a headless Zen (throwaway profile, add-on installed over BiDi, env `COMPUTER_USE_SUPPORT_DIR=<dir>`, `COMPUTER_USE_BROWSER=1`, `COMPUTER_USE_AGENT_CURSOR=0`, `COMPUTER_USE_USE_INDICATOR=0`). It writes `<dir>/demo-env.json` = `{ supportDir, browserPid, profileDir, mcp: { command, args: [], env: {...} } }` and prints it.
- `node scripts/demo-env.mjs stop <dir>` kills the Zen process group and deletes the profile and dir.
- `export function mcpEntry(binary, supportDir) -> { command, args, env }` (pure; tested).
- Reuse the launch code pattern of `scripts/zen-e2e.mjs`. The Zen add-on connects once a server owns the dir's bridge, which happens when T3 starts the `deskhand-demo` server.

- [ ] **Step 1:** Tests for `mcpEntry` (env keys exact, absolute binary) → FAIL.
- [ ] **Step 2:** Implement start/stop. Check: `start` then `stop` leaves no `dh-demo-*` process and no dir. Running a temporary `McpServer.start(binary, env)` against the dir shows `browser_list_tabs` (browser zen) succeeding, which proves the add-on links.
- [ ] **Step 3:** Commit `feat(site): demo environment for filming the hero`.

### Task 2: Frame capture during a take

**Files:** Create `scripts/film-hero.mjs`, `scripts/film-hero.test.mjs`.

**Interfaces:**
- CLI: `node scripts/film-hero.mjs <demo dir> <out dir> --t3-window <id> [--seconds 240]`.
- Every 1/6 s: `screencapture -x -o -l<id> <out>/t3/<ms>.png`, plus TextEdit's window when one exists. The TextEdit window id is found each second from CGWindowList, owner "TextEdit", layer 0, on screen.
- Every ~1/3 s: through an extra `McpServer` client on the demo dir (it becomes a peer), `browser_list_tabs` with `all: true`, then `browser_screenshot` for each tab, written to `<out>/tabs/<tabId>/<ms>.png`.
- Writes `<out>/frames.json` = `{ startedAt, t3: [{ms, file, title}], textedit: [{ms, file}], tabs: {[tabId]: [{ms, file, url}]} }`. Window titles come from CGWindowList.
- It stops on SIGINT or after `--seconds`.
- Helper for window lists: a small Swift script run with `swift`, or `osascript -l JavaScript` with ObjC CGWindowListCopyWindowInfo. Pure parsers are tested.

- [ ] **Step 1:** Tests:
  - parsing the window-list output into `{id, owner, title, onscreen}`;
  - `frames.json` assembly;
  - a screenshot error for a closed tab is skipped.
  → FAIL.
- [ ] **Step 2:** Implement.
- [ ] **Step 3:** Check with a 10 s run against the demo env and a test page opened by the extra client. Frames appear in all folders, and nothing is activated (`lsappinfo front` is unchanged before and after).
- [ ] **Step 4:** Commit `feat(site): capture hero frames window by window`.

### Task 3: Composition

**Files:** Create `scripts/compose-hero.mjs`, `scripts/compose-hero.test.mjs`.

**Interfaces:**
- CLI: `node scripts/compose-hero.mjs <out dir> <transcript.json> --crop x,y,w,h --title "<demo thread title>"`. The transcript lists the take's tool calls with timestamps.
- Output in `docs/site/img/`: `hero-take.webm` (VP9), `hero-take.mp4` (H.264, `+faststart`) and `hero-take.webp` (poster, the last frame). It also prints `{ durationMs, speed, bytes }`.
- **Layout on a 1600×900 canvas:**
  - left 900×900: the T3 crop, scaled;
  - right top 700×500: the most recently changed tab;
  - right bottom 700×400: TextEdit, or blank before it exists.
  - Frame times are aligned to the T3 timeline. Missing sources repeat their last frame.
- **Captions:** the current tool call name and args summary, from the transcript, in a bottom bar. Badge `N× speed` when sped up.
- **Filters:** frames whose title doesn't equal `--title` are dropped (the Review Focus item). Two-pass encoding retries until it is within budget.

- [ ] **Step 1:** Tests on synthetic frames, generated with ffmpeg `color=` sources at different sizes:
  - layout dimensions;
  - speed rule (40 s → 1×; 90 s → 3.0×);
  - title filter;
  - budget retry (force a tiny budget and expect a failure after 3 tries).
  → FAIL.
- [ ] **Step 2:** Implement.
- [ ] **Step 3:** Run the tests → PASS.
- [ ] **Step 4:** Commit `feat(site): compose the hero film from window frames`.

### Task 4: Page

**Files:** Modify `docs/site/index.html`, `site.css`, `site.js`, `scripts/build-hero-replay.mjs`, `scripts/site-check.mjs`.

- The hero `#hero-shots` holds:
  - the `<video>` (webm then mp4 sources, `poster`, `muted`, `playsinline`, `preload="none"`, width/height, `aria-label` describing the take);
  - the exact caption;
  - a Pause/Play button.
- The replay window moves under the hero as "Step by step". It is static: no autoplay; the player is kept only if it helps, which is the builder's call.
- Until Task 5 produces the real files, use a clearly named placeholder pair committed only in a test fixture. The page itself must not ship without the real take, and `site-check` fails while `hero-take.*` are missing.
- `site-check` rules:
  - budgets as in the Global Constraints (page total excludes `hero-take.webm/mp4`);
  - `preload="none"`;
  - the exact caption, with the optional speed bracket matching `/ \[\d+(\.\d)?× speed\.\]$/`;
  - the poster exists;
  - no hero autoplay attribute in the HTML (JS starts playback).

- [ ] **Step 1:** site-check rules → FAIL.
- [ ] **Step 2:** Markup, CSS and JS.
- [ ] **Step 3:** Check visually over CDP with a local test video (1440/390, dark/light, reduced motion, JS off).
- [ ] **Step 4:** Commit `feat(site): hero film with a static step-by-step transcript`.

### Task 5: The take (controller with the user; not a subagent)

1. `node scripts/demo-env.mjs start macos/.build/release/deskhand`. Add the T3 MCP entry `deskhand-demo` (project-scoped) from `demo-env.json`.
2. Create a fresh thread "Deskhand demo". Ask the user to open it and keep it visible. Find its T3 window id. Start `film-hero.mjs`. Send the task text from the spec.
3. When the run ends, stop filming.
   - Read the thread's tool items (`t3_thread_read`, activity view) into `transcript.json`.
   - Measure the crop.
   - Review every kept T3 frame for personal data.
   - Run `compose-hero.mjs`.
   - Up to 3 takes.
4. Then:
   - remove the MCP entry;
   - `demo-env.mjs stop`;
   - archive the demo thread;
   - run site-check;
   - commit `feat(site): film a real agent session for the hero`.
