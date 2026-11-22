# Exact-file application uploads

Use `browser_upload_file` first for web forms. Read `browser_snapshot`, identify the `input[file]` index, and provide `tab_id`, the same `session_id`, `index` and absolute local `paths`. The server validates readable regular files; the browser attaches them through CDP. Site policy and tab ownership apply.

A `selected` result verifies filenames and byte sizes supplied by the host against the input or captured selection event. `inputCleared` means the site received the selection event and cleared the input; do not attach again. `attachment_unverified` means attachment was attempted but could not be verified; inspect before retrying. Post-state failures preserve the attachment result. It does not prove the employer received the attachment. Inspect website upload errors/progress and the displayed attachment before submitting. The tool never clicks Submit. Embedded frame inputs are not currently supported. This direct-upload implementation uses the Chrome debugging bridge; the Zen/Firefox extension is a separate capture bridge and does not implement this upload route. Refresh references after page changes. A changed/missing target, disconnected bridge or failed metadata verification requires inspection before retrying.

For native macOS Open panels, call `file_picker_state` with the target `app` and optional window index. Pass the returned `picker_id` to `file_picker_choose` with an absolute `path`, or `action: cancel`. Tokens expire after 120 seconds. Discovery follows only accessibility links belonging to the requested app; disconnected view-service panels are not adopted by guessing. English picker controls are supported.

Choosing requires exact selected-file URL evidence before pressing Open. A panel that omits it is conservatively refused. The Go to Folder keyboard fallback requires an already-focused picker and is unavailable in strict background mode. No automatic foreground switch occurs. A `picker_completed` result verifies panel closure only; verify the application-page attachment separately. Windows/Linux return explicit unsupported for these native tools.

## Validation and activation

Extension dispatch tests use mocked CDP; the upload DOM suite additionally runs real CDP against isolated Chrome. Swift native-picker tests cover pure rules rather than real UI behavior. The local `scripts/fixtures/upload-form.html` and opt-in `native-file-picker.swift` fixture support live follow-up checks without employer forms. Do not describe fixture compilation as successful native picker interaction.

Source/build verification does not reload the running extension or broker. Activation requires the updated extension and binary. Existing live browser connections must be checked separately.
