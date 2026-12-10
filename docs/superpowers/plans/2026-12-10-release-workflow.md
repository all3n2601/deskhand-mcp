# Release Workflow Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Two dispatched workflows, Prepare release and Release, take a version number to npm, the MCP Registry, a GitHub release with the Chrome zip and every binary, and a self-updating signed Zen add-on.

**Architecture:**
- One tested Node script, `scripts/release-version.mjs`, owns every version edit, the CHANGELOG move, the release notes and the consistency check.
- A second script, `scripts/zen-updates.mjs`, writes Mozilla's update manifest.
- The existing build jobs move into a reusable workflow, which gains a macOS job.
- `prepare-release.yml` opens the release PR and `release.yml` ships it.
- `publish-mcp.yml` is unchanged apart from being dispatched.

**Tech Stack:**
- GitHub Actions (`workflow_dispatch`, `workflow_call`), the `gh` CLI, and Node 22/24 with no new dependencies.
- `web-ext sign` through `npx`.
- Swift (macOS universal build), Rust (Windows and Linux builds).

**Spec:** `docs/superpowers/specs/2026-12-10-release-workflow-design.md`

## Global Constraints

- `publish-mcp.yml` keeps its file name and its OIDC publish job, because npm trusts it by file name. Release dispatches it with `-f version=<v>`.
- **Secrets:** `AMO_JWT_ISSUER` and `AMO_JWT_SECRET` are passed to `web-ext` as `WEB_EXT_API_KEY` and `WEB_EXT_API_SECRET`. They are never echoed. No other secrets.
- **Permissions:** the default token is read-only, so every job declares its own `permissions:`.
  - Prepare: `contents: write`, `pull-requests: write`, `actions: write`.
  - Release: `contents: write`, `actions: write`.
- **Names:**
  - release branch `release/v<version>`;
  - PR title `chore(release): <version>`;
  - tag `v<version>`.
- **Asset names, unchanged:**
  - `deskhand-macos-universal.zip`
  - `deskhand-windows-x64.zip`
  - `deskhand-linux-x64.tar.gz`
  - `deskhand-linux-arm64.tar.gz`
  - `deskhand-chrome-extension.zip`
  - `deskhand-zen-<version>.xpi`
  - `SHA256SUMS.txt`
  - plus a new `zen-updates.json`.
- **Zen update URL:** `https://github.com/all3n2601/deskhand-mcp/releases/latest/download/zen-updates.json`. The add-on id is `deskhand-zen@all3n2601.github.io`.
- The CHANGELOG heading is `## [Unreleased]`, with brackets. A released section reads `## [<version>] - <YYYY-MM-DD>`.
- **`bump` rewrites only "is published" text:**
  - in `docs/site/index.html`: the status-pill text `v<old> is on npm…` and the three availability tags `v<old>`;
  - the README `.xpi` link.
  
  It never touches the dated observations: `index.html:293` and `:621`, README's "a Mac running 0.11.0", and `docs/verification.md`.
- Release builds the newest `main` commit whose subject starts with `chore(release): <version>`. If `main` has moved past it, a warning in the step summary lists the commits left out.
- Re-running either workflow is safe. The signature is skipped when a matching signed `.xpi` exists. The branch and PR are updated rather than duplicated. A draft release is reused, and npm is skipped when the version is already there.

## Review Focus

- **The version in only some files** (a hand edit, a half-applied bump). Release must refuse before building, naming each stale file. → `check` test in Task 1.
- **`main` moved past the release commit** before Release ran. Build the release commit and warn; never build HEAD silently. → `findReleaseCommit` test in Task 3.
- **A re-run after a partial release** (draft exists, npm done, registry failed). No duplicate release, no second signing. → idempotency steps in Tasks 2 and 4, plus `zen-signed` skip logic tested in Task 1.
- **An empty or missing Unreleased section.** Prepare must refuse with a clear message instead of opening a PR with no notes. → Task 1 test.
- **A downgrade or non-semver version** typed into the dispatch box. Refused. → Task 1 test.

---

### Task 1: `scripts/release-version.mjs`

**Files:** Create `scripts/release-version.mjs` and `scripts/release-version.test.mjs`. Add the test to the `extension tests and tool parity` job in `.github/workflows/ci.yml`.

