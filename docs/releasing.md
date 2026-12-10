# Releasing

How a version gets to npm, the MCP Registry and the releases page. Two buttons do it: **Prepare release** opens a pull request, and **Release** publishes after you merge it. Publishing the release is the step that cannot be taken back, so it is last.

| Workflow | Runs when | Does |
| -------- | --------- | ---- |
| `prepare-release.yml` | You dispatch it with a `version` | Bumps the version everywhere, signs the Zen add-on, runs the fast checks, pushes `release/v<version>` and opens the pull request `chore(release): <version>`. |
| `release.yml` | You dispatch it with a `version`, after the PR is merged | Builds every binary on GitHub's runners, creates the draft release, uploads the assets, smoke-tests them, publishes the release, then publishes to npm and the MCP Registry. |
| `publish-mcp.yml` | Dispatched by `release.yml`, or by you, see below. It also runs on a `v*` tag pushed by a person | Publishes `deskhand-mcp` to npm with trusted publishing (skipped if that version is already there), then registers the version with the MCP Registry through GitHub OIDC. |
| `build-release.yml` | Called by `release.yml` and `release-assets.yml` | Builds the macOS universal, Windows and Linux (x64, arm64) binaries and the Chrome zip. It collects (does not build or sign) the committed `firefox-extension/signed/deskhand-zen-<version>.xpi`, only that version's file, and writes `zen-updates.json` from it. |
| `release-assets.yml` | You dispatch it, against a published release | Rebuilds every asset from the commit the tag `v<version>` points at (never from `main`; it fails if the tag does not exist), re-uploads them and rewrites `SHA256SUMS.txt`. |
| `ci.yml` | Every pull request and push to `main`; Prepare release also dispatches it on `release/v<version>` | The required checks. |

The tag that Release creates by publishing the draft is made with `GITHUB_TOKEN`, and events from that token do not start other workflows. That is why Release dispatches `publish-mcp.yml` itself and watches that run.

## Steps

