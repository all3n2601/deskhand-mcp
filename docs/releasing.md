# Releasing

How a version gets to npm, the MCP Registry and the releases page. The order matters, because publishing the release is the step that cannot be taken back.

Three workflows are involved:

| Workflow | Runs when | Does |
| -------- | --------- | ---- |
| `release-assets.yml` | You dispatch it, against a **draft** release | Builds the Windows and Linux binaries and the Chrome extension zip, attaches the signed Zen add-on, and rewrites `SHA256SUMS.txt` over every asset. |
| `publish-mcp.yml` | The release's `v*` tag is pushed, which happens when you publish the release | Publishes `deskhand-mcp` to npm with trusted publishing (skipped if that version is already there), then registers the version with the MCP Registry through GitHub OIDC. No token is stored anywhere. |
| `ci.yml` | Every pull request | The required checks. |

A draft release has no tag, so nothing fires until you publish it.

## Steps

1. **Bump the version everywhere it is declared**, in one pull request: `macos/Sources/ServerIdentity.swift` (`serverVersion`), `windows-linux/Cargo.toml`, `npm/package.json`, both entries in `server.json`, and `chrome-extension/manifest.json` and `firefox-extension/manifest.json`. `release-assets.yml` fails if a built binary reports a different version from the one you dispatch. Add the version to `CHANGELOG.md`.
2. **Sign the Zen add-on again.** Mozilla signs each version number once. Follow the Zen steps in the README, then commit the new `.xpi` under `firefox-extension/signed/`. `scripts/zen-signed.test.mjs` fails CI if the signed file does not match `firefox-extension/`. This needs an addons.mozilla.org API key in `WEB_EXT_API_KEY` and `WEB_EXT_API_SECRET`.
3. **Merge the pull request** once the four required checks pass. The repository squash-merges, so write the PR title as a Conventional Commit.
4. **Build the macOS universal binary** on a Mac, from `main`:
   ```sh
   cd macos
   swift build -c release --arch arm64 --arch x86_64
   ```
   Copy the universal `deskhand` out of `.build/apple/Products/Release/`, ad-hoc sign it with `codesign --force --sign - deskhand`, and zip it as `deskhand-macos-universal.zip` with `deskhand` at the top of the zip. The npm launcher extracts that name and expects the binary at the root. Run the extracted binary once to make sure it starts and reports the version you expect.
5. **Create a draft release** and upload the zip. The draft must stay a draft:
   ```sh
   gh release create vX.Y.Z --draft --target main --title "Deskhand X.Y.Z" \
     --notes-file <notes> deskhand-macos-universal.zip
   ```
6. **Build the rest:**
   ```sh
   gh workflow run release-assets.yml --ref main -f version=X.Y.Z
   ```
   Wait for it to pass, then check the draft has all seven assets: the macOS, Windows and Linux (x64 and arm64) archives, the Chrome extension zip, the signed `.xpi`, and `SHA256SUMS.txt`.
7. **Publish the release:** `gh release edit vX.Y.Z --draft=false --latest`. That pushes the tag and runs `publish-mcp.yml`. Watch it finish, then check:
   ```sh
   npm view deskhand-mcp version
   curl -s "https://registry.modelcontextprotocol.io/v0/servers?search=io.github.all3n2601/deskhand-mcp"
   npx -y deskhand-mcp   # in a clean home directory; it should download and answer initialize
   ```
8. **Update the docs that quote the version**, such as the README and the site, in a follow-up pull request. `scripts/site-check.mjs` compares the site's version with `npm/package.json`.

## One-time setup

- **npm trusted publishing.** `publish-mcp.yml` must be the trusted publisher for `deskhand-mcp`: `npm trust github deskhand-mcp --file publish-mcp.yml --repo all3n2601/deskhand-mcp --allow-publish`. This needs an interactive npm login with two-factor authentication; npm refuses it for tokens that bypass 2FA. Until it is configured, the npm step of the workflow fails. Renaming the workflow file breaks the trust. Check it with `npm trust list deskhand-mcp`.
- **MCP Registry.** The name `io.github.all3n2601/deskhand-mcp` must match `mcpName` in `npm/package.json` and `name` in `server.json`. The first publish of a brand-new package cannot use trusted publishing, so do it once by hand with a short-lived token that bypasses 2FA, then revoke the token.

## If something goes wrong

- **A tag was pushed before the assets were uploaded.** The launcher downloads from the release, so `npx deskhand-mcp` fails until the assets exist. Upload them and re-run `release-assets.yml`.
- **npm says the version already exists.** The workflow skips npm in that case and carries on to the registry. You cannot republish a version; bump it.
- **A bad release.** `npm deprecate deskhand-mcp@X.Y.Z "reason"`, and ship a patch. The `deprecate-mcp.yml` workflow handles the registry side.