**Interfaces (all pure over a `root` directory, so tests run on a temp copy):**
- `export function currentVersion(root) -> string`, from `npm/package.json`.
- `export function bump(root, version) -> string[]`, which returns the files changed. It edits:
  - `macos/Sources/ServerIdentity.swift` (`let serverVersion = "…"`);
  - `windows-linux/Cargo.toml` (package `version`) and `windows-linux/Cargo.lock` (the `deskhand-native` package entry);
  - `npm/package.json`;
  - `server.json` (`.version` and `.packages[0].version`);
  - `chrome-extension/manifest.json` and `firefox-extension/manifest.json`;
  - the "is published" text in `docs/site/index.html`;
  - the README `.xpi` link.
  
  It also makes sure `firefox-extension/manifest.json` has `browser_specific_settings.gecko.update_url` set to the Zen update URL, which is idempotent.
  
  It throws:
  - `not a version: <v>` unless the version matches `^\d+\.\d+\.\d+$`;
  - `<v> is not newer than <current>` otherwise.
- `export function moveChangelog(root, version, date) -> void`. It throws `CHANGELOG has nothing under [Unreleased]` when the section is empty. Otherwise it inserts `## [<version>] - <date>` under a fresh empty `## [Unreleased]`.
- `export function notes(root, version) -> string`: that section's body, without the heading.
- `export function check(root, version) -> string[]`: human-readable mismatches. An empty array means consistent.
- CLI:
  - `node scripts/release-version.mjs bump <v>` also runs `moveChangelog` with today's UTC date;
  - `… check <v>` exits 1 and lists the mismatches;
  - `… notes <v>` prints the notes.

- [ ] **Step 1: Write the failing tests.** They copy the real files into a temp dir:
  - `bump(tmp, "0.12.0")` → `check(tmp, "0.12.0")` is `[]`. The Swift, Cargo.toml, Cargo.lock, npm, server.json (both), both manifests, index.html pill and tags, and README link all say 0.12.0. `index.html` still contains `version 0.11.0` in the doctor sentence. The firefox manifest's `update_url` equals the constant.
  - `bump` twice leaves one `update_url`.
  - `bump(tmp, "0.11.0")` throws `/is not newer/`, and `bump(tmp, "1.2")` throws `/not a version/`.
  - After `bump`, reverting just `server.json` makes `check` return exactly one entry mentioning `server.json`.
  - `moveChangelog(tmp, "0.12.0", "2026-12-11")`:
    - the file has `## [Unreleased]\n\n## [0.12.0] - 2026-12-11`;
    - `notes(tmp, "0.12.0")` contains `read_text`;
    - a second `moveChangelog` throws `/nothing under \[Unreleased\]/`.
- [ ] **Step 2:** Run `node scripts/release-version.test.mjs` → FAIL (the module is missing).
- [ ] **Step 3:** Implement. Make targeted regex edits for the text files and JSON parse/stringify for the JSON files, keeping each file's existing indentation and trailing newline.
- [ ] **Step 4:** The test passes. Also run `node scripts/site-check.mjs` on a bumped temp copy: copy `docs/site`, README and npm, then run with `SITE_DIR`/root options as site-check supports. Expect it to pass.
- [ ] **Step 5:** Commit `feat(release): one script for version bumps, the CHANGELOG and release notes`.

### Task 2: Build jobs as a reusable workflow, plus macOS and the Zen update file

**Files:**
- Create `.github/workflows/build-release.yml`, `scripts/zen-updates.mjs` and `scripts/zen-updates.test.mjs`.
- Modify `.github/workflows/release-assets.yml`, `.github/workflows/ci.yml` (add the new test).

**Interfaces:**
- **`build-release.yml`:** `on: workflow_call`.
  - Inputs:
    - `version` (string, required);
    - `ref` (string, required: the commit to build).
  - Jobs: the existing `linux` (x64 and arm64), `windows`, `extension` and `zen` jobs, moved verbatim, each checking out `inputs.ref`. They keep their version checks.
  - New job **`macos`** on `macos-latest`:
    1. `swift build -c release --arch arm64 --arch x86_64` in `macos/`;
    2. copy `.build/apple/Products/Release/deskhand`;
    3. `codesign --force --sign - deskhand`;
    4. check the version it reports with the same `initialize` probe used for Linux;
    5. `zip deskhand-macos-universal.zip deskhand`, with the binary at the zip root;
    6. upload it as an artifact.
  - New job **`zen-updates`** (needs `zen`):
    - `node scripts/zen-updates.mjs <version> <path to xpi> > zen-updates.json`;
    - upload it as an artifact.
  - Every artifact keeps `retention-days: 1`.