1. **Add the changelog entry.** Put the changes under `## [Unreleased]` in `CHANGELOG.md`. Prepare release turns that heading into the dated version section.
2. **Run Prepare release.** In the Actions tab, pick **Prepare release** and enter the version, such as `0.12.0` (no `v`). From a terminal: `gh workflow run prepare-release.yml -f version=0.12.0`.
   - It checks the version is a plain `x.y.z`, then runs `scripts/release-version.mjs bump`, which updates `macos/Sources/ServerIdentity.swift`, `windows-linux/Cargo.toml`, `windows-linux/Cargo.lock`, `npm/package.json`, `server.json`, both extension manifests (and sets the Zen add-on's `update_url`), the "is published" text on the site and the README `.xpi` link, and moves the CHANGELOG. It leaves dated observations alone. It then rebuilds the Zen page scripts (`scripts/build-zen-page-scripts.mjs`).
   - It runs the fast checks (site check, `release-version.mjs check`, tool parity, `tool-defs.mjs --check`) before signing, so a mistake does not spend the version number with Mozilla.
   - It signs the Zen add-on with the AMO secrets, using a pinned `web-ext`. Mozilla signs each version number once, so if a signed `.xpi` for that version already exists (on `release/v<version>`, or in a `zen-signed-<version>` artifact from an earlier run) it reuses it. If signing fails, the run keeps `web-ext`'s upload id as the `amo-upload-uuid-<version>` artifact, and the next run puts it back so `web-ext` can reuse that upload rather than upload again.
   - It checks the signed add-on matches the source, force-pushes `release/v<version>`, opens the pull request `chore(release): <version>` (or updates the open one) and dispatches `ci.yml` on the branch.
3. **Review and merge the pull request** once the required checks pass. The repository squash-merges, and the title is already a Conventional Commit.
4. **Run Release.** Pick **Release** and enter the same version, or `gh workflow run release.yml -f version=0.12.0`.
   - Preflight builds the newest `main` commit whose subject starts with `chore(release): <version>`. If `main` has moved past it, the step summary warns and lists the commits that are left out.
   - Preflight also checks every declared version matches and the signed add-on is there. It refuses to go on if the release is already published, if the tag exists without a release, or if the tag points at another commit.
   - It builds, creates or resumes the draft release, uploads the assets (`deskhand-macos-universal.zip`, `deskhand-windows-x64.zip`, `deskhand-linux-x64.tar.gz`, `deskhand-linux-arm64.tar.gz`, `deskhand-chrome-extension.zip`, `deskhand-zen-<version>.xpi`, `zen-updates.json`) and rewrites `SHA256SUMS.txt`. `zen-updates.json` is deliberately not in `SHA256SUMS.txt`: it is the update pointer Zen polls, not a download, and it carries the `.xpi`'s own hash.
   - It smoke-tests the Linux binary and the npm launcher. Before publishing it checks the draft holds exactly those eight files (the seven assets and `SHA256SUMS.txt`), and fails listing anything missing or unexpected. Then it publishes the release, dispatches `publish-mcp.yml` and watches it.
5. **Check the result:**
   ```sh
   npm view deskhand-mcp version
   curl -s "https://registry.modelcontextprotocol.io/v0/servers?search=io.github.all3n2601/deskhand-mcp"
   npx -y deskhand-mcp   # in a clean home directory; it should download and answer initialize
   ```

## One-time setup

- **AMO secrets (set 10 December 2026).** The repository secrets `AMO_JWT_ISSUER` and `AMO_JWT_SECRET` are an addons.mozilla.org API key. Prepare release passes them to `web-ext` as `WEB_EXT_API_KEY` and `WEB_EXT_API_SECRET` and never prints them. To rotate them, create a new key at addons.mozilla.org and update both secrets.
- **Actions may open pull requests (turned on 10 December 2026).** Settings, Actions, General, "Allow GitHub Actions to create and approve pull requests" is on. The default workflow token stays read-only, and each job asks for the permissions it needs. Without the setting, Prepare release pushes the branch but cannot open the PR.
- **npm trusted publishing.** `publish-mcp.yml` must be the trusted publisher for `deskhand-mcp`: `npm trust github deskhand-mcp --file publish-mcp.yml --repo all3n2601/deskhand-mcp --allow-publish`. This needs an interactive npm login with two-factor authentication; npm refuses it for tokens that bypass 2FA. Until it is configured, the npm step of the workflow fails. This is unchanged by the release workflows. Renaming the workflow file breaks the trust. Check it with `npm trust list deskhand-mcp`.
- **MCP Registry.** The name `io.github.all3n2601/deskhand-mcp` must match `mcpName` in `npm/package.json` and `name` in `server.json`. The first publish of a brand-new package cannot use trusted publishing, so do it once by hand with a short-lived token that bypasses 2FA, then revoke the token.

## If something goes wrong

- **Either workflow failed part-way.** Run it again with the same version, unless the GitHub release is already published (see the next item). Re-running is safe: the signature is skipped when a matching signed `.xpi` exists, the branch and PR are updated rather than duplicated, a draft release is resumed, and npm is skipped when the version is already there.
- **Re-running Prepare release starts again from `main`.** It force-pushes `release/v<version>`, so a commit pushed to the release branch by hand is lost (except the signed `.xpi`, which the restore step picks up). Put fixes on `main`, then re-run Prepare. Once the release commit is merged and Release has published from it, a broken release commit cannot be redone: ship a new patch version.
- **Mozilla took the upload but signing timed out.** If `web-ext` gave up waiting for Mozilla's approval, the version number may already be used, and a plain re-run is rejected as a duplicate version. A re-run first tries to resume the same upload from the `amo-upload-uuid-<version>` artifact; that is best effort, because `web-ext` resumes an upload but may not be able to resume a version Mozilla already created from it. If the re-run still fails: download the signed `.xpi` for that version from the addons.mozilla.org developer hub (the add-on's versions page), commit it to `release/v<version>` as `firefox-extension/signed/deskhand-zen-<version>.xpi`, and re-run Prepare release. Its restore step finds the file on the branch and skips signing.
- **The release was published but npm or the MCP Registry failed.** A fresh Release run is refused ("already published"). Instead, open that Release run and choose "Re-run failed jobs", or run `gh workflow run publish-mcp.yml -f version=X.Y.Z`. If `mcp-publisher publish` says the version already exists in the registry, that part is done.
- **The pull request's required checks stay pending.** Checks dispatched by a workflow may not count towards the branch protection. Close and reopen the PR to run `ci.yml` as a pull request event.
- **Zen does not update itself.** Zen checks `https://github.com/all3n2601/deskhand-mcp/releases/latest/download/zen-updates.json` (add-on id `deskhand-zen@all3n2601.github.io`). If Zen will not follow GitHub's redirect to the asset, host `zen-updates.json` on GitHub Pages and set `ZEN_UPDATE_URL` in `scripts/release-version.mjs` to it. A version that is already installed keeps its old URL, so install the next one by hand once.
- **A tag was pushed before the assets were uploaded, or a published release has broken assets.** The launcher downloads from the release, so `npx deskhand-mcp` fails until the assets exist. Dispatch `release-assets.yml -f version=X.Y.Z`: it builds the commit the tag `vX.Y.Z` points at (not `main`), replaces the assets and rewrites `SHA256SUMS.txt`. It fails if the tag does not exist. Do not re-run Release: it refuses a published version.
- **npm says the version already exists.** The workflow skips npm in that case and carries on to the registry. You cannot republish a version; bump it.
- **A bad release.** `npm deprecate deskhand-mcp@X.Y.Z "reason"`, and ship a patch. The `deprecate-mcp.yml` workflow handles the registry side.

