# Security policy

Deskhand reads and acts on a person's desktop apps and signed-in browsers. A flaw here can expose or change things the user never meant to share, so please report problems privately.

## Reporting a vulnerability

Do **not** open a public issue or pull request. Use GitHub's private reporting instead: open the repository's **Security** tab and choose **Report a vulnerability**. Include what you found, the platform and version, and the smallest steps that reproduce it. Do not include real credentials or other people's data.

You should get an acknowledgement within a week. Fixes for confirmed issues ship in a patch release and are credited to you unless you prefer otherwise.

## What counts

In scope, for example:

- an agent action that moves the pointer, takes focus or opens a window while background-only mode is on
- a way around the app or site policy, the secure-field refusal, or the credential prompt
- one session reading, driving or closing another session's tabs or windows
- a path that leaks a secret value into tool output, logs or the support folder
- the native-messaging hosts or the broker accepting a peer they should refuse

Out of scope: problems that need the attacker to already control the user's account or machine, and behavior that is documented as macOS-only or unsupported.

## Supported versions

Only the latest release receives fixes.
