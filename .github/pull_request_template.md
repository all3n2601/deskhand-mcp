## What and why

<!-- One or two sentences. The PR title becomes the squash commit on main: write it as a Conventional Commit, e.g. `fix(browser): refuse stale upload targets`. -->

## Platforms touched

- [ ] macOS (Swift)
- [ ] Windows / Linux (Rust)
- [ ] Chrome extension
- [ ] Zen extension (regenerated with `node scripts/build-zen-page-scripts.mjs`)
- [ ] Docs only

## Checklist

- [ ] Test written first, and seen failing for the right reason
- [ ] Tool schemas edited through `scripts/tool-defs.mjs`; `check-tool-parity` passes (or no schema change)
- [ ] Nothing moves the user's pointer, takes focus or opens a window outside documented behavior
- [ ] No secret values in output, logs or tests
- [ ] README, `docs/` and `skills/deskhand/SKILL.md` updated where behavior changed

## Tested

<!-- Commands you ran and their result. Say what you could not run (for example Linux or Windows paths) so reviewers know what CI must prove. -->