## Signing the Zen add-on yourself

Prepare release does this for you. To do it by hand, bump the version in `firefox-extension/manifest.json` and run `npx web-ext@8.10.0 sign --channel=unlisted --source-dir firefox-extension --artifacts-dir /tmp/zen-signed --ignore-files 'signed/**' '*.test.mjs' PRIVACY.md`. It needs an addons.mozilla.org API key in `WEB_EXT_API_KEY` and `WEB_EXT_API_SECRET`. Copy the `.xpi` into `firefox-extension/signed/`. `scripts/zen-signed.test.mjs` fails CI if the signed file does not match `firefox-extension/`.

## Appendix: the manual release

Use this only if the workflows are unavailable. It is the flow used before 0.12.0.

1. **Bump the version everywhere it is declared**, in one pull request: `macos/Sources/ServerIdentity.swift` (`serverVersion`), `windows-linux/Cargo.toml` and the `deskhand-native` entry in `windows-linux/Cargo.lock`, `npm/package.json`, both entries in `server.json`, and `chrome-extension/manifest.json` and `firefox-extension/manifest.json`. `release-assets.yml` fails if a built binary reports a different version from the one you dispatch. Add the version to `CHANGELOG.md`.
2. **Sign the Zen add-on again.** Mozilla signs each version number once. Follow "Signing the Zen add-on yourself" above, then commit the new `.xpi` under `firefox-extension/signed/`. `scripts/zen-signed.test.mjs` fails CI if the signed file does not match `firefox-extension/`. This needs an addons.mozilla.org API key in `WEB_EXT_API_KEY` and `WEB_EXT_API_SECRET`.
3. **Merge the pull request** once the four required checks pass. The repository squash-merges, so write the PR title as a Conventional Commit.
4. **Build the macOS universal binary** on a Mac, from `main`:
   ```sh
   cd macos
   swift build -c release --arch arm64 --arch x86_64
   ```
   Copy the universal `deskhand` out of `.build/apple/Products/Release/`, ad-hoc sign it with `codesign --force --sign - deskhand`, and zip it as `deskhand-macos-universal.zip` with `deskhand` at the top of the zip. The npm launcher extracts that name and expects the binary at the root. Run the extracted binary once to make sure it starts and reports the version you expect.
5. **Create a draft release** and upload the zip. The draft must stay a draft until step 6:
   ```sh
   gh release create vX.Y.Z --draft --target main --title "Deskhand X.Y.Z" \
     --notes-file <notes> deskhand-macos-universal.zip
   ```
6. **Publish the release:** `gh release edit vX.Y.Z --draft=false --latest`. That pushes the tag and runs `publish-mcp.yml`. Until step 7 finishes, `npx deskhand-mcp` works only on macOS, so go straight on.
7. **Build the rest from the tag.** `release-assets.yml` builds only a tag that exists, which is why it comes after publishing:
   ```sh
   gh workflow run release-assets.yml -f version=X.Y.Z
   ```
   Wait for it and `publish-mcp.yml` to pass, then check the release has all eight files: the macOS, Windows and Linux (x64 and arm64) archives, the Chrome extension zip, the signed `.xpi`, `zen-updates.json` and `SHA256SUMS.txt`. Then check:
   ```sh
   npm view deskhand-mcp version
   curl -s "https://registry.modelcontextprotocol.io/v0/servers?search=io.github.all3n2601/deskhand-mcp"
   npx -y deskhand-mcp   # in a clean home directory; it should download and answer initialize
   ```
8. **Update the docs that quote the version**, such as the README and the site, in a follow-up pull request. `scripts/site-check.mjs` compares the site's version with `npm/package.json`.

