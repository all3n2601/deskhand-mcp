# Hero: a replay of a real session

Date: 10 December 2026. Status: design, for approval.

## Why

The hero now shows two stacked recordings. The user wants a single product
window, in the style of an IDE vendor's site: one window where an agent's
session plays out. In it, a prompt is typed in the agent client (T3 Code), the
Deskhand tool calls stream in, and the app being driven updates beside them,
with one agent cursor moving to what it acts on.

## Decisions

- **Approach A (chosen by the user): a replay of a real session.** A real task
  is run through Deskhand by three MCP clients driven by
  `scripts/record-hero-replay.mjs` (revised 10 December: the calls are
  scripted, not chosen by a model, and the page says so). Its tool calls, their
  outputs and their timings are saved. The hero animates exactly that transcript in HTML/CSS.
  Nothing is invented: every step, its text and its duration come from the
  recording.
- **Keep the user's windows clean (the user's condition):**
  - The run is background-only. TextEdit must not be running at the start. If
    it shows any window right after launch (a restored draft), the run stops and
    touches nothing. Otherwise only the document the run created is closed,
    by name, without saving, and TextEdit is quit only when no document is left. Browser tabs it opens are closed. Nothing the user has open is
    focused, moved or changed.
  - No screen capture is taken. The replay holds only the task's own tool data,
    so the user's sidebar, thread titles, other apps and window titles never
    appear.
  - Outputs that list the user's machine (`list_apps`, whole-browser tab lists)
    are not recorded. The task doesn't need them.
- **The task: a small swarm (the user asked for background tabs and parallel work).**
  - Three agents run at once, each its own MCP server process with its own
    `session_id`, sharing one browser through Deskhand's broker. This is the
    real multi-agent setup, not three steps of one agent.
    - Agent 1 reads the Deskhand README on GitHub.
    - Agent 2 reads the MCP specification's overview page.
    - Agent 3 reads the `deskhand-mcp` npm page.
  - Each opens its own background tab, reads, takes a change-only snapshot
    after a click, and closes only its own tabs with `browser_close_all_tabs`.
  - Then one agent opens TextEdit in the background, types a three-line note
    (one line per finding), reads it back, and closes it without saving.
  - The browser is a throwaway Zen (or Chrome for Testing) profile started for
    the recording and deleted afterwards. The browsing never touches the user's
    own browser, tabs or sign-ins. Only the TextEdit step uses the user's Mac,
    in the background, and it leaves nothing behind.
  - The timings are real: calls that overlapped in the run overlap in the
    replay.

## What the hero shows

```
┌─────────────────────────────────────────────────────────────────────┐
│ ● ● ●   three agents · replay of a real session, 10 Dec 2026        │
├───────────────────────────────┬─────────────────────────────────────┤
│ agent 1 ▸ browser_read  0.04s │  background tabs                    │
│ agent 2 ▸ browser_open_tab …  │  [README ●] [MCP spec ●] [npm ●]    │
│ agent 3 ✓ browser_snapshot    │  ─────────────────────────────────  │
│   changes_only: 1 changed     │  ┌ TextEdit ─────────────────────┐  │
│ ──────── timeline ──────────  │  │ Deskhand: background computer │  │
│ a1 ████░░░░██                 │  │ MCP: open protocol for tools▌ │  │
│ a2  ░████░░░█                 │  └───────────────────────────────┘  │
│ a3   ░░████░█                 │          ↖ agent cursor             │
├───────────────────────────────┴─────────────────────────────────────┤
│ ❚❚ Pause      Transcript (JSON, outputs trimmed) ↗                  │
└─────────────────────────────────────────────────────────────────────┘
```

- **Left, the agent pane:** three agent lanes stream their tool calls with real
  durations. Each row expands to its real (trimmed) output. Under them, a
  compact timeline shows the calls overlapping in real time.
- **Right, the app pane:** the agents' background tabs appear as a tab strip,
  each lit while its agent works and closed when its agent cleans up. Below,
  a neutral TextEdit frame (no vendor chrome; the caption says the frame is
  drawn by the page) shows the note's real text as it is typed.
  - The agent cursor glides to the control that was acted on. Its position is
    illustrative, placed on the drawn element, and the caption says so.
- **Labelled** "Replay of a real session, 10 December 2026", with a link,
  "Transcript (JSON, outputs trimmed)", to the sanitised transcript.
- **What drove the calls is named** (revised 10 December). The first line is
  labelled "Task", not "Prompt", and the caption reads exactly: "Replay of a
  real session, 10 December 2026: three Deskhand clients driven by
  scripts/record-hero-replay.mjs, one browser, then TextEdit. The window frame
  is drawn by this page, and the cursor's path is illustrative. Replayed slower
  than real time so each step can be followed; each step shows its real
  duration." The pane uses the site's own neutral styling.

## Constraints

- **Size:** about 20 KB for HTML, CSS, JS and transcript data together. The
  page inlines only the step fields the player reads (agent, tool, startMs,
  endMs); the full transcript stays in `replay.json`. The two
  hero videos and their posters (about 85 KB) go, and the feature-tab
  recordings stay. The site stays under 400 KB.
- **Motion and access:**
  - With reduced motion, show the finished state with every step listed and no
    animation.
  - With JavaScript off, the same static finished state.
  - Otherwise play, with a visible Pause/Play control. Playback starts only
    while the hero is on screen.
- **`site-check.mjs`:**
  - The replay data file exists and parses.
  - The hero says it is a replay of a real session and gives the date.
  - The drawn-frame and illustrative-cursor notes are present.
  - Its existing ban on the old illustration markers still holds.
- **Honesty:** durations and outputs are not edited. Long outputs are trimmed,
  marked with "…", and shown in full in the transcript.

## Non-goals

- A screen recording.
- A replica of T3 Code's interface.
- Interactivity beyond Pause/Play and expanding a step.

## Left to the builder

- Exact typing and step pacing. The real calls take milliseconds, so the replay
  runs slower than real time (at least 650 ms between steps, the note typed
  before the close), and says so. The real durations are shown on each row.
- Where the transcript lives: `docs/site/replay.json`, linked from the hero.
