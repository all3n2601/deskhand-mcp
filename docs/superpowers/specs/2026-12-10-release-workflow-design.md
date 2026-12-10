# Release workflow: two buttons from version number to npm, the MCP Registry, Chrome and Zen

Date: 10 December 2026. Status: design, for approval.

## Why

Today, releasing is a ten-step manual checklist (`docs/releasing.md`):
- a version bump in seven files;
- signing the Zen add-on on the maintainer's machine;
- building the macOS universal binary on that machine;
- a draft release;
- a dispatched assets workflow;
- publishing by hand;
- a follow-up docs PR.

It is slow and easy to get wrong, and Zen and Chrome users fall behind because nothing updates them. The maintainer wants one workflow that releases to npm, the MCP Registry, Chrome and Firefox (Zen).

## Decisions made with the maintainer

- **Approach A: two buttons with two checkpoints.**
  1. **Prepare release** (a dispatched workflow, input: a version) opens a pull request that makes the version real everywhere and signs the Zen add-on.
  2. The maintainer reviews and merges it like any other PR.
  3. **Release** (a dispatched workflow, input: the same version) builds everything on GitHub's runners, creates and publishes the GitHub release, and publishes to npm and the MCP Registry.
  
  Nothing reaches users before the second button.
- **Chrome: no Chrome Web Store listing.** Each release attaches the extension zip, built by the workflow, as today.
- **Zen: stay unlisted (self-hosted), but auto-updating.** The add-on names an update file. Each release publishes that file, so installed add-ons update themselves. Signing uses the maintainer's addons.mozilla.org key, stored as repository secrets.

Rejected:
- **B, one button that commits to `main` itself.** It needs a bot to bypass branch protection and leaves no review point.
- **C, a local release script.** It isn't a workflow and depends on the maintainer's Mac.

## Goals

- One dispatch prepares a release PR, one dispatch ships it, and no maintainer machine is involved.
- Every artifact users download is built by the workflow from the merged commit, and checked to report the released version:
  - the macOS universal binary;
  - the Windows and Linux binaries;
  - the Chrome zip;
  - the signed Zen add-on.
- Zen installs update themselves from the first version that carries the update URL onward.
- Re-running either workflow after a partial failure is safe (idempotent).

## Non-goals