- **`scripts/zen-updates.mjs`:** `export function updateManifest(version, sha256Hex) -> object` returns:
  ```json
  {"addons":{"deskhand-zen@all3n2601.github.io":{"updates":[{"version":"<v>","update_link":"https://github.com/all3n2601/deskhand-mcp/releases/download/v<v>/deskhand-zen-<v>.xpi","update_hash":"sha256:<hex>"}]}}}
  ```
  The CLI hashes the given file.
- **`release-assets.yml`** keeps its `workflow_dispatch` input and its `upload` job. Its build jobs become one `uses: ./.github/workflows/build-release.yml` call with `ref: ${{ github.sha }}`. Its upload now also uploads the macOS zip and `zen-updates.json`, and the header comment is updated.

- [ ] **Step 1:** Write a failing test for `updateManifest("0.12.0", "ab…")`, asserting the exact object above. The CLI test hashes a temp file and compares against `crypto`.
- [ ] **Step 2:** Run it → FAIL. Implement. Run it → PASS.
- [ ] **Step 3:** Move the jobs and add `macos` and `zen-updates`. Run `npx --yes actionlint@1` (or the `rhysd/actionlint` binary from its GitHub release, pinned) on both workflow files; zero findings.
- [ ] **Step 4:** Commit `feat(release): reusable release build with the macOS universal binary and Zen update file`.

### Task 3: Prepare release

**Files:** Create `.github/workflows/prepare-release.yml`. Modify `.github/workflows/ci.yml` (add the `workflow_dispatch:` trigger) and `.gitignore`, which already has `.amo-upload-uuid`; verify it does.

**Interfaces:**
- `prepare-release.yml`: `workflow_dispatch` with input `version`.
- One job on `ubuntu-latest`, with Node 22. Steps, in order:
  1. Check out `main` with full history.
  2. `node scripts/release-version.mjs bump <v>`. A failure stops the run with the script's message.
  3. `node scripts/build-zen-page-scripts.mjs`.
  4. **Sign the Zen add-on:**
     - if `firefox-extension/signed/deskhand-zen-<v>.xpi` exists and `node scripts/zen-signed.test.mjs` passes, skip;
     - else run `npx -y web-ext@8 sign --channel=unlisted --source-dir firefox-extension --artifacts-dir "$RUNNER_TEMP/zen" --ignore-files 'signed/**' '*.test.mjs' PRIVACY.md`, with the env from the AMO secrets;
     - copy the result to `firefox-extension/signed/deskhand-zen-<v>.xpi`;
     - run `zen-signed.test.mjs`.
  5. Run the fast checks:
     - `node scripts/site-check.mjs`;
     - `node scripts/release-version.mjs check <v>`;
     - `node scripts/check-tool-parity.mjs`;
     - `node scripts/tool-defs.mjs --check`.
  6. Commit as `github-actions[bot]` with the message `chore(release): <v>`, then `git push --force origin HEAD:release/v<v>`.
  7. Open or update the PR:
     - if `gh pr view release/v<v>` finds one, `gh pr edit` the body;
     - else `gh pr create --base main --head release/v<v> --title "chore(release): <v>" --body-file <notes plus a short checklist>`.
  8. `gh workflow run ci.yml --ref release/v<v>`.
- **Also export from `scripts/release-version.mjs`:** `export function findReleaseCommit(logLines, version) -> {sha, leftOut: string[]}`. It takes `git log --format='%H %s' main`, newest first, and returns the newest line whose subject starts with `chore(release): <version>`. `leftOut` is the lines newer than it. It throws `no chore(release): <v> commit on main` if there is none. Task 4 uses it, and it's tested here with the CLI `release-commit <v>`.

- [ ] **Step 1:** Write failing tests for `findReleaseCommit`:
  - the newest match wins;
  - `leftOut` lists the newer commits;
  - the subject `chore(release): 0.12.0 (#40)` (squash suffix) matches;
  - `chore(release): 0.12.01` does not match 0.12.0;
  - none → it throws.
