# Contributing to Deskhand

Thanks for helping. Deskhand drives a person's real desktop apps and signed-in browsers, so changes are held to a high bar for safety and for not interrupting the user. This page covers how to build, test and send a change.

## Ground rules

- **Background first.** An action must never move the user's pointer, take focus or open a window unless the tool is documented to. `COMPUTER_USE_BACKGROUND_ONLY=1` must keep refusing those fallbacks with `foreground_required`.
- **Fail closed.** If a target, frame, snapshot or policy cannot be verified, refuse before mutating anything. Never retry blindly with coordinates.
- **Secrets stay out.** Password and one-time-code fields are refused, and their values never appear in tool output, logs or tests.
- **Same schema everywhere.** The Swift (macOS) and Rust (Windows/Linux) servers advertise the same tool schemas. A tool only one platform can run goes in `MACOS_ONLY_TOOLS` in `windows-linux/src/tools.rs`.

## Setup

| Part | Needs | Build |
| ---- | ----- | ----- |
| macOS server | macOS 14+, Xcode command line tools | `cd macos && swift build -c release` |
| Windows/Linux server | The Rust toolchain pinned in `rust-toolchain.toml` (rustup installs it on first use) | `cd windows-linux && cargo build --release` |
| Extensions and scripts | Node 22 | none; plain JavaScript |

On Linux, install the screen-capture build dependencies listed under **Build** in the README.

## Tests

CI runs everything below on every pull request. Run what your change touches before pushing.

```sh
# Rust (Windows/Linux server)
cd windows-linux
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked

# Swift (macOS server)
cd macos && swift build -c release && swift test

# Extensions, Zen page scripts and tool parity
node --test chrome-extension/background.test.mjs
node --test firefox-extension/background.test.mjs
node scripts/build-zen-page-scripts.test.mjs
node scripts/check-tool-parity.mjs
node scripts/tool-defs.mjs --check

# Real Chrome (a throwaway Chrome for Testing profile, never your own)
node scripts/snapshot-dom.test.mjs --chrome <Chrome for Testing binary>
node scripts/e2e-browser.mjs --server <deskhand binary> --chrome <Chrome for Testing binary>
```

The README's **Tests** section lists the macOS process, broker and bridge scripts.

Clippy on macOS reports `never used` warnings for code that only the Linux or Windows builds use. CI lints those targets, so ignore them locally and watch the Linux and Windows jobs.

## Making a change

1. **Branch from `main`.** `main` is protected: nothing is pushed to it directly, and a pull request needs its checks green before it merges. Use a short descriptive branch name such as `feat/fill-date-inputs` or `fix/upload-stale-input`.
2. **Write the test first.** Watch it fail for the right reason, then make it pass. Browser behavior is tested against real Chrome with `snapshot-dom.test.mjs`; Rust and Swift logic have unit tests next to the code.
3. **Keep the change one thing.** Large mechanical changes (formatting, file moves) go in their own commit so reviews stay readable.
4. **Update the docs** the change makes wrong: the README, `docs/`, and `skills/deskhand/SKILL.md` if an agent would behave differently.

### Rules for specific areas

- **Tool definitions.** Edit them with `scripts/tool-defs.mjs`, which rewrites the Swift list (`macos/Sources/ToolSchemas.swift`) and the Rust list (`windows-linux/src/tools.rs`) together. Then `node scripts/check-tool-parity.mjs` must pass. Instructions text lives in `ServerIdentity.swift` and `SERVER_INSTRUCTIONS` and must match.
- **Chrome page code.** `chrome-extension/background.js` is the single source for in-page readers and form logic. After changing it, regenerate the Zen copy with `node scripts/build-zen-page-scripts.mjs` and commit the result.
- **Rust.** Code is formatted with `cargo fmt` and must pass clippy with `-D warnings`. Items used by only one platform get a narrow `#[cfg_attr(..., allow(dead_code))]`, not a blanket allow.
- **Swift.** Add new code to the file for its concern under `macos/Sources/`; `main.swift` holds only the entry point.
- **Benchmarks and the capability matrix.** After changing numbers, redraw the charts with `node scripts/readme-charts.mjs`.
- **Toolchain.** Bump `rust-toolchain.toml` on purpose, in its own pull request, after fixing whatever the new clippy flags.

## Commits and pull requests

- Commit subjects use [Conventional Commits](https://www.conventionalcommits.org/): `feat(browser): ...`, `fix(windows): ...`, `refactor(macos): ...`, `ci: ...`, `docs: ...`, `test: ...`, `chore: ...`. Say why in the body when it is not obvious.
- Pull requests are **squash-merged**, so the PR title becomes the commit on `main`: write it as a Conventional Commit subject.
- Fill in the pull request template. Say what you tested and what you could not (for example, Linux or Windows paths you could not run locally).
- Required checks: `cargo test (ubuntu-latest)`, `cargo test (windows-latest)`, `swift build (macOS)` and `extension tests and tool parity`. Fix a red check on the branch; do not retry until it passes by luck.

## Releasing

Maintainers cut releases as described in [docs/releasing.md](docs/releasing.md). User-visible changes get a line in [CHANGELOG.md](CHANGELOG.md) under the next version. [docs/README.md](docs/README.md) indexes the rest of the documentation.

## Reporting bugs and security issues

Use the issue forms for bugs and feature requests. Do **not** open a public issue for a vulnerability; follow [SECURITY.md](SECURITY.md).

## Code of conduct

Participation is governed by the [Code of Conduct](CODE_OF_CONDUCT.md).

## License

By contributing you agree that your work is licensed under the project's [Apache-2.0 license](LICENSE).