- A Chrome Web Store listing (the maintainer's call).
- A public addons.mozilla.org listing.
- Notarizing the macOS binary. It stays ad-hoc signed, as today; the site already lists "notarized build" as not available.
- Automatic releases on every merge.

## Anti-goals (failure even if it "works")

- Publishing anything to users from the Prepare step.
- A release whose assets don't match the merged source, for example a stale signed add-on or a binary reporting another version.
- Secrets in logs or committed files (the AMO key, OIDC tokens).
- Breaking npm trusted publishing. npm trusts `publish-mcp.yml` by file name, so that file keeps its name and its OIDC publish job.

## Constraints found in the repo and on GitHub

- **Events created with `GITHUB_TOKEN` don't trigger other workflows.** That covers a pushed tag, a published release and an opened PR. Two consequences:
  - **Opening the PR at all** needs the repo setting "Allow GitHub Actions to create and approve pull requests". It was off; the maintainer chose to turn it on (done 10 December 2026) rather than add a GitHub App or token.
- **CI on the prepare PR.** A PR opened by the Prepare workflow gets no CI run. Fix: give `ci.yml` a `workflow_dispatch` trigger, and have Prepare dispatch it on the release branch. Required checks are matched by check name on the head commit, so a dispatched run satisfies them. The builder must verify this on the first release.
  - **npm and the MCP Registry.** Publishing the release from Release won't fire `publish-mcp.yml`'s tag trigger. Fix: Release dispatches `publish-mcp.yml` with `version`, which it already accepts. `workflow_dispatch` is allowed with `GITHUB_TOKEN` and needs `actions: write`.
- **Mozilla signs each version number once.** 0.11.1 is already signed (committed on the way to merging PRs #17/#18) without an update URL. Adding the update URL changes the add-on, so it needs a new version.
  - **The first workflow release is 0.12.0** (my call). It adds tools (`read_text`, stable snapshots), so a minor bump fits semver.
  - 0.11.1 stays an interim signed build that is never released.
- **site-check** requires the site's "vX is on npm" text to equal `npm/package.json`'s version. The prepare PR bumps both, so between merging it and pressing Release the site briefly names an unpublished version. Accepted; the docs say to press Release right after merging.
- **The release-assets build steps already work** (Linux x64/arm64, Windows, Chrome zip, version checks, SHA256SUMS). Release reuses them rather than rewriting them.

## Design

### 1. `scripts/release-version.mjs` (pure and tested; used by both workflows)

- `bump(version)` sets the version in:
  - `macos/Sources/ServerIdentity.swift`;
  - `windows-linux/Cargo.toml`, plus `Cargo.lock`'s own package entry;
  - `npm/package.json`;
  - both entries in `server.json`;
  - `chrome-extension/manifest.json` and `firefox-extension/manifest.json`;
  - the site's "is published" text only (`docs/site/index.html`: the status pill and the availability tags, which site-check ties to `npm/package.json`);
  - README's signed `.xpi` link.
  
  It refuses a version that isn't greater than the current one.
  
  It never rewrites version numbers that record something observed (my call). The site's "On 1 December 2026, `deskhand doctor` … at version 0.11.0", the npm card sample, README's "a Mac running 0.11.0" and `docs/verification.md` stay as they are, because rewriting them would claim results for a version nobody ran.
- `changelog(version, date)` turns `## Unreleased` into `## [version] - date` and opens a fresh empty `## Unreleased` above it. It refuses when Unreleased is empty.
- `notes(version)` returns that version's CHANGELOG section, used as the release notes.
- `check(version)` reports every place that disagrees with the version. Release runs it and refuses to build on any mismatch.

### 2. The Zen add-on's update URL

- **Manifest:** `browser_specific_settings.gecko.update_url` = `https://github.com/all3n2601/deskhand-mcp/releases/latest/download/zen-updates.json`. GitHub redirects "latest/download" to the newest release's asset, so nothing needs committing after a release.
- **Update file:** Release generates `zen-updates.json` in Mozilla's update-manifest format:
  - the add-on id is `deskhand-zen@all3n2601.github.io`;
  - each version entry has an `update_link` to that release's `deskhand-zen-<version>.xpi` and an `update_hash` of `sha256:<hex>`.
- **Verify before relying on it:** that Firefox/Zen follows the GitHub redirect for both the update manifest and the `.xpi`. Test it on a throwaway Zen profile with two test versions, or document the result if that can't be done before shipping.

### 3. `.github/workflows/prepare-release.yml` (dispatch: `version`)

1. Check out `main`, run `bump` and `changelog`, and run `build-zen-page-scripts.mjs`.
2. Sign the Zen add-on, unless a signed `.xpi` for this version already exists and `zen-signed.test.mjs` passes, which makes re-runs safe.
   - Secrets: `AMO_JWT_ISSUER` and `AMO_JWT_SECRET`, passed as `WEB_EXT_API_KEY` and `WEB_EXT_API_SECRET`.
   - The command is the README's `web-ext sign --channel=unlisted …`, and the result goes to `firefox-extension/signed/`.
   - `.amo-upload-uuid` is git-ignored.
3. Run the fast checks: site-check, zen-signed, tool parity and `release-version check`.
4. Commit to the branch `release/v<version>` and push, overwriting the branch on a re-run.
5. Open the PR, or update it if it already exists. Its title is `chore(release): <version>` and its body is the CHANGELOG section.
6. Dispatch `ci.yml` on that branch so the required checks run.
- **Permissions:** `contents: write`, `pull-requests: write`, `actions: write`.

### 4. `.github/workflows/release.yml` (dispatch: `version`)

1. **Preflight:**
   - **The commit it builds is the release PR's squash commit** (my call): the newest commit on `main` titled `chore(release): <version>`. If `main` has moved past it, Release still builds that commit and adds a warning to the run summary listing the commits it leaves out, so the release always matches its CHANGELOG section;
   - that commit passes `release-version check <version>`;
   - the tag `v<version>` doesn't exist yet, unless resuming a draft release for this version;
   - the signed `.xpi` matches the source (`zen-signed.test.mjs`).
2. **Build, in parallel:**
   - macOS universal on `macos-latest`: `swift build -c release --arch arm64 --arch x86_64`, ad-hoc `codesign --force --sign -`, zipped as `deskhand-macos-universal.zip` with the binary at the root;
   - the jobs that are in `release-assets.yml` today: Linux x64/arm64, Windows x64, the Chrome zip, and the Zen `.xpi`;
   - `zen-updates.json`.
   
   Every binary job checks the version it reports, as today.
3. **Release:** create, or reuse, a draft `v<version>` targeting the built commit. Its notes come from `release-version notes`. Upload every asset and rewrite `SHA256SUMS.txt`.
4. **Smoke test:**
   - on ubuntu, run the npm launcher from the repo with `DESKHAND_RELEASE` pointing at the draft's assets (or the closest existing override in `npm/bin/deskhand.js`), and expect `initialize` to report the version;
   - if the launcher can't target a draft, check that the Linux tarball runs instead.
5. **Publish:** `gh release edit v<version> --draft=false --latest`.
6. **npm and the MCP Registry:** dispatch `publish-mcp.yml -f version=<version>`. Wait for it, and fail the run if it fails, so the maintainer sees one red or green result.
- **Permissions:** `contents: write` and `actions: write`. `release-assets.yml` stays, for re-uploading assets to an existing release, but its build jobs move into a reusable workflow that both call, so the steps aren't duplicated.

### 5. Docs and tests

- `docs/releasing.md` is rewritten around the two buttons. Recovery stays: a partial release, a version already on npm, deprecating a bad version.
- The one-time setup lists:
  - "Allow GitHub Actions to create and approve pull requests", turned on 10 December 2026 with the default token kept read-only (the maintainer's call; each workflow declares its own permissions);
  - the AMO secrets;
  - npm trusted publishing, unchanged;
  - the `release/*` branch name.
- The README's Zen install text says the add-on updates itself from 0.12.0.
- **Tests:** unit tests for `release-version.mjs`, covering:
  - bump on a copy of the repo's real files;
  - a refused downgrade;
  - the CHANGELOG move;
  - an empty Unreleased refused;
  - notes extraction;
  - `check` catching a single stale file.
- `actionlint` on the new workflows in CI, if it can be added cheaply; otherwise run it locally.

## Left to the builder

- Exact job names and how the existing build jobs are factored into a reusable workflow.
- Whether the smoke test uses a launcher override or the tarball. Read `npm/bin/deskhand.js` first.
- How Release waits for `publish-mcp.yml`: `gh run watch` on the dispatched run, found by its creation time.
- Wording of the PR body and the rewritten `docs/releasing.md`.

## Open risks

- Dispatched CI satisfying required checks, and Zen following GitHub redirects for updates, are both assumed. Each is checked on first use, and the docs say what to do if not: close and reopen the PR as the maintainer, or host `zen-updates.json` on the Pages site.
- The macOS runner's Xcode may differ from the maintainer's. The version check, plus a `--version`/`initialize` run of the universal binary on the runner, catches a broken build. It doesn't catch behaviour that depends on the macOS version.
