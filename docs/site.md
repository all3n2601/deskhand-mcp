# Docs site (R8.5)

The Markdown files under `docs/` can be built into a static, offline-capable HTML site with [mdBook](https://github.com/rust-lang/mdBook) (pinned to `v0.5.4`).

> **Deployed from `main`.** The site is published at <https://all3n2601.github.io/deskhand-mcp/> by `.github/workflows/docs-deploy.yml` after a push to `main` that changes the docs or the book. CI builds and verifies the same site on every pull request and uploads it as a workflow artifact (`docs-site`).

## What is guaranteed

- **Every doc is accounted for.** `scripts/check-docs-site.mjs` walks all `*.md` files under `docs/` (except `docs/SUMMARY.md`) and fails if any file is neither listed in `docs/SUMMARY.md` nor explicitly listed with a reason in `ci/docs-site-exclude.json`. It also fails on stale exclusions, duplicate entries, or files listed in both places.
- **Non-Markdown files are accounted for too.** The same script fails on any non-`.md` file under `docs/` that no published doc links to and `ci/docs-site-assets.json` does not list with a reason, and on Markdown written as `.MD` or `.markdown`.
- **`docs/tools.md` stays generated and test-guarded.** The site builds directly from `docs/tools.md` without forking or copying it into the repository. `scripts/check-docs-site.mjs` also verifies that `tools.md` remains in `docs/SUMMARY.md` and that `tools.html` is rendered.
- **No external JS, CDNs, fonts, or analytics.** mdBook `v0.5.4` bundles fonts and search scripts locally (no remote Google Fonts), and `book.toml` sets `mathjax-support = false`. `scripts/check-docs-site.mjs --check-html` scans rendered HTML and CSS for external resource loads (`<script src>`, `<link href>`, `<img src>`, `<iframe src>`, CSS `@import`/`url(...)`, etc.) and common analytics/CDN references, and fails on any match.
- **Offline internal link and anchor checking.**
  - Source Markdown links and anchors are checked directly against `docs/` (and repo-relative `../` links are verified to exist in the repository).
  - During the site build (`scripts/build-docs-site.mjs`), repo-relative links that point outside `docs/` (such as `../bench/results.json` or `../CHANGELOG.md`) are rewritten in a temporary staging copy to `https://github.com/all3n2601/deskhand-mcp/{blob|tree}/main/<path>` so the built static site has no dangling `../` paths while `docs/*.md` stays valid for local and GitHub browsing. Plain `<a href="https://...">` links never fetch anything offline.
  - Rendered HTML files are then checked so every relative link, asset, and `#anchor` resolves to an existing file and rendered `id`/`name` inside the built site directory.

## Building and checking locally

No Node dependencies are required (Node 18 or later). Download the pinned `mdbook` v0.5.4 binary for your platform (checksums are pinned in `scripts/build-docs-site.mjs`), or install it from source with `cargo install mdbook --version 0.5.4 --locked`.

```sh
# 1. Check nav coverage and source Markdown links (no mdbook needed)
node scripts/check-docs-site.mjs

# 2. Build the site into dist/docs-site and run full HTML offline/link checks
node scripts/build-docs-site.mjs --mdbook /path/to/mdbook

# Optional: inspect the built site locally
open dist/docs-site/index.html
```

Running `mdbook build` directly at the repository root also works with `book.toml` (output goes to `dist/docs-site`), though it skips the staging rewrite for `../` repo links and the post-build HTML checker.

## Look and feel

The site opens on `docs/introduction.md` (the first line of `docs/SUMMARY.md`). Its favicon and brand colours live in `book-theme/` next to `book.toml` (`theme = "book-theme"` and `additional-css`), not under `docs/`; `scripts/build-docs-site.mjs` copies that folder into the staging tree. The CSS must not load anything from outside, and the HTML check enforces that for the whole site. The logo files are in `docs/assets/` (`logo.svg` for light pages, `logo-dark.svg` for dark ones, `logo-mark.svg` for the square mark); `social-preview.png` is the repository's social preview image, which GitHub only lets a maintainer upload by hand (Settings, General, Social preview).

## Adding or excluding a doc

1. Add a new `docs/my-page.md` file.
2. Either add it to the right section of `docs/SUMMARY.md`, **or** add `{ "path": "my-page.md", "reason": "..." }` to `ci/docs-site-exclude.json`.
3. A published doc may still link to an excluded doc: the build drops that link (the label stays, followed by a plain-text pointer to the file in the repository), so nothing on the site links to it. Excluded docs are never copied into the site.
4. A non-Markdown file under `docs/` (image, data) is copied into the site as is, so it must either be linked from a published doc or be listed with a reason in `ci/docs-site-assets.json` (`*` matches within one path segment). Markdown must use the exact `.md` extension; `.MD` or `.markdown` files are rejected.
5. Run `node scripts/check-docs-site.mjs` (and `node --test scripts/test/docs-site.test.mjs`).

## CI job (`docs-site`)

`.github/workflows/ci.yml` includes a `docs-site` job that:

1. Downloads the pinned `mdbook` `v0.5.4` binary (`x86_64-unknown-linux-musl`) and verifies its SHA-256 checksum.
2. Runs `node scripts/build-docs-site.mjs --mdbook <path>` (nav check, source link check, staging build, offline asset check, and rendered HTML link/anchor check).
3. Uploads `dist/docs-site/` as the `docs-site` artifact (14-day retention).

`scripts/test/docs-site.test.mjs` runs automatically inside the existing `node-scripts` CI job on Node 18 and 22.

## How the site is deployed

`.github/workflows/docs-deploy.yml` is separate from `ci.yml`. It runs on a push to `main` that touches `docs/`, `book.toml`, the site scripts or `CHANGELOG.md`, or by hand (**Actions → docs-deploy → Run workflow**, on `main`); both jobs refuse any other ref. It needs **no repository secrets**.

One-time setup, already done: **Settings → Pages → Build and deployment → Source: GitHub Actions**. After a run, GitHub prints the Pages URL in the `deploy` job summary.

To check the exact HTML that would be deployed before enabling Pages, download the `docs-site` artifact from any green CI run and open `index.html` locally.

Note: `book.toml` sets `edit-url-template` to `https://github.com/all3n2601/deskhand-mcp/edit/main/{path}`. If this repository is renamed or moved, update `git-repository-url`, `edit-url-template` in `book.toml`, and `REPO_URL` in `scripts/build-docs-site.mjs`.