- [ ] **Step 2:** FAIL → implement → PASS.
- [ ] **Step 3:** Write the workflow and the `ci.yml` trigger. Run actionlint; zero findings.
- [ ] **Step 4:** Commit `feat(release): prepare-release workflow opens the version PR and signs the Zen add-on`.

### Task 4: Release

**Files:** Create `.github/workflows/release.yml`.

**Interfaces:**
- `release.yml`: `workflow_dispatch` with input `version`. Jobs:
  1. **`preflight`:**
     - check out `main` with full history;
     - `node scripts/release-version.mjs release-commit <v>` → outputs `sha`, and writes `leftOut` as a warning list to `$GITHUB_STEP_SUMMARY`;
     - check out that sha;
     - run `release-version check <v>` and `zen-signed.test.mjs`;
     - refuse if the tag `v<v>` exists *and* its release is not a draft (`gh release view v<v> --json isDraft`). A draft means resume.
  2. **`build`:** `uses: ./.github/workflows/build-release.yml` with `version` and `ref: needs.preflight.outputs.sha`.
  3. **`release`** (needs build):
     - download the artifacts;
     - `release-version notes <v> > notes.md`;
     - create the draft `gh release create v<v> --draft --target <sha> --title "Deskhand <v>" --notes-file notes.md` if absent, else `gh release edit … --notes-file`;
     - upload every asset with `--clobber`;
     - rewrite `SHA256SUMS.txt` with the same commands as `release-assets.yml`'s upload.
  4. **`smoke`** (needs release, `ubuntu-latest`):
     - `gh release download v<v> --pattern 'deskhand-linux-x64.tar.gz'`;
     - extract it;
     - send the `initialize` probe and expect `"version":"<v>"`;
     - then `COMPUTER_USE_BINARY=$PWD/deskhand node npm/bin/deskhand.js` with the same probe, which proves the launcher starts the binary.
  5. **`publish`** (needs smoke):
     - `gh release edit v<v> --draft=false --latest`;
     - `gh workflow run publish-mcp.yml -f version=<v>`;
     - find that run with `gh run list --workflow publish-mcp.yml --event workflow_dispatch --json databaseId,createdAt` (the newest created after this step began);
     - `gh run watch <id> --exit-status`.

- [ ] **Step 1:** Write the workflow. Run actionlint; zero findings.
- [ ] **Step 2:** **Dry run** without publishing, once this branch is merged. GitHub only dispatches workflows that exist on the default branch, so this check runs after the merge and isn't a gate for the commit. Dispatch against a throwaway version such as `0.0.0-test` that `check` would refuse. Confirm the preflight refuses with the version-mismatch list. Leave no tags or releases behind: check `gh release list` before and after, and delete anything created.
- [ ] **Step 3:** Commit `feat(release): release workflow builds, publishes the GitHub release, then npm and the MCP Registry`.

### Task 5: Docs

**Files:** Modify `docs/releasing.md`, `README.md` (the Zen install paragraph), `CHANGELOG.md` (Unreleased → Added) and `docs/site/index.html`, only if it describes releasing; check with grep.

- `docs/releasing.md` is rewritten around: Prepare release → review and merge the PR → Release.
  - **One-time setup:**
    - the AMO secrets (set 10 December 2026);
    - the Actions PR setting (on 10 December 2026);
    - npm trusted publishing (unchanged).
  - **If something goes wrong:**
    - re-run either workflow;
    - a draft is resumed;
    - npm is skipped if the version is already there;
    - if dispatched CI doesn't satisfy the required checks, close and reopen the PR;
    - if Zen won't follow the GitHub redirect, host `zen-updates.json` on Pages;
    - deprecating a bad version (unchanged).
  - The manual recipe stays as an appendix: the macOS build and `release-assets.yml`.
- **README Zen paragraph:** "From 0.12.0 the add-on updates itself; install it once by hand." The sign-it-yourself instructions move to `docs/releasing.md`.
- **CHANGELOG Added:** "**Release workflows.** `prepare-release.yml` opens the version PR and signs the Zen add-on; `release.yml` builds every binary on GitHub's runners, publishes the release, then npm and the MCP Registry. The Zen add-on updates itself from 0.12.0."

- [ ] **Step 1:** Edit. Run `node scripts/site-check.mjs` → pass.
- [ ] **Step 2:** Commit `docs: release with two workflows`.
