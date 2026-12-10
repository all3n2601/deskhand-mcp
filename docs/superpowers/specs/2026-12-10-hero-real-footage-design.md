# Hero: real footage of a real agent session

Date: 10 December 2026. Status: design, for approval. Replaces the hero part of
`2026-12-10-hero-session-replay-design.md`; that work becomes the readable
transcript under the video.

## Why

Deskhand is an MCP server with no interface of its own. The only proof that it
works is real apps changing while an agent works, so the hero should be real
footage. A page-drawn product window, as IDE vendors use, doesn't fit (the
user's call).

## Decisions made with the user

- **Who drives: a real Claude session** in a fresh T3 Code thread. A real model
  decides the steps and calls Deskhand. It is not scripted.
- **Setup: a separate demo setup.** Nothing of the user's is filmed or touched,
  apart from TextEdit in the background.
  - A headless Zen with a throwaway profile, the add-on loaded over BiDi, as in
    `scripts/zen-e2e.mjs`.
  - A demo Deskhand server built from this branch, with its own
    `COMPUTER_USE_SUPPORT_DIR`.
  - A temporary MCP entry, `deskhand-demo`, scoped to this project in T3. It is
    removed afterwards.
- **Film the windows, not the screen.** Frames come from three real sources:
  - the T3 thread window (`screencapture -l <window id>`), cropped to the chat
    pane so the thread sidebar never shows;
  - each agent browser tab, captured with `browser_screenshot` (Firefox
    `tabs.captureTab`) on the demo server;
  - the TextEdit window (`screencapture -l`), which works while it sits behind
    other windows on the current Space.

## The take

- **Task text** (the user may change it):
  > Use only the deskhand-demo tools. Open https://github.com/all3n2601/deskhand-mcp,
  > https://modelcontextprotocol.io/introduction and https://www.npmjs.com/package/deskhand-mcp
  > in background Zen tabs at the same time, one session_id each, read each page,
  > then write one line per page into a new TextEdit document in the background,
  > read it back, and close it without saving.
- **Who does what:** I create the thread and send the task. The user keeps that
  thread on screen in T3 for the take, about one to two minutes.
- **Takes and selection:** at most three takes. The best is kept, and all
  takes' tool transcripts are saved.
- **Editing:** none beyond crop, layout, speed and the burned-in captions.

## Capture and assembly

- **`scripts/film-hero.mjs`** runs during a take:
  - It polls T3 and TextEdit window frames at 6 fps with `screencapture -l`.
  - Through an extra MCP client on the demo support dir, it polls each open
    demo tab with `browser_screenshot` at about 3 fps.
  - It timestamps every frame.
  - It never activates, moves or resizes a window.
- **`scripts/compose-hero.mjs`** builds the video with ffmpeg:
  - Layout: the T3 chat pane on the left. On the right, the active browser tab
    (the most recently changed one) above the TextEdit window.
  - Frames are aligned by timestamp.
  - Captions show the real tool calls, read from the take's transcript.
  - Output is VP9 WebM plus an H.264 MP4 fallback, and a poster image.
- **Speed:** real time if the take is 45 s or shorter. Otherwise sped up to fit
  about 30 s, with a burned-in "N× speed" badge. The caption states the real
  length.

## On the page

- **The hero is the video,** with a poster. It doesn't autoplay without the user
  choosing to:
  - Reduced motion or no JavaScript: no autoplay, just the poster with a Play
    button.
  - Otherwise: muted autoplay while in view, with a visible Pause/Play control.
- **Caption (exact):** "A real Claude session in T3 Code driving Deskhand, filmed
  window by window on 10 December 2026. The browser is a throwaway profile;
  nothing on screen was staged. [N× speed.]"
  - The bracketed part appears only when the clip is sped up.
- **Below the video:** the existing replay window, now static, as the readable
  step-by-step transcript (no animation). The Task 3 player code is kept for
  reduced motion off, or removed if it adds nothing. That's the builder's call;
  see below.
- **Budget:**
  - The page without the video stays within 400 KB.
  - The hero video files are at most 1.5 MB each, loaded with
    `preload="none"`.
  - The poster is at most 40 KB.
  - `site-check` enforces all three.

## Keeping the user's windows clean

- **Browser:** headless, throwaway profile, deleted afterwards.
- **TextEdit:** follows the recorder's guards. Refuse if it is already running
  or restores documents. Close only the document it created. Quit only when no
  documents are left.
- **T3:** the `deskhand-demo` MCP entry is removed and the demo thread is
  archived after the take. Its frames are cropped to the chat pane.
- **Before committing:** every frame of the chosen take is checked for personal
  data. If anything personal appears, that take is dropped.

## Non-goals

- Narration audio.
- Filming the user's own browser.
- Multiple clips.

## Left to the builder

- Exact crop coordinates (measured from the T3 window at take time).
- Caption styling.
- Whether the static transcript keeps the player.
