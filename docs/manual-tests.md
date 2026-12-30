# Manual tests

Things CI cannot check: real apps, real permissions. Each entry says what was run, on what, and what happened. Nothing is claimed beyond what is written here.

## M1.5 exit check (passed, with caveats below)

> `deskhand append` writes text into TextEdit while another app stays frontmost; read-back confirms; focus-steal counter is 0.

Steps:
1. `cargo build`; `./target/debug/deskhand doctor` must show Accessibility `ok`.
2. Open TextEdit, create a new plain document, click in another app (e.g. Terminal) so it is frontmost.
3. `./target/debug/deskhand append TextEdit --role AXTextArea "hello from deskhand" --metrics`
4. Expect: `verified`, a before/after diff, no `FOCUS STOLEN`, and `focus_steals":0` in the metrics line. The text must be visible in the TextEdit window.
5. Record the result below (date, macOS version, pass/fail, anything odd).

Result: **passed** on the dev Mac (macOS 27.2.1, Apple silicon), run 2026-12-16 by Claude via the CLI.

- TextEdit was launched in the background (`open -g`) on a scratch `.txt`, so Hearth stayed frontmost throughout.
- `deskhand append TextEdit --role AXTextArea "hello from deskhand" --metrics` -> `verified`, before `""`, after `"hello from deskhand"`, 25 ms. Metrics: `focus_steals":0`, `verify_failures":0`. A separate `deskhand tree` read the text back from the AX tree.
- Frontmost app read `Hearth` before and after (via `lsappinfo`, independent of our code), so TextEdit did not take focus.
- Caveat 1, a bug this run found: the first attempt used an AX-based frontmost check that silently returned nothing (the `doctor` check I then added showed `FAIL`), so that run's `focus_steals: 0` meant nothing. Focus detection now uses `lsappinfo` and `doctor` has a `focus detection` check; the result above is from the fixed build.
- Caveat 2: the focus-steal *positive* case (counter goes to 1) is only covered by the `FakePlatform` unit test, not yet seen against a real app that steals focus.
- Caveat 3: the text reached TextEdit's AX value; on disk the scratch file was only written once the document was saved/closed (autosave is asynchronous), so "verified" means the app reports the new value, not that it is saved.
- Press: in the first run I pressed window button `0.1` without identifying it; it was the window's close button, so the document window closed (the scratch file was saved with the text). Harmless here, but `press` needs a known-safe target; I did not repeat it. `press` reports `NOT verified`, as designed.

## Log

### Finder tree read (read-only)
- Machine: Apple silicon Mac, macOS (Darwin 27.2.0), terminal granted Accessibility and Screen Recording.
- `deskhand doctor`: all three checks ok.
- Closed-menu collapsing (macOS, Finder with no windows open, one run, 2026-12): `deskhand tree Finder --full` 362 lines / 16,549 bytes; the default (menus collapsed) 35 lines / 1,214 bytes; `mcp --legacy-names` (since removed) `get_app_state` 35 lines / 897 bytes. The same read through `deskhand-mcp` was about 14 lines / 700 bytes. One app, one sample: it shows the size drop, not a benchmark.
- `deskhand tree Finder --metrics`: 361 nodes, text 16,635 bytes vs json 21,831 bytes, read in ~100 ms. Policy deny and unknown-app errors behaved as expected (`policy_blocked`, `not_found`, exit 1).
- Not tested: any write action, `press`, focus-steal detection against a real app.

### Daemon against Finder (read-only)
- `deskhand daemon --allow Finder`, then `deskhand tree Finder --socket ...` returned the same 361-node tree as in-process mode. Socket file mode was `srw-------`.
- `tree Mail` and `tree "Fin.er"` were both `policy_blocked`. The second one is the regex-lookalike case a security review flagged: before the fix to exact-name process lookup, `Fin.er` would have resolved to Finder while the policy saw a different string.
- A second daemon on the same socket was refused (`already listening`).
- Security review follow-up: a second review suggested `ps -c` might truncate names to 16 chars (policy/name mismatch). On macOS 27.2.1 it does not: `ps -axco pid=,comm=` returned names up to 56 chars. Not re-checked on older macOS; the assumption is documented in `find_pid`.
### M2b: sessions, leases, audit log (daemon on Finder, read-only)
- Real daemon (`--allow Finder`, audit log in a temp dir): `tree Finder` ok, `tree Mail` `policy_blocked`; `deskhand audit` showed 6 records with the sequence intact (session.open, tree/ok, session.close, session.open, tree/policy_blocked, session.close). Log file mode `-rw-------`.
- Restarted the daemon on the same log: `deskhand audit` still reported 6 records, intact.
- Lease conflicts, expiry, takeover and "connection dropped frees leases" are covered by tests with the fake backend and a manual clock, not yet exercised against a real app with two live agents.
- Window-level leases (R7.6, [leases-windows.md](leases-windows.md)): two sessions on two windows, the conflicts, a person's take-back, lapse and a window closed mid-lease are covered by fake-backend tests only. **Not run against a real app**: the open questions for a real run are whether `list_windows` ids match `read_tree` ids on that app (the element-to-window rule depends on it) and how a title that changes while leased behaves (the lease is treated as gone).
- Not tested: writes through the daemon on a real app; a daemon crash leaving a stale socket on a real run (covered by a unit test only).

### M2c: AXObserver event stream on TextEdit (real app)
- Setup: TextEdit launched in the background on `w1.txt`; `deskhand watch TextEdit --for 12` running; frontmost app was Google Chrome before and after (unchanged).
- Actions, from separate `deskhand append` processes, then `open -g` of a second file. Events received, in order:
  - `value_changed [0.0.0] AXTextArea = "one"`
  - `value_changed [0.0.0] AXTextArea = "one two"`
  - `focus_changed [1.0.0] AXTextArea`, `value_changed AXStaticText = "w2.txt"`, `focus_changed [0] AXWindow "w2.txt"`, `focus_changed [0.0.0] AXTextArea`, `window_created [0] AXWindow "w2.txt"`
- Registering the six notifications on the application element was enough; no per-element registration was needed for value changes in TextEdit.
- Not observed: `title_changed` (nothing I did renamed a window or element), `element_destroyed` (nothing was closed). Untested on other apps (Electron/web views may behave differently).
- Observation: ids are positional. The new window's text area was `[1.0.0]` in one event and `[0.0.0]` once the new window became first. Consumers should treat ids as valid for the tree read that produced them, not as stable handles (self-heal, M6, is where stable references belong).

### M5: browser bridge in a real browser (Chrome for Testing, throwaway profile)
- Setup: Chrome for Testing from Playwright's cache, `--load-extension` of `extension/dist/chrome` with a temporary `--user-data-dir`; native-messaging manifest written to that profile's `NativeMessagingHosts` (never to your real Chrome's); daemon with `--browser-bridge`; fixture page served from `127.0.0.1`. Your own Chrome and Zen were not touched, and no `dev.deskhand.engine.json` was installed there.
- The extension loaded under its pinned id, the browser launched `deskhand-browser-host`, and the daemon reported `attached: Chrome` within 1 s.
- `deskhand tree Chrome` returned the page (headings, links, form controls with names from `label[for]`/`aria-label`/placeholder, select value, checkbox state, contenteditable); the password field was listed with no value.
- `append --role AXTextField "Ada Lovelace"` -> verified, then cumulative (`... the First`). The page's own `input` handlers recorded both (`name:Ada Lovelace`, `name:Ada Lovelace the First`), i.e. real input events, not just a changed value. `press` on "Create account" ran the page's click handler. A stale id gave `not_found`. Appending to the password field gave `unsupported` and the page's value stayed `hunter2-secret`.
- `deskhand watch Chrome` printed both value changes with absolute ids (`[1.1.0.1] AXTextField "Full name" = "Ada Lovelace"`).
- Site policy, daemon started with `--allow-sites 127.0.0.1`: the initial `file://` tab showed as `[blocked by site policy]`; appends on the allowed page worked; after navigating the same tab to `localhost` (not on the list) an action on the old ids returned `policy_blocked`, and a fresh read showed placeholders only.
- **Bug found by this run:** the first attempt never attached. The host binary lived under `~/Desktop`, and macOS blocks a process the browser launches from reading there; it sat in `open()` inside dyld for over 45 s waiting on a privacy prompt nobody could see (confirmed by `sample`). Your everyday Chrome would hit the same. Fix: `browser install` now copies the host to `~/Library/Application Support/deskhand/bin/` and points the manifest at the copy.
- `file://` pages cannot be scripted unless the extension is given "Allow access to file URLs"; the live run used HTTP.
- Not tested: Firefox/Zen, a signed-in everyday Chrome, multiple windows, tab switching, iframes, long-lived service-worker restarts, the Chrome Web Store/AMO paths.

### M5b: extension health check and reconnect (R6.6), Chrome for Testing, throwaway profile
- Setup as M5, scripted: `node extension/test/reconnect.mjs` (Chrome for Testing 160 from Playwright's cache, `--headless=new`, a temporary `--user-data-dir` with the host manifest in its own `NativeMessagingHosts`, a private daemon and bridge socket, a fixture page on `127.0.0.1`, the tools through `deskhand mcp`). No other browser or profile was touched and nothing came to the front.
- **Quiet link** (the native host Chrome started is suspended with SIGSTOP, so the port stays open and nothing gets through): `doctor` said `[FAIL] browser bridge: ... attached but not answering pings, last heard from 7.5 s ago: the extension is reconnecting` 7.3 to 7.4 s after the stop (6 s limit plus up to one 2 s ping interval). A `browser_tabs` call then failed in 7 to 9 ms with `unavailable` and the detail "has not answered for 7.5 s; it reconnects by itself". The extension's watchdog dropped the port and connected through a new host; the next call worked 20.2 to 20.4 s after the stop. Before this change each call waited the 10 s timeout and nothing reconnected.
- **Stopped worker** (`ServiceWorker.stopAllWorkers` over DevTools, as the browser does to an idle worker): the daemon saw the port close within 34 to 53 ms; `doctor` said `Chrome detached, last heard from 1.2 s ago`. The keepalive alarm started the worker again and it answered pings 5.9 to 6.0 s after the stop (the alarm's phase; at most 30 s); the next `browser_tabs`, `browser_open_tab` and `read_tree` worked (9 to 20 ms, 53 to 69 ms, 10 to 20 ms). Without the `alarms` permission (first attempt) it had not come back after 90 s.
- Found while building it: closing a tab wakes a stopped worker (`tabs.onRemoved`), so the first version of the check reconnected in 138 ms for that reason, not because of the alarm; the check now keeps tab events away while it waits. A 20 s busy loop run in the worker over `Runtime.evaluate`, and `Debugger.pause`, did not stop it answering pings, so the quiet link is made at the host instead.
- Not tested: Firefox or Zen (event pages, no `alarms` permission; the code checks for the API), a worker stopped by the browser's own idle timer rather than over DevTools, a signed-in everyday Chrome. *Later (R6.5, #174): the Firefox manifest now declares `alarms`, and an event page suspended by Firefox's own idle timer while the daemon is away is checked on CI in real Firefox (`extension/test/firefox.mjs`, section "Firefox and Zen (R6.5)" below).*
### R6.7: dropdowns a page builds (Chrome for Testing, headless, throwaway profile), 22 Dec 2026
- Command: `cargo build && node extension/test/dropdowns-live.mjs`. Chrome for Testing 160.0.8195.19 from Playwright's cache, `--headless=new`, a temporary `--user-data-dir` with the native-messaging manifest written into its own `NativeMessagingHosts` (`deskhand browser install --dir`), the host copied into the work directory, `extension/dist` built there, a private daemon (`--browser-bridge --allow Chrome --allow-sites 127.0.0.1`) and `deskhand mcp --socket`. The fixture `extension/test/dropdowns.html` was served on 127.0.0.1. No person's browser, profile or registration was touched, and nothing came to the front.
- Passed (12 of 12): one `browser_select_option` call chose in a `ul`/`li` list behind a button, a react-select-like combobox whose menu is a portal at the end of `<body>` (it opens on mousedown, so the call pressed it, typed the label, then pressed the option: three `act` lines in the audit log) and a typeahead; the page held each choice. An ambiguous label (two "Springfield") was refused with both, the page unchanged and the list closed; a disabled option and a missing label were refused, the latter listing the labels it saw; a button that would submit its form was not pressed; `browser_form_snapshot` listed the three as `custom select` with what they show; nothing was submitted.
- The same choices made the way an agent had to before (press, `read_tree`, press what the read names, `browser_form_snapshot`): 4, 7 and 6 tool calls, and none of them chose anything, because a plain `li` or a `role=option` has no id in the read (a press can take only the listbox around it). Now: 2 calls each (one `read_tree` for the id, then the choice).
- Not run: a real Greenhouse, BambooHR or Paylocity page (never a real site here), the debugger's real-click path, Firefox/Zen.
- Re-run after the review fixes (menus are never dropdowns, the option is checked again by its whole label right before the press and by the page agent as it is pressed, a secret by its words shows no value, labels matched whole): 12 of 12 again, same browser and setup. The new cases (action menus, a re-rendered or moved option, a disabled-in-between option, a long label ending in risky words, a combobox labelled "Security code") are in `node extension/test/dropdowns.mjs` (headless Chromium from Playwright's cache, page agent only).

### R6.8: real keys, real typing and date inputs (Chrome for Testing headless, throwaway profile)
- Setup as M5, headless (`--headless=new`), extension loaded from `extension/build.sh chrome`, native-messaging manifest only in the throwaway profile, daemon and bridge on private sockets, fixture `extension/test/masked.html` served from `127.0.0.1`. The debugger switch was set in the extension's own storage from its options page. Driven through `deskhand mcp --socket` (the native tools). No window was shown and nothing took the front.
- Before (the base commit, switch on): `type_text "01152024"` into the quiet mask said `typed 8 characters at the caret; verified` while the mask held nothing (the form sent `start=`); into the strict mask, `verify_failed`. `browser_fill` on date, time, datetime-local, month and week: `unsupported`. `End`, `shift+Left`, `Delete`, `Home` were synthetic and the field kept `hello`; `ArrowRight` was `invalid_input`.
- After, switch on: both masks `typed 8 characters as real keys (the field listens for keys itself); the page laid them out its own way; verified`, `after: "01/15/2024"`, the form sends `start=2024-01-15 end=2024-01-15` (63 to 81 ms a call). Each date input `set ... verified` (52 to 58 ms). `End` -> caret at 5, `shift+Left` twice -> selected 3 to 5, `Delete` -> `hel`, `Home` -> caret at 0, `ArrowRight` -> caret at 1 (55 to 65 ms each). The card expiry (`cc-exp`) and the PIN field were refused. 42 characters into a mask that stops at 8 digits: `verify_failed ... after: "12/31/2021"` in 129 ms. A plain field with no key listener still takes the synthetic insert.
- After, switch off: dates are set the same way; typing and keys behave as before (the quiet mask still looks filled: without the debugger a key-driven field cannot be told apart).
- Found by the run: the debugger lists only the listeners of the world an object belongs to, so a field read from the extension's own world showed none. The listeners are now read on the same element resolved in the page's world; `extension/test/run.mjs` now runs the page agent in an isolated world to keep that covered.
- Not run: headed Chrome on a Mac (where the editing commands matter), Windows, Linux, a real job site.
- Security review follow-up (covered by `extension/test/run.mjs` in a real headless Chromium page and `extension/test/background.mjs`; not re-run end to end through the daemon): card expiry fields in every form (text with MM/YY, a month box next to a card number, a month input next to one, `cc-exp`) are refused and never read; a date field the page turns into a password field while it is written answers `secret` with no value; reading a field's listeners gives up on a dialog (`conflict`) or after 2 s; real typing goes only into the element `type_probe` judged; arrows that change a control's value and any key but Tab and Escape inside a closed shadow root are refused; a key that arrives after focus moved is held back.
- Second security review follow-up (covered by `extension/test/run.mjs` in a real headless Chromium page, `extension/test/background.mjs` and the daemon's tests; not re-run end to end through the daemon): a page capture listener on `window` registered before the page agent that hides the keys from the guard now stops typing after that key (`unguarded`); a field the page turns into a password field from its own keydown handler does not get the key's character (held back, `refused`); real typing stops after about 5 s a call (`stopped: "slow"`, with how many characters went in), so a slow page no longer keeps typing after the daemon has answered; a real Up or Down is never sent to a one-line text box (it could highlight an autofill or password-manager suggestion: the daemon sends a synthetic one), nor Backspace or Delete to a date, time, month or week input; card expiry with no form around it (a Month, Year or month box near a card number within six elements), card numbers named only `cardnumber`, `ccnum`, `card-num` or `card_number`, and expiry words in a few other languages are refused. A refused or failed key stands the guard down at once.
- Third security review follow-up (covered by `extension/test/run.mjs` in a real headless Chromium page, `extension/test/background.mjs` and the daemon's tests; not re-run end to end through the daemon): a page that lets the key down through to the guard but hides the key press and the edit, and moves focus to a password field from its key down handler (and back), or turns the field into one, now stops typing after that key as `unguarded` (before, every key of the text went into the password field while each check said all was well); a guard that runs out of time with its key not seen says `unguarded` instead of nothing; the 5 s deadline covers the first piece's probe, every check and every key (no key is started after it; a key down is always let up), and what the page agent found about the last key (held back, unguarded) wins over `slow`; "a key was held back" is said only when one was, and a Backspace held back because its field became a secret says so; Up and Down on a date or a number input are refused rather than sent as synthetic keys; a guard is stood down on every way out of a key or of typing (by name, so a stand-down that waited behind a dialog cannot take down a newer one); the card fields near a field are found once per command (200 Month boxes on a 50,000-element page: about 60 ms for the form list, from about 500 ms), with no cap that could miss a card number after 200 other fields; `cardnumbers`, `ccnum1` and `mycardnumber` are card numbers, and the words for a card in other languages count only as whole words (not Landkarte, descartar or à la carte).
- **Residual risk (focus race).** A key sent through the debugger goes to whatever has focus when it arrives, and CDP has no "only if focus is still here". Deskhand checks focus and secretness right before every key and arms a guard in the page agent for that one key: a trusted key event, or a trusted text insertion, aimed at any other element, or at the field once it has become a secret, is cancelled in the capture phase on `window` and typing stops. The guard listens on `window` in the capture phase from the moment the page agent is injected, but that is after the page's own scripts. What it cannot do:
  - A page's own capture listener on `window` registered before the page agent can stop a key's events before the guard sees them (`stopImmediatePropagation`), all of them or only some: it can let the key down through and stop only the key press and the edit (`beforeinput`), while its key down handler moves focus to a password field (and back), or turns the field itself into one. Stopping an event's propagation does not cancel what the key does, so that key **is inserted** wherever focus is when its edit happens. The guard cannot prevent that, but it can tell: a key counts as seen only when the guard saw its edit (`beforeinput`) aimed at the judged field, or saw its key down and the page cancelled it there or at the key press (then nothing is typed anywhere, which is what an input mask that builds its value from key presses does). Anything else stops typing there as `unguarded` (for Backspace or Delete, the answer says where the key went cannot be told; a Backspace or Delete with nothing to delete makes no edit, and is seen by its key down while focus stays on the field). A page listener that stalls a key past the guard's two seconds makes the guard stand down without having seen it, and that is `unguarded` too. So at most one key of the agent's own text goes astray, never anything of the person's (no secret is read, and nothing typed by the person is sent anywhere). A page that blinds the guard this way on every key gets only the first key of each call. A key with nothing to edit is still seen (Chrome sends `beforeinput` for a key into a full `maxlength` field); a key a page legitimately stops at the edit without cancelling it is reported `unguarded` (fails safe).
  - A Backspace or Delete with nothing to delete in the judged field, whose key down handler moves focus to another field and back before the check and hides the edit, can delete a character there (no value is read or sent).
  - A page that cannot be typed into in time (`stopped: "slow"`): no new key is started after the 5 s, a key down is always followed by its key up, and at most the one key already on its way may still arrive after the answer.
  - The guard cannot see into frames (focus inside a frame refuses every key but Escape). A page that moves focus from inside its own handler for that same key, without hiding the key's events, has the key held back.
  - With Firefox (no debugger API) none of this applies, since nothing is sent as a real key there.
- Not distinguished: a passport's, visa's or driving licence's expiry date is refused like a card's whenever its words say expiry, because "Visa" names both a card and a travel document and no safe rule tells them apart. Such a date is filled by the person.

### M7: Linux AT-SPI (in CI, not on a person's desktop)
- Environment: GitHub `ubuntu-latest`, `at-spi2-core`, Xvfb, `dbus-run-session`, a Python GTK3 fixture (`ci/linux/fixture.py`: name field, password field, multi-line notes, a label, a Save button, an unshown button). Driven with the real `deskhand` CLI and daemon by `ci/linux-atspi-test.sh`.
- Passing: the app appears on the accessibility bus; the tree has the right roles; **verified** append into a `GtkEntry` and a `GtkTextView`; the daemon path with its audit log (text never recorded); pressing Save changes the label; the password is neither read nor writable; a never-shown widget is absent; an unknown app is `not_found`; policy blocks a denied app.
- Found by running it: GTK3 on current Ubuntu reports buttons with the role name `button`, not the `push button` I had assumed, so Save first showed up as a plain group. Fixed, and the CI job prints the toolkit's own role names so this stays checkable.
- Also found in CI: a Linux-only race ("text file busy") when a plugin binary is executed right after being written. The plugin host now retries briefly.
- Not tested: Qt, GTK4, Electron, Wayland sessions, a real GNOME/KDE desktop, large trees (the walk makes several D-Bus calls per element; speed is unmeasured), `doctor` against a real desktop.

### M8: Windows UI Automation (local WinForms, and the hosted `windows-latest` runner)
- Machine: Windows 11 Pro 10.0.26300, rustc 1.100.1. `cargo test --workspace` passed on that machine before the live run.
- `ci/windows-uia-test.ps1` compiled `ci/windows/fixture.cs` with the .NET Framework `csc` into `deskhand-fixture.exe` and drove `target\debug\deskhand.exe`. Result: **ALL WINDOWS CHECKS PASSED**.
- Tree roles matched the fixture: `AXTextField "Name"`, `AXTextField "Password"` with no value, `AXTextArea "Notes"`, `AXStaticText "idle"`, `AXButton "Save"`. The hidden Ghost button was absent. `hunter2` never appeared in our tree.
- `append --role AXTextField "Ada"` and `append --role AXTextArea "line one"` were both **verified**. The first append reported **FOCUS STOLEN**; `doctor` afterwards said the active window belonged to `deskhand-fixture` (it had been Cursor). Pressing Save was not read back and the label became `clicked`.
- Appending to the password field returned `unsupported`. `tree NoSuchApp` was `not_found`. `tree deskhand-fixture --deny deskhand-fixture` was `policy_blocked`.
- `watch --json` printed `value_changed` for id `0.0` (the Name field) with value `AdaZed`. The same event was printed twice. A `focus_changed` for that id arrived first as `AXGroup`, then as `AXTextField`.
- WinForms on .NET Framework does not raise UI Automation property-changed events (confirmed with the managed `UIAutomationClient` as well). The watch thread is an STA that pumps messages and also listens for WinEvents (`EVENT_OBJECT_VALUECHANGE` and the nearby object events). That is what produced the value event.
- Through the daemon: the notes append was verified, six extra watches left the daemon at 12 threads, and the audit log had `act.request` and not the typed text.
- The .NET UI Automation view of the same window called those controls `Pane` and exposed `hunter2` as a name. Our backend did not. Roles come from `IUIAutomationElement::CurrentControlType`, not from that managed view.
- Hosted runner: the `windows-uia` job passed, including active-window detection, events and the thread count. The first `windows-latest` test run failed on a case-sensitive environment-name assertion (test bug, fixed). The duplicate event and the `AXGroup` first-event role were reproduced there and fixed; after the fixes all CI jobs passed. Not tried: WPF, WinUI, Electron, a desktop where no window can take focus, or the browser native-messaging registry against a real Chrome/Firefox.

## Findings that feed the plan
- Wire format: the text form is ~24% smaller than JSON on the Finder tree (one sample). Plan: text is the model-facing default, JSON stays for SDKs. Re-check on a web view and a dense app before locking it in.

### M7b: Linux events and focus (in CI)
- Same environment plus `openbox` (started first; the fixture opens only once it is managing windows, otherwise the window is never focused). Checks, all in `ci/linux-atspi-test.sh`: `doctor` reports the fixture as the active window; `deskhand watch --json` prints a `value_changed` event with the Name field's tree id and new text while `append` edits it; six extra `watch` runs against a daemon leave its thread count unchanged.
- Found along the way: the focus check failed once when the window opened before the window manager was ready (test setup race, fixed). The leak check was proven to bite: with the wake-up on cancel removed, the daemon went from 6 to 18 threads and CI failed.
- Caveats: one Ubuntu image, one GTK3 app, X11 under Xvfb. Wayland compositors and other toolkits are untested. Whether an app emits events depends on it registering with AT-SPI.

### R5.2: the focus watch on Windows and Linux X11: NOT RUN ON A REAL DESKTOP YET, checklist for the person who runs it
What exists: unit tests with a fake desktop, the conformance scenario, the X11 calls run against a real X server, and a live test on two real windows in the `windows-uia` and `linux-atspi` CI jobs (hosted runners, no person at the keyboard). Nobody has run it on a person's own Windows or Linux desktop. On a safe app (Notepad or Calculator on Windows, `gedit` or `gnome-calculator` on X11, never a private app):
1. `deskhand doctor`: the `focus watch` line says what this session can do (Wayland says "not available, on purpose").
2. Put another app in front, then run a background action on the safe app (`deskhand daemon` with `--restore-focus`, an `append` or a `press` through `--socket`). Expect no steal for an app that stays in the background; `metrics` `focus_steals` 0.
3. Find an app that pulls itself forward (a link that opens a browser, an updater) and act on it while you are idle and hands off the keyboard: expect the next result to carry `[focus: ... came to the front ... ms after the previous action]`, `focus_steals` 1, `late_focus_steals` 1, and then either `the front was handed back to ...` (`focus_restored` 1) or `could not hand the front back` (`focus_restore_failures` 1). On Windows expect the second one often (foreground lock); say which you got and whether the old app's taskbar button flashed.
4. Repeat while typing in a third app during the 1.5 s window: expect no hand-back and no steal counted.
5. Record the one-read cost `doctor` prints on Windows, and on Linux the `active_window` microseconds the `x11_live` test prints (`DISPLAY` set, `cargo test -p deskhand-platform-linux --test x11_live -- --ignored --nocapture`).

### Compatibility mode for `deskhand-mcp` (`mcp --legacy-names`; history: removed in the one-list change)
- Real run on macOS (read-only): the built binary served `list_apps` (Claude, Discord, Finder, Mail, Messages, Notes, ... only foreground apps) and `get_app_state` for Finder (menu bar and sidebar outline; the cap said how many elements it cut). With `--allow Finder` the list was just `Finder`.
- Automated: 8 unit tests of the shim (advertised list, ids, click, type_text, stale ids refused, `return_state`, all refusals, policy, caps), 2 CLI end-to-end tests (stdio, and through the daemon with the audit log). Putting the stale-id check back to position-only makes the stale-id test fail.
- Not run: any actual `deskhand-mcp` client agent; Linux or Windows desktops (the `apps` listing is covered by in-memory tests only there).

### M9: Window management (R3.6, macOS): NOT RUN YET, checklist for the person who runs it
Written by the worker that built it, who was told not to touch any real window. Everything below is covered only by the fake backend and mock `WindowSystem` tests. Do it on a throwaway TextEdit (never an app you are using), with the user-stop key within reach.
- `deskhand mcp --allow TextEdit`, open two TextEdit windows ("Untitled", "Untitled 2"). `list_windows` shows both: ids, titles, positions in points (compare with `read_tree include_bounds` on the window), `main`/`focused` on the front one.
- `move` to (200, 150): verified; the window is where asked. `move` to (-30000, 0) and `resize` to 20x20 are refused as `invalid_input` before anything happens. `resize` to 100x100: TextEdit has a minimum width, so expect `verify_failed` with the real size in the detail (this is the clamp case).
- `move` to y=0: macOS keeps a window below the menu bar, expect `verify_failed` with the y it ended at. Check the 2-point tolerance is not too tight or too loose on a Retina display (positions and sizes are whole points).
- `minimize` then `restore`: verified each time (the animation takes about a second; the read-back polls up to 1.5 s). `restore` of a window that is not minimized says "not minimized". `move` of a minimized window is `conflict`.
- `fullscreen` then `exit_fullscreen`: verified (up to 2.5 s); `move` while in full screen is `conflict`. Try a window that cannot (a TextEdit "Open" panel): `unsupported`.
- `raise` the back window while another app is in front: the app must NOT come to the front (watch the menu bar). Check the result says verified or "not confirmed" honestly (is `AXMain` true after the raise?). This is the least certain operation.
- `close` an untouched "Untitled 2": verified (the other window's id changed; call `manage_window` on the old id of the surviving window and see it healed by title). Type text into "Untitled", then `close` it: TextEdit asks to save, the window stays, expect `verify_failed` "still open". Cancel the sheet by hand.
- With `--risky deny`: `close` on a window titled "Delete everything?" (rename a document that way) is `risky_blocked`; `move` of the same window works.
- While typing in another app: any operation waits and then says `user_active` if you keep typing (the 5 s limit), with nothing changed.
- Open a second Space, put a TextEdit window there: confirm it is not listed (a known limit). Hide the app (cmd+h): windows report `off-screen`; do operations still work?
- `run_steps` with a move, a resize and a minimize in one call; `dry_run` on each.

### M10: Text from pixels (R2.6, macOS, Vision): partly run, checklist for the rest
Run on 17 Dec 2026 on an Apple-silicon Mac (Screen Recording and Accessibility granted), by the worker that built it, with a throwaway TextEdit that it started and quit and nothing else touched (no pointer, the front never taken).
- **Ran:** Vision links and runs (`cargo test -p deskhand-platform-macos vision -- --ignored`: a drawn "HELLO WORLD" is read, placed in the picture's top left). `TextEdit` started with `launch_app`, a scratch document set to "OCR test alpha 12345" / "Second line beta 678", its window picture taken with the exact `screencapture -x -o -l <id>` call `screenshot` uses, and read by the same Vision code (`DESKHAND_OCR_PNG`, `DESKHAND_OCR_WIN`, `cargo test -p deskhand-platform-macos live -- --ignored --nocapture`). Numbers are in the pull request.
- **Could not run:** the window was on another Space (the front Space was not one a background app's window can open on), so accessibility listed no window, `element_at` and `set_value` had nothing to work on, and the engine's own capture (on-screen windows only) answered `not_found`. So the comparison with accessibility bounds, the fallback and the pointer path were NOT run against a real app. The text boxes were compared with the pixels' own ink instead (within a point).
- **To do, with a TextEdit window on the current Space** (`--allow TextEdit`, nothing else open): `set_value` "OCR test alpha 12345" on the text area; `ocr` lists it as `[oN] AXPixelText ... @x,y wxh` with a box that overlaps the text area's bounds from `read_tree include_bounds`; `element_at` at the box's centre names the text area; `click_at` with `id` `oN` while TextEdit is in front puts the caret at that text and says `[ocr oN -> (x, y)]`; with TextEdit in the background it says `foreground_required`; `press` on `oN` says `unsupported`. Then an app with an empty tree (a Metal or canvas app you own): `read_tree` shows an `AXPixelRegion` with the note, `click_at` on one of its texts works, and with `--risky deny` a text reading "Delete" is refused. Time `ocr` on a 600x500 window: expect 0.1 to 0.3 s after the first call (the very first call on a machine took about 27 s here: Vision loads its model).

### Zoom, quit_app and the richer list_apps (R2.5, R3.5, macOS): NOT RUN YET, checklist for the person who runs it
Written by the worker that built it, who was told not to touch any real app. Covered by the fake backend, the wire tests, and on the real machine only the pure parts: the `sips` crop on a synthetic picture, the parent-process walk, the `lsappinfo` parser on a fixture. Use a throwaway TextEdit and nothing you are using.
- **list_apps:** `list_apps` shows `Name  (com.apple.bundle, pid N, N windows)` for each app. Compare the pid with `ps`, the bundle id with `lsappinfo`, and the window count with what is on screen (minimized windows and other Spaces are not counted: check that). With no Screen Recording permission the window count must still appear (it needs none).
- **zoom:** open a TextEdit document with small text. `screenshot` it, note `pixels per point` and where some text sits; `zoom` that rectangle (window points from the top-left corner: pixel / scale). The picture must be that rectangle and nothing else, and sharper than the screenshot's. Check: the origin in the text is the rectangle's place on screen (compare with `read_tree include_bounds`); a rectangle past the right or bottom edge is `invalid_input`; negative `x`, `w` of 3 and `w` of 5000 are `invalid_input`; `max_side` 200 shrinks it with the proportions kept; the app behind another window still zooms correctly (only the window is in the picture); a window of the app on a retina and on a non-retina display, if you have both. `--deny TextEdit` refuses it and nothing is captured.
- **quit_app on a scratch TextEdit (nothing typed):** `quit_app` returns verified in well under a second and `list_apps` no longer shows it. `dry_run` first says it would ask and does not. With `--risky deny`, an ordinary name passes.
- **quit_app on a document with unsaved text:** TextEdit shows a save sheet and does not exit: expect `error: still_running` after 5 seconds, and the sheet must be answered by hand. Check whether TextEdit came to the front by itself (it usually does) and whether the focus note says so.
- **Never itself:** start `deskhand mcp` from a terminal and ask it to `quit_app` that terminal (Terminal, iTerm, Ghostty, VS Code's terminal): `policy_blocked` with "never quits itself", nothing closes. Do the same from an agent app (Claude Desktop, Claude Code in a terminal, Cursor): the app running the agent must be refused. Then run the daemon separately (`deskhand daemon`) and try again from an agent: the host is **not** protected in that mode (a documented limit), so try it on a scratch terminal, not the one you work in.
- **quit_app on the app in front while you type in it:** it waits and then says `user_active`; stop typing and it quits. A quit of the front app is not counted as a focus steal in `metrics`.
- **System components:** `quit_app` on `Finder`, `Dock`, `System Settings` is `policy_blocked` with `protected_app:`, whatever `--allow` says. **Host through a daemon:** from a client of a running daemon (not `deskhand mcp` alone), quit the terminal it runs in: refused by the peer pid, also with a client that sends a different `pid`; the `session.open` line in the audit log names `peer_pid`. **Zoom while resizing:** drag the window's corner during a `zoom`: `conflict`, never a picture with a wrong scale.
- **Refused kinds:** `quit_app` on `Dock` or a menu-bar agent is `unsupported`; on a name that is not running, `not_found`; on a name that starts with `-` or holds `/`, `invalid_input`. `run_steps` with a quit that fails stops the batch; one that ends in a quit with `return_state` says it has no state to return.
- **Audit:** the log has `act.request` then `act` for the quit, and `capability` with `zoom (x,y wxh)` for a zoom, with no picture and no text.

### list_apps: frontmost and several instances (R3.5, macOS): partly run, checklist for the rest
- **Run (read only, 23 Dec 2026):** the built binary served `list_apps` with `frontmost` on the app in front and on no other, and bundle id, pid and window count as before; `read_tree` of `Finder#1`, `Finder#<another app's pid>` and `Nope#<Finder's pid>` each came back `not_found` and read nothing. Resolving a name scans the whole process table: about 1.3 ms in a debug build with 861 processes. Nothing was activated, launched or typed.
- **Not run:** two real instances of one app (that needs a second copy started, which can take the front: start it yourself, for instance `open -n /System/Applications/TextEdit.app`). Check that `list_apps` shows two lines `TextEdit#<pid>` numbered `instance 1` and `instance 2` with `frontmost` on at most one; that `read_tree app=TextEdit` fails with `ambiguous_app` and both pids and reads nothing; that `read_tree app=TextEdit#<pid>` reads that one and no other; and that quitting one leaves the other listed with no `instance` number.
- **Not run on Windows or Linux:** the same, with two Notepads or two Gedits. The Windows process list and the Linux application list are tested against mocks only.

## Live pass of 18 Dec 2026 (scratch TextEdit documents, background, person's front app unchanged)
Verified: `list_windows`, `manage_window` move / resize / minimize / restore (followed the window by title after the order changed) / raise (did not activate the app), out-of-range refusal, dry-run close; `press_key` Return and Tab as events (the result reports the value change); `type_text` after them; `menu_action File > New` in the background (opened a window); `menu_list` (Edit items honestly disabled in an inactive app); `ocr` and `screenshot` of a real window (positions match `element_at`); `element_at`; pointer tools refuse with `foreground_required` when the app is behind; the taint guard (`--taint-guard enforce --taint-untrusted Finder`): after reading Finder, `set_value`, `type_text` and `launch_app` in TextEdit were refused as `tainted` while reads stayed allowed.
Found and fixed: `screenshot` and `ocr` picked the backmost of equal-sized windows; the first Vision call can take 26 s (now time-boxed at 10 s, the work carries on in the background).
Not yet run live: clicks, drags and scroll (need the app in front), `fullscreen`, `close` on a window with unsaved text, the Return-in-the-event-tier typing path (accessibility insert succeeds in TextEdit), `type_secret`, `--risky deny` against a real Send button.
Needs a regular (not full-screen) desktop: a full-screen front app puts background windows on another Space, where accessibility cannot see them.

### R6.9 batch fill (`browser_fill` with `entries`), headless Chrome for Testing, 22 Dec 2026
- Run with `cargo build && node extension/test/batch-fill.mjs`: Chrome for Testing 160.0.8195.19 from Playwright's cache, `--headless=new`, a throwaway `--user-data-dir` with the native-messaging manifest written into that profile only, the unpacked extension, a private daemon (`--allow Chrome --allow-sites 127.0.0.1`), the fixture `extension/test/batch-fill.html` served from `127.0.0.1`. The person's own Chrome and Zen were not touched; the front app (read with `lsappinfo front`) was the same before and after.
- Sixteen fields (text, email, tel, textarea, contenteditable, a select, a multiple select, two checkboxes, a radio chosen by its option label, and two the page's script resets). One `browser_fill` with 16 entries answered `14 of 16 committed` and exactly two lines, `Promo code` (wanted "SPRING", found "") and `Shipping` (wanted "Express", found "Standard"); the page itself (read over DevTools) held every other value, the two were reset, and the form was not submitted. The same form a field per call: the same two refused, the same page.
- Calls and bytes, snapshot included in both: batch 2 calls, 684 bytes sent, 1,165 answered (1,849 in all); a call per field 17 calls, 1,437 sent, 2,328 answered (3,765 in all). Wall time was the same (about 1.1 s) because nothing waits for a model here; in an agent each call is also a model turn.
- Three runs, the same result each time. It is opt-in (it starts a browser), not part of `cargo test`. Not run: Firefox or Zen, a signed-in everyday browser, a page that navigates or opens a dialog mid-batch (covered by the fake-backend tests only).
- The limit of "a batch is never half-run": it holds up to the dry run that judges every fill before the first is written (an `ask` rule on any fill refuses the whole batch with nothing changed). An approval needed only at write time (one that lapsed after the dry run, or a mid-run redirect to a site that asks) stops the run at that field; the fields before it are already written, and the answer lists them under `kept` and the rest under `not tried`. Covered by the fake-backend tests only.

### R5.5: reads without the hub lock (macOS, `deskhand daemon` on a private socket), 22 Dec 2026
- Real daemon (`deskhand daemon --socket <private dir>/s.sock`), two sessions over raw JSON-RPC, **Finder only, reads only**, nothing activated (`doctor` showed another app in front before and after; no app was launched). Accessibility granted to the terminal that ran it.
- Verified: `tree Finder` with `menus:false` answered (3.2 KB, 82 ms for the first read); a numbered read and a `since_latest` delta from the other session; two reads at the same moment on two connections both answered; `metrics` afterwards: `reads` 5 and `unlocked_reads` 6 (the sixth was the refused-by-the-OS `NoSuchApp123`, whose platform call was also made without the lock); `hung_app_refusals` 0. A `click` on a missing element id (`99.99`, nothing to change) went through the probe and came back `not_found` from the engine, as before.
- **Not run:** an app that really hangs (no safe way to make one here; the hang is simulated by a fake in `crates/rpc/tests/lock_split.rs`), the probe against a real hung app, the Escape-twice key itself while a read is parked, the event-id cache on macOS (needs an app that emits events; TextEdit was not running), and Windows and Linux (they return no `LiveSource` yet; their caches are covered by mock call-count tests in CI only).

### F5: an action's platform call without the hub lock (macOS, `deskhand daemon` on a private socket), 22 Dec 2026
- Real daemon (`deskhand daemon --socket <private dir>/s.sock --allow Finder,Notes`), two sessions over raw JSON-RPC from a script, **Finder and Notes only, nothing launched, nothing activated, nothing changed** (`lsappinfo front` was the same app before and after). Accessibility granted to the terminal that ran it.
- Verified: two sessions each acting on their own app at the same moment (a `click` on the element id `99.99`, which does not exist, in Finder and in Notes) both answered `not_found` (102 and 112 ms); a `tree Finder` (45 ms); `append_text` on a missing id answered `not_found`; an `undo` with nothing to undo answered `not_found` from the decision (no platform call); a click in Notes by the session that holds no lease on it answered `no_lease`. `metrics` afterwards: `actions` 3, `unlocked_actions` 3 (the three that reached the platform; the refused ones did not), `unlocked_reads` 1, `lane_waits` 0, `hung_app_refusals` 0, `focus_steals` 0. The audit log has an `act.request` (pending) and an `act` line for each, in order.
- **Not run:** an action that really writes to a real app (no safe throwaway app was running, and none was launched: TextEdit with an `append_text` and a read-back, and an `undo` of it, are for the person to run), an app that really hangs (the hang is a fake's, in `crates/rpc/tests/lock_split.rs`), two sessions queued on one real app, the Escape-twice key while an action is parked, the focus watch with two overlapping real actions (the per-action windows are unit-tested on the state machine only), a pointer action or a key through the unlocked path, and Windows and Linux (they give no `LiveSource`: their actions are still made under the lock, and only the shared decide / call / record code runs there, in CI).

## Window management on Windows and Linux X11 (R3.6): NOT RUN ON A REAL DESKTOP, checklist for the person who runs it
Written without a Windows or Linux desktop: the shared sequence is tested in the core, the two backends over mocks (the conformance suite, unit tests in `crates/platform-windows/src/window.rs` and `crates/platform-linux/src/window.rs`), and Linux X11 also against a real window under openbox by the `linux-atspi` CI job (`crates/platform-linux/tests/window_live.rs`; read its `RESULT:` lines in the job log for what openbox did with restore, full screen and raise). The Windows wire calls (`WindowPattern`, `TransformPattern`, `SetWindowPos`) have never run. Use scratch windows (Notepad, a text editor with nothing typed); do not close one with unsaved text.
- **Windows, `deskhand mcp --allow notepad`, two Notepad windows:** `list_windows` shows both, ids by position, titles, places (compare with `read_tree include_bounds`), `main` on the top one and `focused` on the one in front. `move` and `resize` read back within 2 points (a Windows 10 or 11 window has an invisible resize border: check what the numbers mean against the screen). `minimize` then `restore`: both verified; look at whether Windows gave the restored window the focus (it may; the result should then mention a focus steal). `close` an untouched Notepad: verified. `fullscreen` answers `unsupported` and changes nothing. A maximized window: `move` and `resize` answer `unsupported` (`CanMove` is false).
- **Windows `raise`:** with Notepad behind another app, `raise` answers `foreground_required` and nothing moves; `dry_run` says so. With `--foreground allow` it brings Notepad forward, raises, and hands the front back (Windows may refuse the hand-back: the result says so). With Notepad in front, `raise` of the back window puts it on top without taking the keyboard focus (type a letter and see where it lands).
- **Linux X11 (GNOME, KDE, XFCE or any EWMH manager), `deskhand mcp --allow gedit`:** the same list and operations; `list_windows` gives ids in the window manager's list for the app's process (not the `read_tree` ids). Check that `move` lands the window's content area where asked (a manager that puts decorations inside the frame may differ by the title bar: the read-back would then say `verify_failed` with what it read). `restore` of a minimized window, `fullscreen` and `raise`: note which the manager does. No operation may change which window has the keyboard focus (except a manager choosing to focus a restored window).
- **Wayland:** `list_windows` and `manage_window` answer `unsupported` and the detail names Wayland.
- **Not covered by this checklist:** apps whose windows belong to another process than their accessibility connection (Flatpak, Snap, some Electron apps) list no windows on X11; several monitors; windows on other desktops or workspaces.

## Foreground rule and pointer overlay (macOS): NOT RUN YET, checklist for the person who runs it
Written by the worker that built them, who was told never to take the front. Both are covered by the fake platform and the wire tests only; nothing below has been run against a real app. Use a throwaway TextEdit and a second app (Finder) in front, with the stop key within reach.
- **`--foreground block` (default):** with Finder in front, `click_at` on a TextEdit point answers `foreground_required`; nothing is activated.
- **`--foreground allow`:** the same call brings TextEdit forward, clicks, and hands the front back to Finder; the answer says it brought the app forward and handed it back; `metrics` counts one hand-back. Check that your real pointer did not move (the events go to the app's process) and that the front really is Finder afterwards. Repeat for `hover`, `drag`, point `scroll` and a `cmd+a` chord.
- **`--foreground ask`:** the first call answers `approval_required` naming the app, the action and the app now in front; after `deskhand approvals` approves it, the call runs once. With an `ask` rule on `activate_app` as well, one approval covers both.
- **Never overridden:** start typing during the call (`user_active`, nothing activated); press Escape twice (stopped); a `--risky deny` label under the point (refused); an app on `--deny` (refused before anything is activated); a window covering the point after activation (refused, front handed back).
- **`dry_run`** says "would bring X forward (--foreground allow)" and activates nothing.
- **Overlay:** on `click_at`, `hover`, `drag` and point `scroll` a small pointer glides to the target, rings on a click and fades about a second after the last event. Not drawn for `press` or `set_value`, nor for a call a gate refused. It must not take focus, steal a click, or count as a window covering the target (click through it); `--no-indicator` and `DESKHAND_NO_INDICATOR=1` turn it off.

### R6.10 element ids across page changes, headless Chrome for Testing, 22 Dec 2026
- Run with `cargo build && node extension/test/stable-ids.mjs`: Chrome for Testing 160.0.8195.19 from Playwright's cache, `--headless=new`, a throwaway `--user-data-dir` (the native-messaging manifest goes into that profile only), the unpacked extension, a private daemon and bridge socket, `deskhand mcp` over stdio, and a fixture served from 127.0.0.1 (`stable-ids.html`). Headless and in its own profile: nothing was brought to the front and the person's own browser was not touched.
- The fixture is a three-step application form in one document that re-renders itself on an upload, an added row and a step (every element replaced, the address unchanged), in a `role=region` with no label. The script reads step 1 once, fills Full name and Email, presses Attach résumé, then fills Phone and presses Next with the ids it held from before the upload; reads step 2 once; fills Employer, presses Add another employer, then fills Role and presses Next with ids held from before the new row; and never presses Submit application.
- Result: 14 of 14 checks. 2 reads of the page and 10 tool calls for 9 steps that name a control. The answer to Phone says `healed from`. An id from step 1 (Email), used on step 2 where the position it had now holds Role, is refused with `the id is stale ... read the page again` and Role stays empty.
- The same script against `origin/main` (8b28823, built in a scratch worktree): 6 of 14. The first id used after the upload (Phone) is `not_found` with no reason, and the checks after it fail because the form never advances (a cascade of that one refusal, not independent failures).
- Not run: Firefox or Zen, a signed-in everyday browser, a page that navigates (a new document) between the read and the action (a held id is then refused, as before, and that is the intended behaviour), a real file upload through `browser_upload_file` (the fixture's upload is a button), `--no-self-heal`.

### B1 bridge peer authentication, live, headless, 22 Dec 2026
- Run with `cargo build` and then `node extension/test/firefox.mjs /Applications/Zen.app/Contents/MacOS/zen` (headless Zen 1.27b, throwaway profile, `--no-remote`), `node extension/test/stable-ids.mjs`, `reconnect.mjs`, `batch-fill.mjs` and `dropdowns-live.mjs` (Chrome for Testing 160.0.8195.19, `--headless=new`, throwaway profile, manifest in that profile only). The daemon in each is started with `--bridge-host <the host copy>`, because `browser install --dir` writes a manifest no browser reads. The frontmost app was T3 Code before and after every run; nothing was activated.
- Result: Zen 12 of 12, `stable-ids` 14 of 14, `reconnect` 4 of 4 (the "quiet link" case reconnects through a **new** host process, which reads the current secret and attaches), `batch-fill` 14 of 14, `dropdowns-live` 12 of 12. Each run attaches only because the real host presented the session secret from a real browser launch, as the real user, running the copied host: the checks on the user, the program and the secret all ran for real.
- *Written 22 Dec 2026; since #174 `firefox.mjs` writes its manifest into a throwaway `HOME` by default and touches the real directory only with `--i-know-real-home`, see "Firefox and Zen (R6.5)" below.* `firefox.mjs` then wrote (and removed again) a `dev.deskhand.engine.json` in the person's own `~/Library/Application Support/Mozilla/NativeMessagingHosts`; if that file already exists it is used and left, and its host must be a current one (a copy from before B1 is refused: run `deskhand browser install --browser zen` first).
- Refusals, against the real daemon and the real host binary (`crates/cli/tests/browser_e2e.rs`): a process that read the secret file but is not the host is closed unanswered and logged `bridge.peer_refused ... not_the_host` with its pid and program; the real host with a different secret is logged `bad_secret` and never attaches; a host whose secret file is group-readable stops without connecting; `browser install` plus a daemon told about that copy (`--bridge-host`) attaches, and without it the same copy is refused.
- Not run: Linux (the Linux kernel calls compile and are covered by CI's test jobs only), Windows (compiled only), headed Chrome, a signed-in everyday browser, Firefox itself, and a second local user (the wrong-uid case is a unit test with the kernel's answer replaced, since a second uid needs root).

## Parser fuzzing and bridge limits (R4.7; audit B5, B9): manual checks
Automated coverage runs in `cargo test` (`tests/fuzz_props.rs` across `core`, `rpc`, `mcp`, `browser`, `recipes`) and in CI's non-blocking `fuzz` job (60 s per libFuzzer target). Items to run manually when you have time:
- **Longer libFuzzer campaign (nightly Rust + `cargo-fuzz`):**
  ```sh
  rustup toolchain install nightly --profile minimal && cargo install cargo-fuzz
  cd fuzz
  for t in rpc_line mcp_jsonrpc bridge_line native_host_frame policy_file recipe_toml audit_log; do
    cargo +nightly fuzz run "$t" "corpus/$t" -- -max_total_time=600
  done
  ```
  Promote any crash found into a minimised seed in `fuzz/corpus/<target>/` and a regression test (see `docs/fuzzing.md`).
- **Live browser bridge flood (no real desktop apps or user profiles):** start `deskhand daemon --browser-bridge --bridge <tmp>/bridge.sock --bridge-host <host>` and open 20 raw connections against `<tmp>/bridge.sock`; confirm connections past 16 close immediately without spawning extra threads and that once closed, a real native host attaches cleanly.
- **Audit B9 JS items (out of scope for Rust parsers):** `valueOf()`, `titleObserver`, `pageLinks` `href`, and `inPage` timeout in `extension/content.js` / `extension/background.js` were not modified in this PR; verify separately in headless Chrome for Testing against throwaway `127.0.0.1` fixtures.
- **CI `fuzz` job green-check:** inspect the `fuzz` job log and `fuzz-corpus-and-artifacts-<target>` uploads on GitHub Actions; once clean across several runs, remove `continue-on-error: true` from `.github/workflows/ci.yml`.

## Docs site (R8.5): NOT DEPLOYED, manual checks for the owner
Written when adding the offline mdBook build (`book.toml`, `docs/SUMMARY.md`, `ci/docs-site-exclude.json`, `scripts/check-docs-site.mjs`, `scripts/build-docs-site.mjs`, `docs/site.md`, the `docs-site` job in `.github/workflows/ci.yml`, and the manual-only `.github/workflows/docs-deploy.yml`).
- **Offline visual check (download from CI or build locally):** download the `docs-site` artifact from a green CI run (or build locally with `node scripts/build-docs-site.mjs --mdbook /path/to/mdbook` using pinned mdBook `v0.5.4`), open `dist/docs-site/index.html` with network disabled, and confirm:
  - Sidebar navigation renders every section and `docs/tools.md` (`tools.html`), light and dark themes switch cleanly, and bundled Open Sans / Source Code Pro fonts load from `fonts/` with zero failed network requests in DevTools.
  - Client-side search works offline (uses local `searchindex-*.js` and `elasticlunr-*.min.js`).
  - Diagrams in `trust.html` (`assets/gates.svg`) and `vs-munim.html` (`assets/compare.svg`) render properly.
  - Rewritten repo links (e.g. `bench/results.json` in `benchmark.html`, `recipes` in `recipes.html`, `NOTICE` in `vs-munim.html`) point to `https://github.com/all3n2601/deskhand-mcp/...` instead of escaping the site root.
- **GitHub Pages deploy (changed 26 December 2026):** `.github/workflows/docs-deploy.yml` now deploys on a push to `main` that touches the docs (and by hand), and Pages is set to Source = GitHub Actions. Not checked by a person: that the deployed site at <https://all3n2601.github.io/deskhand-mcp/> renders correctly (the build and its offline checks run in CI; the published pages have not been looked at).

## Window leases over MCP (R7.6, macOS, two TextEdit windows, two MCP sessions): NOT RUN YET, checklist for the person who runs it
Built and tested on the fake platform only (`crates/mcp/tests/window_leases.rs`, `crates/core/src/window_lease_tests.rs`, the conformance scenario `window_ids_match_the_tree`); nothing has run against a real app with two live agents. The worker that built it was told never to drive a real app.

**Set up (by hand, before anything runs):** open TextEdit yourself and make two new documents with nothing typed (`Untitled` and `Untitled 2`), side by side, then put another app in front. Then, in a terminal:
```sh
D=$(mktemp -d); S="$D/s.sock"
deskhand daemon --socket "$S" --audit "$D/audit.jsonl" --allow TextEdit &   # Accessibility must be granted to this terminal
mkfifo "$D/a.in" "$D/b.in"
deskhand mcp --socket "$S" < "$D/a.in" > "$D/a.out" &     # agent A
deskhand mcp --socket "$S" < "$D/b.in" > "$D/b.out" &     # agent B
exec 3>"$D/a.in" 4>"$D/b.in"
init='{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"manual","version":"0"}}}'
echo "$init" >&3; echo "$init" >&4
call() { echo "{\"jsonrpc\":\"2.0\",\"id\":$RANDOM,\"method\":\"tools/call\",\"params\":{\"name\":\"$2\",\"arguments\":$3}}" >&"$1"; sleep 1; tail -n 1 "$D/$( [ "$1" = 3 ] && echo a || echo b ).out"; }
```
**Checks** (`call 3 ...` is agent A, `call 4 ...` agent B; read each answer's `text`):
1. **Ids agree with the tree.** `call 3 list_windows '{"app":"TextEdit"}'` lists both documents; then `call 3 read_tree '{"app":"TextEdit","max_depth":1}'` and check each window's listed id (`[0]`, `[1]`) is the id the window with the same title has in the tree (the compact read may print short names `eN`: compare the titles at those ids with `find` if needed). This is what a window lease relies on; it is the open question R7.6 left.
2. **Each leases one window.** `call 3 manage_window '{"app":"TextEdit","id":"0","op":"lease"}'` and `call 4 manage_window '{"app":"TextEdit","id":"1","op":"lease"}'` (use the ids from step 1): both `leased window [...]`. `call 3 list_windows '{"app":"TextEdit"}'` shows `you, N s left` on A's and `session <id>` on B's.
3. **They act side by side.** Read each window's text area id with `read_tree`; A `append_text` into its window and B into the other, a few times each, quickly one after the other: every call succeeds and each document holds only its own agent's text. Nothing is activated (the app you put in front stays in front: check with `lsappinfo front` before and after).
4. **Isolation.** A `append_text` into B's text area: `error: no_lease` naming B's session; B's document unchanged. A `manage_window` `move` on B's window: `no_lease`. A `manage_window` `lease` on B's window: `error: locked`. B `undo`: `no_lease` (the app's action needs the app's lease).
5. **The person takes a window back.** In another terminal: `deskhand leases take-back TextEdit 0 --socket "$S"` (A's window). A's next `append_text` there: `error: no_lease: the person has taken this back ... Do not retry`; its `lease` of it: `error: locked: the person has taken this back`. B keeps working in its own window. `deskhand leases list --socket "$S"` shows the person's hold. `deskhand leases give-back TextEdit 0 --socket "$S"`: A leases it again and goes on.
5b. **Release twice.** `call 4 manage_window '{"app":"TextEdit","id":"1","op":"release"}'` answers `released`; the same again answers `nothing to release ... Nothing changed`; B's next `append_text` takes the app's lease as before (then `release` it with a fresh `lease` of its window, or let it lapse).
6. **Disconnect.** `exec 3>&-` (closes A's input: its bridge exits). Within a moment `call 4 manage_window '{"app":"TextEdit","id":"0","op":"lease"}'` succeeds.
7. **Lapse.** Leave B idle for more than 30 s: its next action in its window is `no_lease` (`lease` it again).
8. **Audit.** Start the daemon with `--audit "$D/audit.jsonl"` to keep the log in the scratch folder. The log has `lease.acquire` / `lease.release` with `window <id>` under each session, `lease.take_back` / `lease.give_back` under `person`, the refused `act` lines as `no_lease`, and no window titles. `deskhand audit --verify --audit "$D/audit.jsonl"` says the chain is intact.
Clean up: `exec 4>&-; kill %1`, close the two documents without saving.
- **Also worth a look:** a window whose title changes while leased (save `Untitled` as a file): the lease is dropped as `lease.window_gone` (known limit in `docs/leases-windows.md`). Two documents with the same title cannot be told apart, so a lease on either may be dropped as ambiguous.
- **Linux X11 (not run):** window ids are now matched to the app's top-level accessibles by title (one X window and one accessible per title), and a window that cannot be matched is listed as `xN`. The R3.6 checklist above says X11 ids are "not the read_tree ids": that was true before this change. Check with two gedit windows (`list_windows` ids against `read_tree` titles), and read the `RESULT: window id ...` line the `linux-atspi` CI job now prints from `window_live.rs`.
- **Windows (not run):** the window list and the tree's top level are one UI Automation list, so ids should agree; check with two Notepad windows as in step 1.

## OS notification approver, MCP elicitation, and audit export (R4.2, R4.6): NOT RUN LIVE, checklist for the person who runs it
Built and covered by unit tests, fake-notifier/scripted-client wire tests, and daemon e2e tests (`crates/cli/tests/approvals_e2e.rs`, `crates/cli/tests/audit_e2e.rs`, `crates/mcp/tests/elicitation.rs`). None of the real OS notification backends or a live MCP host's elicitation UI have been exercised yet.
- **macOS `--approver notify`:** start `deskhand daemon --fake --ask TextEdit --approver notify --socket /tmp/dh-n.sock --audit /tmp/dh-n.jsonl`, trigger an action (e.g. `deskhand append TextEdit 0.1 "hello" --socket /tmp/dh-n.sock`). Confirm Notification Center shows a single-line notification with title `deskhand: approval needed in TextEdit`, subtitle `ap-1-... (lapses in ... s)`, and body ending in `deskhand approvals approve ap-1-...`; the body reads `append 5 characters ("…") to ...` and never shows `hello`, an element title or a path. Confirm the notification cannot approve on its own, then run `deskhand approvals approve ap-1-... --socket /tmp/dh-n.sock` and repeat the action. Test with hostile app/element text containing `\n`, `\u{202e}`, quotes, backslashes, and leading `-`: confirm nothing breaks out of AppleScript or displays bidi reversal.
- **Linux `--approver notify`:** with `notify-send` installed and a notification daemon running (`dunst`/`mako`/GNOME/KDE), run the same steps and verify `<img src=x>` / `&` appear escaped as literal text (not rendered as markup) and a title starting with `-` is not parsed as a flag. Also test with `notify-send` absent: confirm three failed asks detach the notifier and subsequent asks return `approval_denied`.
- **Windows `--approver notify`:** run the same steps on Windows 10/11 and confirm a toast appears via PowerShell WinRT `ToastNotificationManager` (no BurntToast installed) with XML characters (`<`, `>`, `&`, `"`) displayed literally.
- **Live MCP elicitation (opt-in):** start `deskhand daemon --fake --ask TextEdit --socket /tmp/dh-e.sock --audit /tmp/dh-e.jsonl` and connect an MCP client that advertises `"elicitation": {"form": {}}` (protocol `2025-11-25`) or `"elicitation": {}` (`2025-06-18`) to `deskhand mcp --socket /tmp/dh-e.sock --elicit-approvals`. Call `append_text` in TextEdit and confirm the client shows a form with `decision` (`approve`/`deny`) and optional `reason`. Check: (1) approving with a reason runs the action once and records `client=mcp-elicitation ... reason="..."` in the audit log; (2) repeating elicits again; (3) declining/cancelling refuses with `approval_denied`; (4) dismissing the dialog without answering: after the approval's TTL (`--approval-ttl 15` on the daemon makes it short) the tool call answers `approval_expired` and the client's dialog is withdrawn (does the host close it on `notifications/cancelled`?); (5) pressing the host's stop button while the form is open: the call ends denied and the host shows no reply; (6) `deskhand audit --verify --audit /tmp/dh-e.jsonl` passes; (7) without `--elicit-approvals` the same client is never asked (`approval_required` with `deskhand approvals --watch --socket /tmp/dh-e.sock` running, else `approval_denied`); (8) against `deskhand daemon --fake --ask TextEdit --approver prompt`, elicitation does not fire and the on-screen prompt stays authoritative; (9) in-process: `deskhand mcp --fake --ask TextEdit --elicit-approvals` refuses to start without `--audit`, and with `--audit /tmp/dh-e.jsonl` while the daemon above runs it refuses (one writer). Which hosts actually render a form, and whether any of them can be told to auto-accept one, is the thing to find out: that decides whether this approver protects anything on a given setup.
- **`deskhand audit export`:** run `deskhand audit export --audit /tmp/dh-e.jsonl --format jsonl --from-seq 1 --to-seq 5 --out /tmp/slice.jsonl --proof /tmp/slice.proof.json --json` and `deskhand audit export --audit /tmp/dh-e.jsonl --format csv --since 2026-01-01T00:00:00Z --out /tmp/slice.csv`. Confirm `/tmp/slice.jsonl` and `/tmp/slice.proof.json` are mode `0600`, hashes verify from `first_prev_hash` to `last_hash`, and CSV opens cleanly in a spreadsheet with any formula-prefixed cell neutralized.

### R5.3 & R2.11 cached vs uncached tree reads and visible-rows folding (Linux, Windows): desktop checks NOT RUN YET
Written by the delegates that built the timing harness (`bench/cache_bench.py`), the `DESKHAND_NO_CACHE=1` switch, visible-rows + header folding on Linux and Windows, and the large-list `Metrics.platform_calls` guards. Automated runs: mocks (`cargo test -p deskhand-platform-linux -p deskhand-platform-windows -p deskhand-conformance`) and the CI-hosted runners (`linux-atspi-toolkits`, `windows-uia`; numbers in `docs/benchmark.md`). Nothing here has run on a real Linux or Windows desktop. Use only the throwaway fixtures below, never a private app; nothing is activated or typed into.
- **Linux desktop (X11 or Wayland), each of GTK3, GTK4, Qt 6, Electron:** `cargo build --release -p deskhand-cli`, then (Electron needs `npm install --prefix ci/linux/toolkits/electron --no-save electron@33` first and `--spawn 'ci/linux/toolkits/electron/node_modules/.bin/electron ci/linux/toolkits/electron' --app-regex '^electron$'`):
  ```sh
  DESKHAND_CACHE_TRACE=1 ./target/release/deskhand tree deskhand-fixture --metrics   # with one fixture already running: says whether Cache.GetItems answered
  python3 bench/cache_bench.py --label gtk3-desktop --dh ./target/release/deskhand \
    --app-regex '^deskhand-fixture$' --spawn 'python3 ci/linux/toolkits/gtk3.py' \
    --sizes 100,300,1000,5000 --passes 12 --table-rows 0 --wait-for-text 'Row 0' \
    --max-call-growth-ratio 0 --max-calls-per-row 2.1 --min-call-limit 250 \
    --out /tmp/cache-bench-gtk3.json --md /tmp/cache-bench-gtk3.md
  ```
  (`gtk4.py` with `--max-calls-per-row 1.1`, `qt.py`.) Expect: no guard failing, `Match` yes on every size, `(+N hidden)` and `only visible rows were read` present. On the CI image GTK3 and Electron have no `Cache.GetItems`, Qt 6 answers its legacy signature (refused) and GTK4 answers a partial cache, so cached and uncached cost the same and calls grow by about 2 per row (1 on GTK4). Note whether a desktop's at-spi2-core differs: a `cache-trace[linux]: ok raw=N` line with N close to the number of elements would be new.
- **Linux scrolled list:** start `LIST_ROWS=5000 TABLE_ROWS=0 python3 ci/linux/toolkits/gtk3.py`, scroll the list to its end with the fixture's own "Scroll to end" button pressed through deskhand (`deskhand tree deskhand-fixture` for its id, then `deskhand press deskhand-fixture <id>`; background input, nothing is activated), and run `./target/release/deskhand tree deskhand-fixture --metrics`: the last rows appear, `Row 0` does not, and the rows above are counted in `(+N hidden)`.
- **Windows desktop:** `cargo build --release -p deskhand-cli`, compile the fixture with `csc.exe /nologo /target:winexe /out:%TEMP%\deskhand-list-fixture.exe /r:System.Windows.Forms.dll /r:System.Drawing.dll ci\windows\list_fixture.cs`, and run:
  ```powershell
  python bench/cache_bench.py --label winforms-desktop --dh .\target\release\deskhand.exe `
    --app-regex "^deskhand-list-fixture$" --spawn "$env:TEMP\deskhand-list-fixture.exe --rows {rows}" `
    --sizes 100,300,1000,5000 --passes 12 --settle-s 1 `
    --max-call-growth-ratio 1.2 --max-calls-300 120 --max-calls-1000 120 --max-calls-5000 120 `
    --out "$env:TEMP\cache-bench-winforms.json" --md "$env:TEMP\cache-bench-winforms.md"
  ```
  Expect cached `platform_calls` the same at every size (one `FindAllBuildCache`, then one `BuildUpdatedCache` per on-screen element that can hold children: what is on screen, not the row count) and `Match` yes. Record the speedup column: CI-hosted numbers are in `docs/benchmark.md`, and a desktop with a faster CPU may differ.
- **Windows CacheRequest cost split:** with `%TEMP%\deskhand-list-fixture.exe --rows 1000` running, `$env:DESKHAND_TIMING_APP="deskhand-list-fixture"; cargo test -p deskhand-platform-windows --lib --release -- --ignored cache_request_variants --nocapture` prints what each cache-request variant costs against the per-node walk.
- **Windows scrolled list:** `%TEMP%\deskhand-list-fixture.exe --rows 5000 --scroll-end`, then `.\target\release\deskhand.exe tree deskhand-list-fixture --metrics`: `Row 4999` present, `Row 0` absent, `(+N hidden)` and `only visible rows were read` present, `platform_calls` about what the 300-row read gives.
- **WPF / WinUI (cache timing not covered in CI; `windows-uia-toolkits` checks their trees, not the cache speed):** on a throwaway WPF or WinUI app with a virtualized list of 1,000+ rows, compare `deskhand tree <app> --metrics` with `$env:DESKHAND_NO_CACHE="1"; deskhand tree <app> --metrics`: the trees should match; note whether `IsOffscreen` marks scrolled-out items, whether the header (`Header` / `HeaderItem`) stays, and the two read times.

## Dialog-first scoping on Linux and Windows (R2.2): NOT RUN ON A REAL WINDOWS DESKTOP, checklist for the person who runs it
Written without a Windows desktop. The core rule (`Node::dialog_scoped`), the Linux and Windows models over their mocks, the conformance scenario `dialog_scoping` on all four rigs and, on Linux, real GTK3 and GTK4 modal dialogs (CI jobs `linux-atspi` and `linux-atspi-toolkits`) are the automated part. The Windows UI Automation calls (`WindowPattern.IsModal`, cached and per element, in `crates/platform-windows/src/bus.rs`) compile for `x86_64-pc-windows-gnu` and have never run. Use scratch windows only; answer every dialog with Cancel.
- **Windows, `deskhand mcp --allow notepad`:** in Notepad type a letter, choose File, Open (a file dialog). `read_tree` (compact, the default) must list only the dialog and the path to it, with `(+N hidden)` on the window above it and a line ending `-- dialog open: only it is shown; the rest is hidden until it is dismissed. Pass include_menus=true to see everything.`; the text area and the menu bar of the main window must not be listed. `read_tree include_menus=true` must list everything, with no note. An id read from the compact view (the dialog's Cancel button) must be the same id in the full view. Press Cancel: the next compact read lists the window again with no note. `metrics` counts the scoped read under `dialog_scoped`.
- **Windows, a `MessageBox`:** Notepad with a changed document, File, Exit: the "Do you want to save" box. Same expectations. If the compact read does NOT narrow, read the full tree and look at the box: `WindowPattern.IsModal` is a property each app's UI Automation provider fills in, and some leave it false. Say which app and which kind of box in the issue; the answer may be a fallback rule (an owned `#32770` window), which was left out on purpose so that a non-modal owned window (a tool palette) is never mistaken for a dialog.
- **Windows, a window that is not modal:** Notepad, Edit, Find. The Find box is not modal, so the compact read must keep listing the main window (no note).
- **Linux desktop (GNOME with gedit, or any GTK or Qt app), `deskhand mcp --allow gedit`:** File, Open shows a `file chooser` dialog. The compact read lists only it. A non-modal dialog (gedit's Find bar is not a window) leaves the read alone. A GTK4 app (gnome-text-editor) shows its modal dialogs as plain windows with `MODAL`; they are scoped too (`doctor` does not list this; read the tree with `include_menus=true` and look for the window under the dialog).
- **Qt:** a Qt 6 `QDialog` opened with `open()` or `exec()` was reported with `MODAL` false in CI, so it is not scoped. If a real Qt app (Kate, KCalc) sets `MODAL` on its dialogs, the compact read will narrow; note which Qt version and call.
- **Windows, a web document (the #164 follow-up; expected to be a gap, say what you see):** in an Electron app (VS Code) or a WebView2 or Edge page that calls `dialog.showModal()` (for instance a local page with a button that does it), `read_tree` compact. Linux skips scoping for any app that shows a web document so the app's menus and windows stay listed; **Windows has no such guard**, so if `IsModal` is true for the page's dialog the compact read narrows to it and hides the app's menu bar and the page behind it. Record whether it narrows, which app, and whether `include_menus=true` shows everything. Then with a native modal dialog open (Notepad File > Open), check whether the same app's other top-level windows (a second Notepad window of the same process) vanish from the compact read: `IsModal` is per window and a dialog scopes the whole app, a known limit. Cancel every dialog.
- **Not covered:** a popover or menu that is open (the compact read closes menus, as before: they are not dialogs here), a dialog an app draws itself inside its main window with no window pattern or `MODAL` state (nothing marks it modal, so it is read as part of the window), two modal dialogs at once (the last one listed, the newest, is shown), any dialog of an app that shows a web document (Electron, WebKit or Gecko: not scoped on Linux, so that the app's menus and windows stay listed; Chromium's `<dialog>` cannot be told from a native one).

## R5.5, the rest of the hub-lock split (listings, watches, plans, pixel reads, the plugin host) and time under the lock: NOT RUN LIVE, checklist for the person who runs it
Built and tested against fakes only (`crates/rpc/tests/lock_split.rs`, the `rest_rig` tests; `crates/core/src/pixels.rs`; `crates/observability/src/top.rs`). Nothing here was run against a real app, and no real hung app was used. Use apps you can afford to have read (Finder, a scratch TextEdit document), keep the front where it is (no `--foreground allow`), and a private socket.
- **Start:** `deskhand daemon --socket "$TMPDIR/dh/s.sock" --allow Finder,TextEdit` and a second shell for the client calls (`deskhand` CLI or a small JSON-RPC script, as in the R5.5 and F5 passes above).
- **Time under the lock, healthy:** open a session, make a dozen calls (`tree Finder`, `apps`, `app_infos`, `plan` of a `click` on a missing id `99.99`, `capability {"type":"ocr","app":"TextEdit"}`, `subscribe Finder` then `unsubscribe`), then `metrics`. Expect `hub_lock` with paths such as `tree.decide`, `tree.record`, `apps.decide`, `apps.record`, `plan.queue`, `plan.decide`, `capability.decide`, `capability.record`, `subscribe.decide`, `subscribe.record`, `metrics`, `session`, `lease`, and **every `max_us` in the low milliseconds** (record what you see: the 150 ms bound in the test is a test bound, not a measurement). `deskhand top --once --socket ...` shows a `hub lock longest` row naming the path.
- **`ocr` while the recogniser is cold:** right after starting the daemon (Vision's first request can take 25 s), call `ocr` on TextEdit from one session and, at once, `tree Finder` and `apps` from another: the second session's calls answer in milliseconds while the first waits. Afterwards `hub_lock.capability.*` `max_us` stays small; `pixel_reads` is 1. Two `ocr` calls at the same moment: the second waits for the first and then answers (not an error).
- **Empty tree to pixels:** read an app whose tree is empty (a game or canvas app, if one is installed) from one session while another reads Finder: both answer; the empty one carries the pixel text.
- **`plan`:** `plan` of a `click` on a real Finder element id answers as before (same verdict and notes as `dry_run` on the same id); `metrics.unlocked_decide_reads` goes up by one per plan that read. With `deskhand resume` not yet run after pressing Escape twice, a plan answers `refused`/`stopped` and nothing is read (no `tree` line in the audit log for it).
- **`subscribe`:** `subscribe Finder`, open a Finder window, see an event; the audit log has one `subscribe` line. Not checkable safely here: a watch started on a really hung app (the macOS observer waits 5 s; the other session should be served meanwhile).
- **The way out:** restart with `DESKHAND_HUB_LOCK=whole` and repeat the healthy run: the paths are now `*.whole` (`tree.whole`, `apps.whole`, `plan.decide` with no `plan.queue` reads used, `capability.whole`, `subscribe.whole`).
- **Windows and Linux:** the listings and watches go through `UiaLive` and `AtspiLive` only where their transports say they are safe to call from several threads (`Uia::concurrent`, `A11y::concurrent`); never run on a real desktop. On a Linux desktop with an app that does not answer on the bus, `apps` from one session and `tree` of another app from a second session should both answer (the first after the 3 s AT-SPI timeouts).
- **Not covered:** a real hung app; the plugin host's `kernel.tree` and `kernel.subscribe` against a real plugin while an app hangs (only the shared entry points they call are tested).

## Windows toolkit fixtures (R2.10): run on CI-hosted runners only, checklist for the person who runs it by hand
The `windows-uia-toolkits` job (WinForms, WPF, WinUI 3) ran green on a hosted runner. Nothing has been read on a person's own Windows desktop. The fixtures are throwaway windows; none of this touches a real app, and no step needs the foreground.
- **Build and read one fixture on a Windows machine:** from a checkout, `cargo build -p deskhand-cli`, then `powershell -NoProfile -ExecutionPolicy Bypass -File ci/windows-uia-toolkits.ps1 wpf` (also `winforms`, `winui`; WinUI needs the .NET SDK and downloads the Windows App SDK package, no installed runtime). The script builds, starts the fixture, runs `ci/linux/toolkit_check.py` and prints `ALL [<toolkit>] CHECKS PASSED`. The dumps land in `toolkit-dumps/<toolkit>/`.
- **By hand, with the fixture running:** `deskhand tree deskhand-fixture` shows about 9 rows of the 300-row list with `(+291 hidden)` on the list (WinForms), `deskhand tree deskhand-fixture --full` shows the rows that are on screen (the full view drops what the toolkit marks off screen, and it carries no `(+N hidden)` count), and the password field has no value in both. Scroll the list with the mouse yourself and read again: the rows follow the scroll position.
- **Not covered:** a real application's layout (one fixture per toolkit), high-DPI or several monitors, a non-English UI language, dialog scoping while a modal is open (not asserted), Windows 10, and WinUI 3 apps that are packaged.

## Policy v2 capabilities and hot reload (R4.1): NOT RUN LIVE, checklist for the person who runs it
Built and tested on the fake platform only (unit tests in `crates/core/src/caps.rs`, `policy.rs`, `policy_reload.rs`, `capability_tests.rs`; the real binary with `--fake` in `crates/cli/tests/policy_reload_e2e.rs`). Nothing below has been run against a real app. Use a scratch TextEdit document, background only; keep `--foreground block` (the default) except where a step says otherwise, and do not run that step unless you mean to give up the front.
- **Explain, offline (safe anywhere):** write `p.json` = `{"version":2,"deny":["Terminal"],"capabilities":{"screenshot":"ask","clipboard":"deny","apps":{"TextEdit":{"input":"deny"}}}}`. `deskhand policy check --policy-file p.json` prints `ok:` and `screenshot=ask clipboard=deny; TextEdit: input=deny`. `deskhand policy explain TextEdit all --policy-file p.json` prints seven blocks: `input: deny` naming `capabilities.apps[TextEdit].input`, `screenshot: ask` naming `capabilities.screenshot`, `clipboard: deny` (and `--clipboard off`), the rest `allow`. `deskhand policy explain Terminal all --policy-file p.json`: all seven `deny`, step 1 naming the deny entry. Remove `"version":2` and `policy check` refuses it (exit 2, the error names `version`).
- **Daemon, live, background:** `deskhand daemon --policy-file p.json` with `p.json` = `{"deny":[]}`; attach `deskhand mcp --daemon` from a client. `read_tree TextEdit` works. Save `{"version":2,"capabilities":{"apps":{"TextEdit":{"read":"deny"}}}}` over it: within a second `read_tree TextEdit` answers `policy_blocked` naming the read capability; the daemon's stderr says `policy: reloaded ...`; `deskhand audit` shows a `policy.reload` line with `old=sha256:...` and `new=sha256:...`; `doctor` shows a passing `policy` check with the new hash.
- **Invalid edit blocks everything:** save `{"deny":[` (cut off). `read_tree` of TextEdit and of any other app answers `policy_blocked`; `doctor`'s `policy` check fails and says the file is not valid; the audit line has result `policy_blocked`. Save `{}`: reads work again within a second. Delete the file: everything blocked (`new=missing`), then restore it.
- **Capabilities in a real app:** with `{"version":2,"capabilities":{"input":"deny"}}`, `type_text` into the scratch document answers `policy_blocked` and nothing is typed, while `set_value` on the text area (an `act`) still works. With `"screenshot":"deny"`, `screenshot TextEdit` is refused and `read_tree` still works. With `"clipboard":"allow"` and no `--clipboard`, `clipboard_read` is still refused (allow never turns it on).
- **Ask and reload together:** start the daemon with `{"version":2,"capabilities":{"input":"ask"}}` and run `deskhand approvals --watch --daemon`. `type_text` into the scratch document answers `approval_required`. Before deciding, save `{"version":2,"capabilities":{"input":"deny"}}`: the watcher shows the request gone; `deskhand approvals list --all --daemon` shows it `denied` by `policy reload: ...`; the audit log has `approval.withdrawn`. Nothing was typed.
- **Foreground (only if you accept giving up the front for one action):** with `--foreground allow` and `{"version":2,"capabilities":{"apps":{"TextEdit":{"foreground":"deny"}}}}`, `click_at` in TextEdit while another app is in front answers `foreground_required` and TextEdit is NOT brought forward; `activate_app TextEdit` answers `policy_blocked`. (Skip this step under the owner's "never take the front" rule: the deny case brings nothing forward, but a mistyped file could.)
- **In-process mcp:** `deskhand mcp --policy-file p.json`: the same edits take effect on the next tool call, and stderr (not stdout) carries the `policy: reloaded` / `error: policy:` lines.
- Not covered: Windows and Linux file systems with coarse modification times (the change is found by content hash, so it should not matter), a policy file on a network share, an editor that writes in place mid-poll (expected: one `invalid` line, then `applied`).

## Firefox and Zen (R6.5): real Firefox on CI; running it against Zen safely
**Ran on CI (no person's browser involved):** `node extension/test/firefox.mjs` in the `firefox-extension` job: Mozilla's Firefox (setup-firefox, pinned by commit; legs `latest` and `latest-esr`), headless, a throwaway profile, the extension installed as a temporary add-on over WebDriver BiDi, the real daemon, native host and `deskhand mcp`, fixtures on 127.0.0.1, and `HOME` pointed at a throwaway directory (the script writes the native-messaging manifest there, never into the runner's home). On Firefox 162.0.2 and Firefox 153.9.0esr: 29 of 29 checks each (4 of them are Chrome-only refusals: they pass because Firefox says `unsupported`, not because the feature works) (run 51417049523, head 6f64546 before the rebase), after two fixes the run exposed (Firefox now asks for `alarms`; `page_state` answers `unsupported` on Firefox). Before the `alarms` fix the "daemon away longer than the idle timeout" check failed: the suspended event page never reconnected within 100 s. The job's step summary has the table of checks for each leg.

**Not run by the worker that built this:** Zen (the rule was never to start the person's installed browsers), Firefox on macOS, a signed-in everyday profile, a permanent signed install from AMO.

### Manual checks for the owner (Zen or Firefox on macOS)
The script starts the one browser you name (a path argument, `FIREFOX_BIN` or `DESKHAND_FIREFOX`): Zen, Firefox or Firefox ESR, whichever binary that is; it is not Zen-only. On macOS, with none of the three, it skips (exit 77) instead of starting an installed browser. The steps below use Zen's path; for Firefox use `/Applications/Firefox.app/Contents/MacOS/firefox`.
1. Build: `cargo build -p deskhand-cli`.
2. Default, safe mode first: `node extension/test/firefox.mjs /Applications/Zen.app/Contents/MacOS/zen`. The manifest goes into a throwaway `HOME` under `$TMPDIR` (or `/tmp`), with `HOME`, the XDG directories and `CFFIXED_USER_HOME` all pointing there; the script writes nothing in `~/Library/Application Support/Mozilla/NativeMessagingHosts` (that is a claim about the script only: a macOS browser may still put its own cache or crash-report data under your real home). The test refuses to start if its work directory resolves inside your home or inside your `$HOME` (symlinks, dangling ones too, `..` and letter case included). The browser is never chosen for you on macOS: without a path or `FIREFOX_BIN` the test skips. Zen itself may still look in that real directory if it ignores `HOME`: the check "the browser started this test's own native host" fails in that case, even if an older manifest of yours there would have let it connect.
   - If every check passes: Zen honoured the throwaway home. Write down the Zen version and the "N/N passed" line.
   - If it stops with "the extension never connected ... may read host manifests from the real ~/Library/...": Zen on macOS ignores `HOME` for the manifest directory (expected, because Cocoa takes the home from the user database). Nothing was written; go to step 3.
3. Real-home mode, on purpose: `node extension/test/firefox.mjs /Applications/Zen.app/Contents/MacOS/zen --i-know-real-home`. This is the old behaviour: if `~/Library/Application Support/Mozilla/NativeMessagingHosts/dev.deskhand.engine.json` is missing it is installed for the run and removed at the end (also on Ctrl-C); if it is there it is used and left (then its host must be current: `deskhand browser install --browser zen` first). Your own Zen profile is not touched (its own `--profile`, `--no-remote`, headless).
4. Expect 29 of 29, as on CI (4 of them are Chrome-only refusals). The four marked `[Chrome-only on Firefox: ...]` pass when the tool says `unsupported` (upload, dialogs, page errors) or the key stays synthetic: Zen has no `chrome.debugger`.
5. A short run while you look into one area: `--only 'shadow|frames'` (a regex on the check names).
6. After the run: `ls ~/Library/Application\ Support/Mozilla/NativeMessagingHosts/` shows what was there before; `ls /tmp/dhff-* $TMPDIR/dhff-* 2>/dev/null` shows nothing (the work directory is removed on every exit).
7. Optional, a person's real Firefox: install the permanent build from `extension/build.sh firefox` (about:debugging > Load Temporary Add-on uses the same zip), run `deskhand browser install --browser firefox`, start `deskhand daemon --browser-bridge --allow Firefox --allow-sites <a test site>`, leave the browser idle for over a minute with the daemon stopped, start the daemon again, and check `deskhand doctor` says the browser is attached again within about a minute without touching the browser (the `alarms` keepalive).

## Browser end to end through the real chain (R6.2, R6.3, R6.7 to R6.12), headless Chrome for Testing, 23 Dec 2026

Run with `cargo build -p deskhand-cli && node extension/test/e2e/run.mjs` (CI job `browser-e2e`, Linux and macOS, runs the same command). Every earlier browser check in this file was a one-off script run by hand for one feature (`*-live.mjs`, `stable-ids.mjs`, `batch-fill.mjs`, `reconnect.mjs`); the page-side tests (`extension/test/*.mjs`) never involved the daemon, and the Rust tests (`crates/mcp/tests`) use a fake backend. This one starts everything the person's setup has and nothing more, then drives the MCP tools over stdio:

- **What it starts:** Chrome for Testing (Playwright's pinned build in CI, the Playwright cache or `DESKHAND_CHROME` locally), `--headless=new`, a throwaway `--user-data-dir`, only this extension (`--load-extension`, `--disable-extensions-except`); the native-messaging manifest written by `deskhand browser install --dir <profile>/NativeMessagingHosts --host-dir <work>/host` (the browser itself starts the copied `deskhand-browser-host`, so the host's peer and secret checks run for real); a private daemon (`--browser-bridge --allow Chrome --allow-sites 127.0.0.1,localhost --allow-private-network --upload-dirs <dir>`); and `deskhand mcp --socket` as the stdio client. Every process gets a throwaway `HOME` and XDG directories, and `DESKHAND_NO_INDICATOR=1` (no on-screen pill on a Mac). The upload folder is in the work directory, and the output folder is a marked one the run owns (`deskhand-e2e-out`): see `cleanup-check.mjs`, which proves that a start that fails half way leaves no process or work directory behind and that a folder without the marker is never touched. The browser is told to resolve nothing but `localhost` and `127.0.0.1` (`--host-resolver-rules`), so a fixture that names a third-party script or frame cannot reach it. The debugger switch is turned on and off in the extension's options page, the way a person does, not by a daemon flag (there is none).
- **Pages:** the existing fixtures (`page`, `dropdowns`, `masked`, `batch-fill`, `batch-fill-extra`, `stable-ids`, `shadow`, the CAPTCHA pages, the cross-origin frame pages) and four written for this run (`extension/test/e2e/fixtures`: late-appearing elements, a multi-step form with a real file input, dialogs and page errors).
- **Ten scenarios, 99 checks**, each asserting what the tool said and what the real page holds (read over DevTools, never by the tool under test): `read-search` (R6.3, R6.12: `browser_read` with and without `query`, `find` with a near miss, `read_tree query`, navigation, the site policy refusing a forbidden address), `fill-batch` (R6.3, R6.9: fills read back, a field the page resets, a password refused, the 16-entry batch answering `14 of 16 committed` with only the two failures, a secret set aside and never echoed), `dropdowns` (R6.7: `ul/li`, a react-select-like portal combobox, a typeahead, an ambiguous and a disabled option, a submit button never pressed), `captcha` (R6.11: ten widget and wall fixtures, three prose pages that must report none, nothing clicked), `wait-shadow` (R6.2, R6.3: `wait_for_selector` on `browser_navigate`, `read_tree`, `press`, `browser_form_snapshot`, `browser_fill` and `run_steps`, a timeout as a report, an open shadow root that fills late, secrets inside shadow roots, a closed root named and refused), `frames` (R6.2: a frame of another origin read and filled, marked third-party, never clicked; a closed root found through the browser's own `chrome.dom`), `keys` (R6.8: masks typed with real, trusted keys, five date types, caret keys, card expiry and PIN refused, the switch off and on again), `stable-ids-upload` (R6.10: ids held across a real `browser_upload_file`, an added row and a step, a stale id refused), `dialogs-errors` (R6.3: alert, confirm, prompt, a risky confirm refused, page errors without query strings), `reconnect` (R6.6: the daemon killed with SIGKILL and started again on the same sockets, a quiet link, a stopped service worker).
- **Result:** on macOS (Chrome for Testing 160.0.8195.19, from Playwright's cache), 99 of 99, about 90 s, on the final code (earlier runs of this branch passed 96 of 96 twice and 97 of 97 three times, before the checks added in review). CI: see the `browser-e2e` job of the pull request that added it (Linux with Chrome for Testing 161.0.8219.4 from `npx playwright install chromium`, and macOS). The run is headless and in its own profile: nothing took the front (`lsappinfo front` was the same before and after) and the person's own browsers were not touched.
- **Found by it, fixed in the same change:** (1) a button whose handler calls `alert()` answered `press` with `conflict` and a text about "a disabled menu item", although the click had happened, and every call after it (`read_tree` and the rest) said the same; nothing said a dialog held the page. `press` now says the page opened a dialog and where to look (`browser_dialog`, then `browser_handle_dialog`); the same goes for a key, typed text, a filled value and an append whose handler opens a dialog (a dialog opened while the input was being sent, most likely its own handler's, so the answer is `ok`, not a refusal, and it says nothing was read back and that it is not known whether it took effect; a dialog already due from the page looks the same, and proving delivery would need the page agent to signal before it dispatches, which this does not do); and the generic `conflict` text names the dialog only for a browser tab (Chrome, Chromium, Firefox), never for a native app, and no longer claims nothing was changed (regression tests in `crates/browser/src/platform.rs`, `crates/browser/tests/tabs.rs`, `crates/mcp/tests/browser_tools.rs` and `extension/test/background.mjs`, each mutation-checked, and the real chain in scenario `dialogs-errors`). A browser `hover`, `focus` or scroll whose handler opens a dialog still answers `conflict`. (2) A harness fault, not a product one, which the Linux leg showed first: the options page's text says "off" until it has read the extension's storage, so a toggle judged from the text was never pressed; the run now waits for the page's own state.
- **Not run, and not covered by this run:** Firefox and Zen on a person's own machine (`extension/test/firefox.mjs` starts whichever installed Firefox or Zen you name, by argument, `FIREFOX_BIN` or `DESKHAND_FIREFOX`; on macOS it never picks one itself and skips without one; CI runs it against Firefox only, so a Zen run stays by hand), a signed-in everyday browser, headed Chrome on a Mac (where the editing commands matter) or a non-US layout, Windows, a real job site, a real third-party CAPTCHA widget (the fixtures' CSP and the host rules keep every widget script from loading, so only the detector's reading of the markup is tested), `browser_screenshot`, the credentials prompt window, `type_secret`. CI gets its Chrome for Testing from `npx playwright@1.66.1 install chromium`: the build is pinned by that version only and its download is not checked against a hash here. `type_text` into a native date input is refused with the generic `unsupported: this element does not support that action`, which does not say to use `browser_fill` with an ISO value (the run checks the refusal, not the wording).

### Manual checks for the owner (what only a person can prove)

1. Run it locally once on your own machine, headless, after `cargo build -p deskhand-cli`: `node extension/test/e2e/run.mjs` (about 90 s; `--list` names the scenarios, `--only dropdowns,keys` runs some). Expect `99 of 99 checks passed`. It never opens a window; confirm the frontmost app (`lsappinfo front` on a Mac) is the same before and after.
2. Open `extension/test/e2e/out/deskhand-e2e-out/mcp-transcript.jsonl` and `audit.jsonl` from that run (or the CI artifact `browser-e2e-ubuntu-latest` / `browser-e2e-macos-latest`): every tool call with its answer, and the audit chain (`deskhand audit --audit extension/test/e2e/out/deskhand-e2e-out/audit.jsonl --verify`).
3. Headed, real keys on a Mac (not covered): in a Chrome for Testing window of your own (never your everyday profile), load `extension/dist/chrome`, switch the debugger on in its options, serve `extension/test/masked.html` with `python3 -m http.server --bind 127.0.0.1` and run `deskhand mcp` against a daemon started as in the list above; type into the two masks and use `End`, `shift+Left`, `Delete`, `Home` and compare with the headless result.
4. A real application site (a Greenhouse, BambooHR or Paylocity form): not run anywhere. Use a throwaway account, never submit, and compare `browser_form_snapshot`, `browser_fill` with `entries`, `browser_select_option` on its dropdowns and the CAPTCHA line with what the page shows.

## Live check kit (`deskhand selftest`): NOT RUN ON A DESKTOP YET, run it in one sitting
Built by a worker that was told never to take the front or drive real apps: the harness (registry, result schema, skip rule,
refusals, cleanup, resume, the front-app watch) is unit-tested on fakes, and some checks (undo, rollback, the secret check's
redaction, the pointer check's refusal path, the focus count) run against the fake platform or scripted daemons. Only the
browser side ran for real: `node extension/test/gates-live.mjs` (new; R4.4 and the page side of R4.5) passed in headless
Chrome for Testing 160.0.8195.19 with a throwaway profile (11/11 first; 14/14 after the review made each refusal name its code
and each focus press prove itself), failed 2/11 with `--risky deny` taken out, and failed one check each with a bound name in the
"unbound" case and with the focus press aimed at the wrong field (mutation checks); `deskhand selftest --no-desktop --only
R4.4,R6.11` ran it and `captcha.mjs` through the kit (2 pass). Nothing native has run, and nothing of the kit's Ctrl-C/SIGTERM
handling or its terminal prompt (flush, poll) has run against a real terminal: those are unit-tested only where pure (`is_yes`).
- If your own daemon is running: the Escape check stops it too (the kit warns and prints `deskhand resume --daemon` at the end);
  stop it first or `--skip R4.3` if you prefer.
- Quit TextEdit, bring your terminal forward, then: `scripts/live-check.sh` (asks before every foreground step), or
  `scripts/live-check.sh --no-foreground` first and `scripts/live-check.sh --only R1.3` after.
- Paste back `deskhand-selftest-results/summary.md`; keep the directory (evidence JSON per check, daemon logs) for questions.
- Expected: every row in `docs/live-checks.md` PASS; `s6-focus-steals` 0 on the private daemon; the front app unchanged at the end;
  the cleanup lines all `done`, the scratch directory gone, TextEdit quit.
- Watch for, by hand: the pointer overlay on the foreground steps, the real pointer not moving, nothing else coming forward
  during the background checks (the kit compares the front app, but not the window order), and that TextEdit's scratch windows
  are the only ones it touched.
- Things the kit cannot judge alone and records as evidence only: whether the `osascript` secure field accepts input while it is
  not the active app (`r4.5-type-secret` fails with the answer if not), and whether TextEdit shows its Open panel from a
  background menu choice (`r3.10-file-picker` is skipped, with the answer, if it needs the front).

### R3.10 and R7.7: file-picker, Finder, Calculator, System Settings, Calendar and Mail recipes (macOS): NOT RUN LIVE, checklist for the owner
Written without launching, activating or typing into any real app. What ran: `cargo test` on the fake platform (every built-in plans, runs to the end on a scripted tree per recipe, and passes `deskhand recipe validate`; the risky marker, `--allow-risky`, Move to Trash, Rename, Calendar's `confirm`, Mail's missing Send and the Finder selected-row check each have tests; each such rule was also broken by hand once, on a throwaway edit, to see its test fail (no script repeats that)). Everything below is for the owner, against a scratch folder, with the stop key (Escape twice) ready. Each recipe launches its app without activating it; a `cmd` chord (the pickers' `cmd+shift+G`) needs the app in front.

Setup (a scratch folder, nothing of yours):
```sh
S=/tmp/deskhand-scratch; rm -rf "$S"; mkdir -p "$S"; printf 'scratch\n' > "$S/scratch.txt"; printf 'notes\n' > "$S/notes.txt"
for f in recipes/*.toml; do deskhand recipe validate "$f"; done      # 15 lines, each `ok: ...`
deskhand recipe list | grep -c built-in                              # 15
```

1. **Pickers (R3.10).** Bring TextEdit to the front yourself first (the in-process `recipe run` has no `--foreground`; without it the chord is `foreground_required`). Alternative: `deskhand daemon --allow TextEdit --foreground allow` in another terminal and add `--daemon` (drop `--allow`) to each run.
   ```sh
   deskhand recipe run open-file-in-app --allow TextEdit --param path=$S/scratch.txt --dry-run
   deskhand recipe run open-file-in-app --allow TextEdit --param path=$S/scratch.txt          # scratch.txt opens; 6 steps, last check passes
   deskhand recipe run textedit-new-document --allow TextEdit --param text="save test"
   deskhand recipe run save-file-as --allow TextEdit --param folder=$S --param filename=saved.txt --dry-run
   deskhand recipe run save-file-as --allow TextEdit --param folder=$S --param filename=saved.txt
   ls -l $S/saved.txt                                                                          # exists
   deskhand recipe run textedit-new-document --allow TextEdit --param text="again"
   deskhand recipe run save-file-as --allow TextEdit --param folder=$S --param filename=saved.txt   # name taken: must STOP at its last check with Replace? showing, never press Replace; press Cancel yourself
   ```
   Record: whether `set_value` on `AXTextField` lands in the Go to Folder field (not the panel's search field), and whether the Save panel's name field is titled `Save As:`.
2. **Finder (R7.7).**
   ```sh
   deskhand recipe run finder-open-folder --allow Finder --param path=$S
   deskhand recipe run finder-reveal --allow Finder --param folder=$S --param name=notes.txt          # expected: the folder opens with notes.txt selected (confirm)
   deskhand recipe run finder-new-folder --allow Finder --param folder=$S --param name=new-dir && ls -d $S/new-dir
   deskhand recipe run finder-duplicate --allow Finder --param folder=$S --param name=notes.txt && ls $S   # "notes copy.txt"
   deskhand recipe run finder-rename --allow Finder --param folder=$S --param name="notes copy.txt" --param new_name=renamed.txt              # refused: names --allow-risky, nothing runs
   deskhand recipe run finder-rename --allow Finder --param folder=$S --param name="notes copy.txt" --param new_name=renamed.txt --allow-risky && ls $S
   ```
   Move to Trash, the risky one, in this order:
   ```sh
   deskhand recipe run finder-move-to-trash --allow Finder --param folder=$S --param name=renamed.txt      # refused, names --allow-risky, nothing runs
   deskhand recipe run finder-move-to-trash --allow Finder --param folder=$S --param name=renamed.txt --dry-run --risky deny   # step 5 "would be REFUSED (risky_blocked)"
   deskhand recipe run finder-move-to-trash --allow Finder --param folder=$S --param name=renamed.txt --allow-risky --risky deny   # stops at step 5 of 6, risky_blocked; ls $S still shows renamed.txt
   deskhand recipe run finder-move-to-trash --allow Finder --param folder=$S --param name=renamed.txt --allow-risky --risky ask    # approval_denied at step 5; renamed.txt still there
   deskhand recipe run finder-move-to-trash --allow Finder --param folder=$S --param name=renamed.txt --allow-risky                # ran all 6; renamed.txt is in the Trash (Put Back to undo)
   ```
   Record: the menu titles `Rename` and `Move to Trash`, and whether the last check (no element shows the name) holds in list view.

   The precondition (do these first, in **list view**, before any of the runs above that change a file). Each must stop at step 4 with `expect: FAIL` and never reach step 5:
   ```sh
   deskhand recipe run finder-move-to-trash --allow Finder --param folder=$S --param name=no-such-file.txt --allow-risky   # Go to Folder cannot find it: stops at step 4, nothing trashed
   deskhand recipe run finder-rename --allow Finder --param folder=$S/no-such-dir --param name=notes.txt --param new_name=x.txt --allow-risky   # stops at step 4; ls $S unchanged
   ```
   Then, with Finder's window for `$S` in **icon view**, run `finder-reveal` for `notes.txt`: it is expected to stop at step 4 (icons are not rows, so no selection is seen). Record whether it does. The list-view `finder-reveal` run above is the check that macOS reports `AXSelected` on Finder's rows as the recipes assume (the tree's text does not show selection): if it stops at step 4 there, every Finder recipe that acts on an item will stop at step 4 too (safe, but useless), so record it.
   Keep only one Finder window open for all of these (a selected row of the same name in another window would also satisfy the check; see docs/recipes.md). Record the role of a list row's name in `read_tree Finder` (the recipes assume `TextField` inside the row's cell) and of a sidebar item's name (assumed `StaticText`). Sidebar case: add `$S` to the sidebar yourself, then `deskhand recipe run finder-reveal --allow Finder --param folder=$(dirname $S) --param name=$(basename $S)`: Go to Folder opens the folder, the sidebar row is selected and the file list is not, so it is expected to stop at step 4. Record whether it does.
3. **Calculator.**
   ```sh
   deskhand recipe run calculator-compute --allow Calculator --param expression="12*(3+4)" --return-state   # the state shows 84
   ```
   Record: whether background typing and Escape reach Calculator.
4. **System Settings (read-only).**
   ```sh
   deskhand recipe run system-settings-open-pane --allow "System Settings" --param pane=Appearance --return-state
   ```
   Check the pane opened, the state shows its values, and no setting changed.
5. **Calendar.** Use a calendar you can clean up; delete any event this makes.
   ```sh
   deskhand recipe run calendar-create-event --allow Calendar --param title="deskhand scratch" --param date=2026-12-30 --param time="10:00 AM" --dry-run
   deskhand recipe run calendar-create-event --allow Calendar --param title="deskhand scratch" --param date=2026-12-30 --param time="10:00 AM"            # 5 steps, stops before Save
   deskhand recipe run calendar-create-event --allow Calendar --param title="deskhand scratch" --param date=2026-12-30 --param time="10:00 AM" --param confirm=true   # refused: --allow-risky
   deskhand recipe run calendar-create-event --allow Calendar --param title="deskhand scratch" --param date=2026-12-30 --param time="10:00 AM" --param confirm=true --allow-risky --risky deny   # risky_blocked at step 6 of 6
   ```
   **Check first, and report:** whether Calendar's `File > New Event` already commits an event before any Save (if it does, "stops before Save" does not hold and the recipe must be redesigned), and the real titles of the title, date and time fields (the recipe assumes `Title`, `Date`, `Time`). Only if both hold, `--allow-risky` without `--risky deny` should save it.
6. **Mail (never sends).**
   ```sh
   deskhand recipe show mail-compose-draft          # no press, no press_key
   deskhand recipe run mail-compose-draft --allow Mail --risky deny --param to=nobody@example.invalid --param subject="deskhand scratch" --param body="draft only" --dry-run
   deskhand recipe run mail-compose-draft --allow Mail --risky deny --param to=nobody@example.invalid --param subject="deskhand scratch" --param body="draft only"
   ```
   Check the message is in Drafts and not in Sent, then delete the draft. Record whether the body is an `AXTextArea` (Mail's body may be a web view, and then the body step fails its check; the draft is still never sent).
7. **Unattended.** A schedule naming `finder-move-to-trash` or `finder-rename` (any parameters) or `calendar-create-event` with `confirm = true` must be refused by `deskhand schedule validate` (`marked risky ... not run unattended`).

Not run: everything above. Not covered by any test: a live daemon answering `risky_mode` (only the fake hub over a real socket, `crates/rpc/tests/socket.rs`).

## Package validation (R8.2, R8.3): checks that ran in CI, and what still needs the owner

Background and the exact scope of each check: [packaging-validation.md](packaging-validation.md). CI (jobs `package-npm`, `package-brew`, `package-winget`) generated the Homebrew formula and the winget manifests from the **fixture** checksums (made-up hashes, `--allow-unsigned`), validated them, and packed and installed the npm launcher into a throwaway prefix. **Not run anywhere:** anything that needs a signed release, a registry, a tap repository, winget-pkgs or an installed package. Nothing was published, submitted or tagged.

Locally, with no system package installed (needs node, npm and ruby; makes nothing outside a temp folder):

```sh
node scripts/validate-packages.mjs            # gen, schema, npm: expect [PASS] for all three
node --test scripts/test/validate-packages.test.mjs
```

### Manual checks for the owner (what only a person with the release, an account or a clean machine can prove)

1. **Signed release first.** Push the version tag only when you mean to release ([releasing.md](releasing.md)). Then generate from the real checksums (no `--allow-unsigned`): `gh release download vX.Y.Z --repo all3n2601/deskhand-mcp --pattern '*.sha256' --pattern '*.asc' --dir checksums && node scripts/gen-package-manifests.mjs --checksums checksums --out manifests --check`. The generator must accept the files; if it refuses one as unsigned the release is not what the packages describe.
2. **Re-run the validation on the real checksums:** `node scripts/validate-packages.mjs --only gen,schema --checksums checksums` expects `[PASS]` for both.
3. **Homebrew, on a Mac you can install to (this installs the package):** create `all3n2601/homebrew-deskhand`, put `manifests/Formula/deskhand.rb` in `Formula/`, then `brew tap all3n2601/deskhand`, `brew audit --strict --online all3n2601/deskhand/deskhand` (the online checks CI could not run: the URL answers, the checksum matches, the repository is notable), `brew install all3n2601/deskhand/deskhand`, `brew test deskhand`, `deskhand doctor`, `brew uninstall deskhand`. Do the same on Linux if you keep the `on_linux` block (CI never audited it).
4. **winget, on Windows 10 or 11:** `winget validate --manifest <manifests\winget\manifests\a\all3n2601\deskhand\X.Y.Z>` (CI's result for this is in the `package-winget` job log: if it says winget was not on the runner, then **this is the first `winget validate` anyone has run**), then `winget settings --enable LocalManifestFiles`, `winget install --manifest <that folder>`, open a new terminal and run `deskhand --help`, then `winget uninstall deskhand`. Check that SmartScreen or Defender does not block the signed `deskhand.exe`.
5. **winget-pkgs pull request:** fork `microsoft/winget-pkgs`, copy the folder under its `manifests/` at the same path, open the pull request, and answer its validation bot. Nothing submits this for you.
6. **npm, clean machine, after publishing:** `npm install -g deskhand-mcp` (or `npx deskhand-mcp mcp` in an MCP client config) and then `deskhand --version`. **Check this on the newest npm (11.x) as well as npm 10:** npm 11 blocks dependency install scripts unless the package is approved, which would leave the launcher without its binary (exit 127, "no deskhand binary at ..."); see [packaging-validation.md](packaging-validation.md#npm-11-and-install-scripts). If it does, run `npm install -g deskhand-mcp --allow-scripts=deskhand` and decide whether the launcher should download its binary on first run instead.
7. **MCP registry:** do not run `mcp-publisher publish` until the sandbox image is public on ghcr.io (R8.3, [releasing.md](releasing.md)); then `node scripts/validate-mcp-registry.mjs --online` (the registry's own validators, run locally) and only then `mcp-publisher validate` from `npm/` (which sends the file to the live registry's validate endpoint).
8. **A real install on a clean machine for each of the three, ending in an MCP client:** `deskhand mcp` answers `tools/list` and `deskhand doctor` shows the expected permissions. Never test this on a machine whose browser profiles or desktop session you cannot spare.

## Sandbox image extension (R7.5) and Linux screenshots and OCR on X11 (R2.5, R2.6): CI only, checklist for the person who runs it

**Ran on CI only** (the `docker-sandbox` job, `ubuntu-latest`, amd64, with `--network none --read-only --cap-drop ALL`): `docker/mcp_smoke.py` through `deskhand mcp --socket` against the box's daemon: `screenshot` size against `xwininfo`, the same SHA-256 twice and a different one after a press, a policy-denied window moved over the fixture painted black, `ocr` output containing `SANDBOX` (substring, any case) with the image's tesseract, `press_key` `End`/`BackSpace`/`z` into the focused Name field read back as `Adz`, and the GTK4 fixture listed, its window read and pictured (its content is not: bookworm's GTK 4.8 publishes only the window there, a known gap). The Linux capture code (`crates/platform-linux/src/x11.rs`, `shot.rs`) has run nowhere else: not on a real desktop, not under a compositing manager, not on arm64. The worker that built this had no Docker daemon running, so nothing was built or run locally.

### Manual checks for the owner
1. On a machine with Docker (never `--privileged`, no home mounts): `docker build -f docker/Dockerfile -t deskhand-sandbox .`, then `docker run --rm --network none --read-only --tmpfs /tmp:rw,noexec,nosuid,nodev,mode=1777 --cap-drop ALL --security-opt no-new-privileges --pids-limit 512 --memory 2g -e DESKHAND_SMOKE_HARDENED=1 deskhand-sandbox smoke`. Expect `ALL SANDBOX CHECKS PASSED`; on Apple silicon this is the first arm64 run of the new checks. Note the image size `docker image ls deskhand-sandbox` prints, and compare it with the compressed content size the `docker-sandbox` job's "Image size" step reports.
2. Look at a picture yourself: `docker run -d --name box <the same flags> deskhand-sandbox daemon`, then `docker exec -i box deskhand mcp --daemon` from an MCP client (or the inspector) and call `screenshot` with `app` `deskhand-fixture`: the fixture window, nothing around it. `docker rm -f box` after.
3. Linux X11 desktop (a VM of your own, not your everyday session): `deskhand mcp` with `--allow` naming one scratch app, `screenshot` and `ocr` of it with another window dragged half over it: the covered part is black. Under GNOME or KDE on X11 (a compositing manager), `screenshot` and `ocr` answer `unsupported` (fail closed); with a plain non-compositing window manager, shade the app's window (if the window manager can) and check nothing from below shows.
4. Stale pixels (the known limit): on that X11 VM, open a scratch window of an app the policy does NOT allow, then start the allowed app over the same place and call `screenshot` of the allowed app at once: record whether any of the denied window shows (deskhand waits 400 ms for a window it has not pictured and asks for a repaint; a slow app can still show stale pixels).
5. Wayland session: `screenshot` and `ocr` answer `unsupported`, and `ocr` says why (no program may picture another's window there).

## Lease and protected-file audit fixes: fake platform only, NOT RUN LIVE

What ran: `cargo test` for deskhand-core, deskhand-rpc, deskhand-mcp, deskhand-cli and deskhand-platform-linux (the X11 window code over its in-memory mock), all on the fake platform or mocks. Nothing here has touched a real app, a real X server or a real daemon with a real agent. Run these on a scratch account or with scratch documents; none of them needs `--foreground allow`.

1. **A window lease on a denied app (A).** Start `deskhand daemon --deny TextEdit` (macOS; on Linux use gedit) with one TextEdit window open. From an MCP client on `deskhand mcp --daemon`: `list_windows {app: "TextEdit"}` and `manage_window {app: "TextEdit", id: "0", op: "lease"}` must both answer `policy_blocked`, with no window title in either answer; `manage_window {..., id: "9", op: "lease"}` must answer the same (`policy_blocked`, not `not_found`). Quit TextEdit and lease again: still `policy_blocked`. `deskhand audit --daemon | grep lease.acquire` shows `policy_blocked` and no title.
2. **`lease.list` from a session (A).** Without `--deny`, lease a TextEdit window from MCP client 1. Open MCP client 2 on a bridge started with `deskhand mcp --daemon --deny TextEdit`: its `list_windows` of any app shows no TextEdit lease lines. `deskhand leases list --daemon` (the person's bare connection) still shows the lease.
3. **The person's hold widened (B).** Open one untitled TextEdit document. `deskhand leases take-back TextEdit 0 --for 600 --daemon`. Open a second new document (also `Untitled`), or Save As a document under that title. Then: `deskhand leases list --daemon` shows two person holds, each with the "widened" line; `deskhand audit --daemon | grep lease.window_widened` shows one line, with a window id and no title; an agent's `manage_window ... op: "lease"` on either window and any action in either are refused with the take-back hint, and an action that needs the whole app is refused too. `deskhand leases give-back TextEdit --daemon` lifts all of it. (TextEdit names the second document `Untitled 2`; if it does, use an app that reuses the title, or a Save As, and record which one you used.)
4. **Linux write race (C), X11 only.** Three windows of one app with no matching accessible frame (listed `x0`, `x1`, `x2`). Close `x0` by hand between `list_windows` and `manage_window {id: "x1", op: "move", x: 10, y: 10}` (in practice: run the move while a script closes `x0` with `wmctrl -c`). The move lands on the window that was `x1` when listed (now at `x0`), or answers `not_found` if that window is the one that closed; the window formerly at `x2` never moves. Repeat with three windows of one title (three untitled documents). This race is narrow; the pure check is tested, a live repro is best effort.
5. **Protected files (D).** Start `deskhand daemon --secrets-file ~/scratch/vault.json --record ~/scratch/rec --audit ~/scratch/audit.jsonl` (vault mode 0600, scratch values only). From MCP: `open_resource {resource: "~/scratch/vault.json", app: "TextEdit"}`, the same for `~/scratch/audit.jsonl`, `~/scratch/audit.jsonl.1`, `~/scratch/.audit.jsonl.lock` and a file under `~/scratch/rec/`, must each answer `policy_blocked` with "that is deskhand's secrets file" (or audit log, or recording folder) and no path in the detail, and TextEdit must not open anything. `ln ~/scratch/vault.json ~/scratch/innocent.txt` then `open_resource` of `innocent.txt`: refused on macOS, Linux and (since the R7.6 limits change, NTFS) Windows. Also `ln ~/scratch/rec/<a trace> ~/scratch/trace.txt` (a hard link made outside the record folder to a recording) then `open_resource` of `trace.txt`: refused as the recording folder, on every platform. With the browser bridge and `--upload-dirs ~/scratch`, `browser_upload_file` of the vault is refused the same way (headless Chrome for Testing and a 127.0.0.1 page only).
6. **A retargeted policy-file link (D).** `ln -s p1.json ~/scratch/policy.json`, start with `--policy-file ~/scratch/policy.json`, then `ln -sfn p2.json ~/scratch/policy.json`: `open_resource` of `~/scratch/p2.json` and of `~/scratch/p1.json` are both refused.

Not run: everything above.

## Live pass on Windows, 24 December 2026 (real desktop, owner present, scratch windows only)

Run by a Claude Code session on the owner's own Windows machine, in the order of `docs/handoff-windows-linux-tests.md` section 4 (phases 0 and A to J). This is the first run of these checks on a real Windows desktop with a person at the machine: a hosted CI runner does not count for "live" credit, this does.

**Environment.** Windows 11 Pro, build 26300, one display (1920x1080, scaling not read). Release binary (`cargo build --release -p deskhand-cli -j 4`, rustc/cargo 1.100.1, 3m20s from cold on the first build). Repo HEAD for the runs: `7ed0fbb` (phase 0, A), `08fa78e` (B to F), `4e9fcb3` (G to J). Python 3.12.10, Node 26.13.1, `csc.exe` from `C:\Windows\Microsoft.NET\Framework64\v4.0.30319`. **No .NET SDK** (the `dotnet` host only), so WPF and WinUI were not run. Notepad was the Store build 11.2609.11.0. Windows OCR languages: en-GB, en-US. Only scratch windows were driven: the repo's fixtures (`ci/windows/fixture.cs`, `ci/windows/list_fixture.cs`), Calculator, a throwaway two-window WinForms program written for the lease checks, and Notepad for B and C (see "Notepad" below). No browser, profile or native-messaging registration was touched; no step used `--foreground allow`; every dialog was answered with Cancel except one error box that has only OK.

### Results

| Check | Result | Evidence |
|---|---|---|
| 0 build and `doctor` | PASS | all four `doctor` lines `[ok]`; focus watch line says one read costs 49 us |
| A1 `ci/windows-uia-test.ps1` | **FAIL** (exit 1, 5m50s) | two failures: `the append did not steal focus` (the first `append` answered `verified ... FOCUS STOLEN`; explorer was in front before) and, inside the cache benchmark, `n=100: cached at least 1.6x faster` (1.57x). Every other check passed, including `Windows.Media.Ocr` reading the fixture and the thread-leak check (13, then 14 and 14 threads) |
| A2 `windows-uia-toolkits.ps1 winforms` | PASS (29 s) | `ALL [winforms] CHECKS PASSED`, including the R2.2 dialog checks on the fixture's modal `Confirm` box |
| A3 `... wpf` | SKIPPED | no .NET SDK installed (not installed for this) |
| A4 `... winui` | SKIPPED | downloads the Windows App SDK package and needs the .NET SDK |
| B R2.2 File > Open | PASS | `Open` is a `#32770` window with `WindowPattern.IsModal = True`; the compact `read_tree` lists only it (`-- dialog open: only it is shown ...`), the main window shows `(+48 hidden)`, `include_menus=true` lists everything with no note, the Cancel id is the same in both views, after Cancel the note is gone; `dialog_scoped` counted |
| B R2.2 "save changes" box | PASS | closing a window with an edited document shows "Do you want to save changes ...?": a `Popup` window with `IsModal = True`, narrowed to it (Save / Don't save / Cancel); answered Cancel |
| B R2.2 an error box | PASS | "The system cannot find the path specified." (OK only) is also `IsModal = True` and narrows |
| B R2.2 Find (non-modal) | PASS | Notepad 11's Find is an inline bar, not a window; the compact read is unchanged, no note |
| B R2.2 a second window of the same app | known limit confirmed | with Open up in one Notepad window, the compact read drops the other Notepad window; `include_menus=true` lists both |
| B R2.2 web document (Electron / WebView2) | SKIPPED | no scratch page of that kind (the only ones on the machine are the person's apps) |
| C R3.6 list, move, resize | PASS | `list_windows` bounds equal `read_tree include_bounds`; `move` to (200,150) and `resize` to 900x600 verified; -30000 and 20x20 refused `invalid_input`; a dry run says what it would do |
| C R3.6 `minimize` / `restore` | **BUG** | both really happened (the list shows `minimized`, then the window back) but both answered `verify_failed` |
| C R3.6 `fullscreen` | PASS | `unsupported`, nothing changed |
| C R3.6 `raise` with another app in front | PASS | `foreground_required`, dry run says so, nothing moved |
| C R3.6 `raise` with Notepad in front | PARTIAL | answers `raised ... effect not confirmed (NOT verified)`; the window order did not change |
| C R3.6 `close` an untouched window | PASS | `closed ... verified` |
| C R3.6 `close` a window with unsaved text | **BUG** | answered `closed window ... verified` while the window stayed open with a save prompt in front of it (answered Cancel) |
| D R5.2 step 1 and 5 | PASS | `doctor` focus watch line; one read 49 us |
| D R5.2 step 2 (background action, another app in front) | **FAIL** | Calculator in front, `append_text` into a scratch Notepad window: result `focus was stolen`, `focus_steals` 1, `focus_restored` 0, `focus_restore_failures` 1; Notepad ended in front |
| D R5.2 step 3 (an app that pulls itself forward) | PARTIAL | the repo fixture with Calculator in front: `append` result `focus was stolen`, `focus_steals` 1, `late_focus_steals` 0 (the steal came during the action, not after), hand-back failed (`focus_restore_failures` 1). Whether the old app's taskbar button flashed was not observable from the session |
| D R5.2 step 4 (typing in a third app) | SKIPPED | needs real keystrokes into a third app; no safe way here |
| E R5.3 `cache_bench.py`, handoff flags (12 passes) | PARTIAL | no guard failed; speedup 1.54x / 1.65x / 1.89x / 1.98x at 100 / 300 / 1,000 / 5,000 rows; cached `platform_calls` 32 at every size; `Match` yes. Hosted CI: 2.21x to 2.92x |
| E the `n=100` 1.6x guard, three reruns (5 passes) | FLAKY | 1.48x (fail), 1.53x (fail), 1.63x (pass); with the 1.57x of A1 and 1.54x above, 4 of 5 runs were under 1.6 |
| E `cache_request_variants` | PASS | ran inside A1 (69.5 s): on-screen only 755 ms for 79 elements, live walk 1,336 ms for 1,058, `cached_windows` 1,228 ms for 31 calls, control view 2,275 ms for 3,016 |
| E 5,000 rows `--scroll-end` | PASS | `Row 4999` present, `Row 0` absent, `(+4978 hidden)`, the visible-rows note present, `platform_calls` 3 |
| E WPF / WinUI cache speed | SKIPPED | no .NET SDK |
| F R5.5 hub lock, default | PASS, with a note | paths seen: `tree`, `apps`, `plan`, `capability`, `subscribe` `.decide` / `.record`, `capability.queue`, `plan.queue`, `session`, `unsubscribe`. Every `.decide` and `.queue` is 1 to 51 us; the `.record` paths, `plan.decide` and `unsubscribe` are 16.4 to 19.4 ms (about one 15.6 ms Windows timer tick: probably clock granularity, not time under the lock). `deskhand top --once`: `hub lock longest 19.4 ms on=apps.record` |
| F R5.5 `DESKHAND_HUB_LOCK=whole` | PASS | the paths become `*.whole`; longest hold 757 ms (`subscribe.whole`), `plan.decide` 532 ms, `tree.whole` 368 ms; `top` names `subscribe.whole` |
| F cold OCR, two sessions at once, empty tree to pixels, hung app | SKIPPED | single desktop session; Windows OCR was not cold-slow; no canvas app, no hung app |
| G R2.6 Windows OCR | PASS (see checklist) | `ocr` on the fixture and on Calculator with `777` typed by button presses: 280 to 330 ms warm, `AXPixelText "777" @839,215 114x51` |
| H R4.2 Windows toast approver | PARTIAL | the toast is posted and held; it cannot approve; `deskhand approvals approve` does; XML characters are escaped (below). Banner visibility on screen was not confirmed |
| H `deskhand audit export` | PASS, ACL note | jsonl and csv exports, proof file, chain intact, `audit --verify` passes; export files grant only the current user (the temp folder's own files look the same, so this does not show whether the tool sets it) |
| I R7.6 window leases | PASS, one finding | see "Window lease checklist" and finding 5 |
| I R4.1 policy hot reload | PASS | atomic replace, in-place edit, invalid edit, delete and re-create all behave as documented (below). Symlink refusal not run |
| I #181: a window lease is judged as a read | PASS | with `read` denied for the app, `manage_window lease` answers `policy_blocked` naming `capabilities.apps[...].read`; with only `input` denied it is granted |
| I #181: protected files, `file_picker_choose` | PASS, one gap | the audit log, its non-existing rotated name `audit.jsonl.9` and the policy file give the same refusal ("that is deskhand's audit log ..."), as do other-case, trailing dot, trailing space, 8.3 short name, `::$DATA`, `\\?\` prefix, forward slashes and `a\.\b\..\` spellings. A hard link to the audit log is **not** refused (finding 7) |
| I #181: protected files, `open_resource` | PASS | `audit.jsonl` and `audit.jsonl.9` give the same refusal; `policy.json` is refused; `policy.json.9` (not a rotated name) and an unprotected missing file answer `not_found` |
| I #181: protected files, `browser_upload_file` | SKIPPED | needs a real browser tab element; with a fixture the element-id check answers first |
| I #181: lease list filtered per session | SKIPPED | no MCP tool lists leases; only the person's CLI view was checked (it shows every hold) |
| J hard links to protected files | still reproduces | not detected, as documented |
| J 8.3 short names, trailing dots | does not reproduce | refused (see above) |
| J `audit export --out` reserved name / case | does not reproduce | `--out` as the same file in another case, or with a trailing dot, is refused; `NUL.csv` and `aux.txt` are written as ordinary files on this build (no device name) |
| J risky gate against a real `Send` button | PASS | a scratch window with `Send` and `Save` buttons, `--risky deny`: `Send` answers `risky_blocked` and the text box stays empty, a dry run says the label matches the rule `send`; `Save` is pressed |
| J `type_secret` into a real password box | SKIPPED | not attempted: needs a secrets vault setup |

### Findings

1. **A background action steals focus when another app is in front, and the hand-back fails.** Seen with `append_text` into Notepad (Calculator in front), `append` into the repo fixture, `press` in Calculator and in the scratch window, and the first `append` of A1 (explorer in front). Counters: `focus_steals` 1, `focus_restored` 0, `focus_restore_failures` 1; `late_focus_steals` stays 0 because the steal happens during the action. The R5.2 checklist expects no steal for an app that stays in the background. This is the same FOCUS STOLEN as the earlier M8 pass, now with the counters.
2. **Cache speedup at 100 rows is under the 1.6x guard on this desktop**: 1.57 (A1), 1.54, 1.48, 1.53, 1.63 against a limit of 1.6. 300 rows gave 1.65, 1,000 rows 1.89, 5,000 rows 1.98 (CI: 2.21 to 2.92). The guard was set on the hosted runners; on this machine it fails about four runs in five.
3. **Window management has four defects.** (a) `minimize` and `restore` do happen but answer `verify_failed`: window ids are positions in the z-order and a minimized or restored window moves in it, so the read-back looks at another window. (b) `close` of a window with unsaved text answers `closed ... verified` while the window is still open and a save prompt is up. (c) `raise` with the app already in front answers "raised ... not confirmed" and changes nothing. (d) `list_windows` reports the outer rectangle (`GetWindowRect`, 900x600) and not the visible frame (DWM extended frame bounds, 890x595, 5 px of invisible border on the left, right and bottom), so a `move` to x lands the visible edge 5 px further right.
4. **Dialogs.** `IsModal` is true for the file dialog, the save-changes box and the error box, so the compact read narrows for all three. The known cost is visible: the narrowing also hides the other top-level windows of the same app.
5. **A window lease protects, but an agent's own element ids go stale after a focus change.** Two sessions, two windows of one app: after session B's first `append` brought its window to the front (a focus steal), windows moved in the z-order, B's element id then pointed at the other window, and the lease refused it with a named holder (nothing was written to A's window). Safe, but B must read the tree again after any focus change.
6. **Hub lock `.record` paths show 16 to 19 ms.** Everything else under the lock is microseconds; these look like one Windows timer tick, not time spent under the lock. Worth a finer clock before anyone reads them as a bound.
7. **Hard links to protected files are not detected** (documented). A hard link to the audit log passes the protected-file check in `file_picker_choose`.
8. **`screenshot` answers `unsupported` on Windows** in this build (`this element does not support that action`); `ocr` works. `read_text` on a `StaticText` says it has no readable text (the value is empty).
9. **Windows OCR reads only part of a window.** In Calculator it read the title, "Standard", "History Memory", "There's no history yet.", `777` and `CE`, not the digit or operator buttons; in the fixture only the title bar text.

### Notepad (B and C)

Notepad 11 restores its earlier tabs when it starts, including tabs with unsaved changes that were not typed for these checks. Those tabs were left alone: nothing was typed in, saved or closed in them, and the Notepad process was left running afterwards. Its behaviour differs from the older Notepad the checklists were written for: `menu_action` and `menu_list` answer `unsupported` on its menu bar (dialogs were opened with Ctrl+O and Ctrl+F instead), Ctrl+W on a file-backed tab closes it with no prompt, a tab whose file is gone shows an error box when it becomes the active tab, and keystrokes need Notepad in front (otherwise `foreground_required`, which is correct). A later pass should prefer a fixture over Notepad.

### Window lease checklist on Windows (written from what was run)

A daemon with `--allow <app> --audit <scratch>/audit.jsonl --socket <scratch>/s.sock`; two `deskhand mcp --socket` sessions; a scratch program with two windows (titles `Scratch A` and `Scratch B`, one text box each). Ids are per session: each session reads the tree itself.
1. `list_windows` shows both windows with ids that agree with the tree's top level. Expect: ids by position, `main` on the top one.
2. Each session leases one window (`manage_window ... op lease`); `list_windows` shows `you, N s left` on its own and `session <id>` on the other.
3. Each appends into its own window; both succeed and each text box holds only its own text. Re-read the tree after any focus change (finding 5).
4. Isolation: A appending into B's box, moving B's window, leasing B's window, or B using `undo`: `no_lease` / `locked`, nothing changes.
5. `deskhand leases take-back <app> 0 --socket ...`: A's next action there is `no_lease: the person has taken this back`, its `lease` is `locked`; B is unaffected; `leases list` shows the person's hold; `give-back` lets A lease it again.
6. `release` twice: `released`, then `nothing to release ... Nothing changed`.
7. Close A's session: B can lease A's window. Leave B idle over 30 s: its next action is `no_lease`.
8. Same-title windows: start the program with both titles equal. A `lease` of one is refused as `conflict` (cannot tell them apart); the person's `take-back` is widened to both windows (`lease.window_widened` in the audit log) and a session's `lease` of either is `locked`.
9. `deskhand audit --verify --audit ...` says the chain is intact; the log has `lease.acquire`, `lease.release`, `lease.take_back`, `lease.give_back`, `lease.window_widened` and no window titles.
10. Policy: with `capabilities.apps[<app>].read` denied, `lease` is `policy_blocked`; with only `input` denied it is granted (a lease is judged as a read).

Result on this machine: all as expected; the one deviation is finding 5.

### Windows OCR checklist (written from what was run)

1. `Windows.Media.Ocr` languages installed: in PowerShell, load `[Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]` and print `AvailableRecognizerLanguages` (here: en-GB, en-US). `ocr` uses the user's profile languages.
2. Start the repo fixture (compile `ci/windows/fixture.cs`) and run `ocr` on it through `deskhand mcp --allow deskhand-fixture` three times: the answer is `AXPixelRegion` with the window's rectangle and `AXPixelText` lines with approximate positions; time each call (here 301, 280, 289 ms, no cold-start penalty).
3. Start Calculator (its app name for deskhand is the host process, `ApplicationFrameHost`: check `list_windows` shows only Calculator before reading it). Press `Seven` three times with `press` (background UI Automation, the display becomes `777`), then `ocr`: expect `AXPixelText "777"` near the display with a plausible size (here `@839,215 114x51`, 312/328/279 ms). Note which labels were not read.
4. `screenshot` is `unsupported` on Windows here; `read_text` of a static text element has nothing to read. Record both.
5. Clear Calculator with the `Clear` button; close it.

### Toast approver (H), what was seen

`deskhand daemon --ask <app> --approver notify --socket ... --audit ...` with the repo fixture. `append_text` answered `approval_required` and nothing was typed; `deskhand approvals list` showed the request (`lapses in 110 s`). The posted toast was read back from the notification history of the PowerShell app id (`ToastNotificationManager.History.GetHistory`): title `deskhand: approval needed in deskhand-fixture`, body `ap-1-... (lapses in 120 s) — append 5 characters ("…") to [0.0] AXTextField "…" in deskhand-fixture — run: deskhand approvals approve ap-1-...`: the typed text and the element title are replaced by an ellipsis. With a copy of the fixture named `deskhand-a&b'c.exe`, the XML carried `deskhand-a&amp;b'c` (escaped, shown literally). `deskhand approvals approve ap-1-... --yes` then let the repeated `append_text` through (`verified`). The front window did not change because of the toast. Not covered: seeing the banner on screen (a UI Automation scan did not find it in 9 s), the characters `<`, `>` and `"` (a Windows file name cannot hold them, so a process name cannot carry them; unit tests cover them), MCP elicitation.

### Policy hot reload (I), what was seen

`deskhand daemon --policy-file <scratch>/p.json` with `{"deny":[]}`: `read_tree` works. Replacing the file atomically (write a sibling, `os.replace`) with a `read` deny for the app: `policy_blocked` within 1.8 s. An in-place write of `{"deny":[` (cut off): everything blocked and the daemon's `doctor` check says `[FAIL] policy: ... is not valid`. `{}` written in place: reads work. File deleted: blocked (`new=missing`). File re-created: reads work. The daemon printed `policy: reloaded ...` and `error: policy: ...` lines, and the audit log has five `policy.reload` lines with old and new hashes. `deskhand policy check --policy-file <plain file>` is `ok`. A symlinked policy file was not tried: creating a symlink needs a privilege this account does not hold (`WinError 1314`).

### Not run, and what is left

WPF and WinUI (no .NET SDK, A3, A4, E); the web-document dialog case in B; typing in a third app during the focus-watch window (D4); the cold OCR, two-session and hung-app items of F; `browser_upload_file` and the per-session lease listing of I; `type_secret` into a real password box; a symlinked policy file; a second monitor, high DPI scaling, Windows 10; MCP elicitation; seeing the toast banner. Everything above was run once; the cache numbers are single runs on one machine.

## Manual checks: window readback (Windows)

`minimize` and `restore` read the window back by its handle (the element's runtime id, the HWND of a top-level window), not by its position in the list, and `close` is verified by that window being gone. What to run, on a Windows desktop, with scratch windows only (never an app that holds the person's work):

1. Compile a scratch variant of `ci/windows/fixture.cs` with `csc.exe` from `C:\Windows\Microsoft.NET\Framework64\v4.0.30319`, named `deskhand-fixture.exe`: three top-level forms in one process (two titled `deskhand-twin`, one titled `deskhand-dirty`), shown with `ShowWithoutActivation` and placed in a screen corner. The `deskhand-dirty` form cancels its close (`FormClosing`, `e.Cancel = true`) and opens a modal "Do you want to save changes?" box with a Cancel button, the way an editor with unsaved text does.
2. `cargo build --release -p deskhand-cli -j 4`, then drive `deskhand mcp --allow deskhand-fixture` over stdio (`tools/call`).
3. `list_windows app=deskhand-fixture`: three windows, ids by position, `main` on the top one.
4. `manage_window op=minimize` on the top `deskhand-twin`. Expect `minimized window [N] ...; verified`, never `verify_failed`. `list_windows` shows that window last, `minimized`, `(no position)`: the list reordered under the caller.
5. `manage_window op=restore` on the id that `list_windows` now gives the minimized twin. Expect `restored ...; verified`; the list reorders again.
6. `move` (to 1100,60) and `resize` (320x220) on the twin now at the top of the list: both `verified`.
7. `manage_window op=close` on `deskhand-dirty`. Expect `verify_failed` with the detail `close was requested but the window is still open, so it is not verified as closed: a prompt may be showing ...`, and never `closed ...; verified`. `list_windows` still lists it; `read_tree` shows the save box (`-- dialog open: only it is shown`).
8. Answer the box with `press` on its `Cancel` button (a background UI Automation press, no key). The box is gone and the window is still listed.
9. `manage_window op=close` on a `deskhand-twin` that has no prompt: `closed ...; verified`, and the list is one shorter.
10. Stop only the scratch fixture process you started.

Run on 24 December 2026, Windows 11 build 26300, release build of this branch: steps 3 to 9 gave the results above. Not run: the old binary against the same fixture (the unit tests reproduce the old behaviour instead: `cargo test -p deskhand-platform-windows window::tests` on the test-only commit fails three tests).

## Manual checks: background focus (Windows)

Run on 24 December 2026, Windows 11 build 26300, release build of branch `fix/windows-background-focus`, owner present. Scratch windows only: a copy of `ci/windows/fixture.cs` (`deskhand-fixture`), a second copy named `dh-spectator` that is put in front before every step, and a Calculator started for the test. Nobody's Notepad was touched. The person's keyboard and mouse were never used by the check (the idle time was read first; the front is staged with `ShowWindow`, never a key or the pointer).

1. Put `dh-spectator` in front, then `deskhand append deskhand-fixture --role AXTextField "Ada"`. Expect `verified`, no `FOCUS STOLEN`, the fixture still behind. **Before** this change: `FOCUS STOLEN`, the fixture in front. **After**: verified, no steal.
2. The same into the multi-line notes box (`--role AXTextArea`). Same result.
3. `deskhand press deskhand-fixture <Save id>` with the spectator in front. After: no steal and the label changed from `idle` to `clicked` (a `BM_CLICK` was posted; the result still says the effect was not read back).
4. `deskhand press ApplicationFrameHost <One button id>` (Calculator, a XAML app) with the spectator in front. **Still steals** (the app brings itself forward when invoked: a raw UI Automation client does the same); the result now says so: `[focus: ApplicationFrameHost came to the front while the action ran (it had been dh-spectator); this was an accessibility call: deskhand sent no focus request, key or pointer event, so the app (or the accessibility provider in it) brought its window forward itself]`.
5. The cause was taken apart with a raw managed UI Automation client (no deskhand code) against the same staged fixture, on the classic WinForms text boxes and button only: `ValuePattern.SetValue` and `InvokePattern.Invoke` bring the fixture forward after about 20 ms; `SetFocus` does too; `WM_SETTEXT`, `EM_REPLACESEL` and `BM_CLICK` do not.
6. `ci\windows-uia-test.ps1` once with `DH` set to the release binary: every check passed except the cache benchmark's 100-row guard (1.49x against 1.6x, the known flaky guard). `the append did not steal focus` passed, **but the fixture was already in front on that run** (the foreground lock let it activate itself), so that pass is not evidence by itself; steps 1 to 4 are.

Not run: Notepad (WinUI; its window holds the person's tabs, so no probe), the `focus` verb with a `--foreground` rule (the refusal is checked in step 8), a high integrity or hung target (the fallback to the pattern is unit-tested), any app other than WinForms and Calculator.

**Second pass, after review (24 December 2026, same machine, same scratch windows; release build of the working tree that was committed as `b0911c9`, plus nothing else):**
7. `type_text "a"` into the empty name box with the spectator in front: `typed 1 characters at the caret; verified ... via message`, no steal. `EM_GETSEL` on the box afterwards read `1,1`: the caret is after the text (with `WM_SETTEXT` it would be 0). A second `type_text "b"` was refused `foreground_required`: the box now has text and a plain edit gives no caret to read, so deskhand does not guess (unchanged, and safe). The two-call `ab` case and the mid-text insert are therefore proven by the mock tests and the `EM_GETSEL` read, not by two live calls.
8. `perform focus` on the name box with the spectator in front: `foreground_required`, the fixture stayed behind (before this pass the same call brought it forward: only the dry-run plan said the front was needed, the act did not check it).
9. `deskhand watch deskhand-fixture --json` while a background `append` goes into the multi-line notes box by message: `value_changed` arrived (twice, identical, from UI Automation and the WinEvent hook; the 150 ms duplicate window did not merge them here). So `EN_CHANGE` does fire for the message path.
10. The fixture's top-level window disabled with `EnableWindow(false)` (what the owner of an open modal dialog looks like), spectator in front, then `append` into the name box: `unavailable`, nothing written, no steal. The message path did not write into the disabled window; the pattern refused it too.

Not run (second pass): a real modal dialog (the disabled-window case is `EnableWindow` on the fixture, not a dialog), a check box or radio button pressed by `BM_CLICK`, a rich edit, a hung or higher integrity target.

**Third pass (24 December 2026, release build of the working tree committed after `404216a`):** one long append. A background `append_text` of 33,000 characters after `abc` into the WinForms name box (default limit 32,767) answered `verify_failed`: the control itself holds at most its limit, so the new text cannot all be there. The old text was intact in front (`abc` then the new characters; the tree read is capped at 4,096 characters, so the full length was not measured). This is the same answer the pattern path gave before this change; the run does **not** show which path wrote it (the failed result carries no delivery or steal note), so the limit check is proven by the unit tests only. A message write moves or clears the person's own selection in a background edit; not measured. Not run: a message write that really truncates (the limit check blocks it; the restore is unit-tested with the mock only).

## Manual checks: indicator helper front

The activity indicator helper (`deskhand indicator-helper`, `crates/platform-macos/src/indicator.rs`) must never become the front app. Found on macOS (24 December 2026, debug build, the person's own app in front): with the helper as an accessory process (`setActivationPolicy:` 1, "UIElement"), the first call of a session made the helper the frontmost app for about 1 s in the live-check kit, and for as long as it lived in a private-daemon probe. Fixed by making the helper background-only (`setActivationPolicy:` 2, "BackgroundOnly") before any window exists.

Poll the front app while the check runs (read only; it activates nothing). `poll.sh <log> <seconds>`:

```sh
#!/bin/zsh
out=$1; end=$(( $(date +%s) + $2 )); last=""
while (( $(date +%s) < end )); do
  asn=$(lsappinfo front 2>/dev/null)
  pid=$(lsappinfo info -only pid "$asn" 2>/dev/null | sed -n 's/.*pid *= *\([0-9][0-9]*\).*/\1/p' | head -1)
  if [[ "$asn $pid" != "$last" ]]; then
    cmd=""; [[ -n $pid ]] && cmd=$(ps -o command= -p $pid | cut -c1-110)
    print "$(perl -MTime::HiRes=time -e 'printf "%d", time*1000') front=$asn pid=${pid:-none} $cmd" >> $out
    last="$asn $pid"
  fi
  sleep 0.01
done
```

Acceptance (TextEdit not running; from the checkout under test, after `cargo build -p deskhand-cli`):

```sh
./poll.sh before.log 60 &
DESKHAND_NO_BUILD=1 DESKHAND_RESULTS=<scratch dir outside the repo> scripts/live-check.sh --no-foreground --only R3.8 </dev/null
```

Smaller probe without TextEdit: a private daemon in its own process group (`perl -e 'setpgrp(0,0); exec @ARGV' target/debug/deskhand daemon --socket <dir>/d.sock --audit <dir>/a.jsonl </dev/null`), then one `tools/call` of `list_windows` with `{"app":"Finder"}` through `deskhand mcp --socket <dir>/d.sock`, with the poll running. Running the helper by hand (`(echo "B TextEdit"; sleep 2.5; echo "E ok") | target/debug/deskhand indicator-helper`), even with `open -g -a TextEdit <file>` at the same moment, did **not** reproduce it: only a helper spawned by the daemon was activated.

**Before (accessory helper).** Kit: `FAIL setup: the front app changed from T3 Code (Nightly) to deskhand while opening the scratch files`. Poll (the helper was spawned at the `open_resource` request, 383522 in the audit log):

```
1798137382392 front=ASN:0x0-0x5d35d3: pid=3697 T3 Code (Nightly)
1798137383658 front=ASN:0x0-0x69c69c: pid=91407 target/debug/deskhand indicator-helper
1798137384682 front=ASN:0x0-0x5d35d3: pid=3697 T3 Code (Nightly)
```

Daemon probe with a temporary trace in the helper (epoch ms, `[NSApp isActive]`): `finishLaunching` returned at 582866 with `active=false`; the first pass of the loop ordered the pill front (`orderFrontRegardless`) and dequeued an AppKit-defined event (type 13) at 582924, still `active=false`; from the next pass, 582960, `active=true`. The poll saw the helper in front at 582926 until it hid at 584353. Launch Services listed it as `type="UIElement"` and `(in front)`.

**After (background-only helper).** Daemon probe: no front change (`1798137661446 front=ASN:0x0-0x5d35d3: pid=3697 T3 Code (Nightly)` and nothing else), the pill ordered on screen per the window list (`CGWindowListCopyWindowInfo`, on-screen only: one window of the helper at layer 101, alpha 1), Launch Services type `BackgroundOnly`. By hand with `B` and a `P` line, both panels (the pill and the 56 by 56 pointer) were ordered on screen per the window list at alpha 1. Kit: `PASS setup` (scratch document open in TextEdit, folder in Finder), `PASS R3.8` (undo took the appended text out and left the rest), front app T3 Code (Nightly) at the start and the end, and the poll log for the whole run is one line:

```
1798137671654 front=ASN:0x0-0x5d35d3: pid=3697 T3 Code (Nightly)
```

Visual check: a screen capture while the fixed helper showed a pill ("deskhand is using TextEdit - press Esc twice to stop", bottom right of the main display) and a pointer click overlay (blue arrow at the requested point): both drawn under policy Prohibited on this Mac (debug build, one display, standalone helper fed `B`/`P` lines). Not measured: full-screen Spaces, a second Space, Stage Manager, other macOS versions.

The helper now reads `activationPolicy` back after setting it; if it is not background only, it writes a line to standard error and exits with code 3 before any panel exists (no pill rather than a front steal). Measured on this Mac: `setActivationPolicy:` with prohibited answers NO although the read-back is 2 and Launch Services lists the helper as `BackgroundOnly`, so the answer is only reported, never trusted on its own (a first version that required YES drew no pill at all).

Not measured: why only the daemon-spawned helper was activated (the parent process and process group differ from a hand run); a release build; another macOS version.

Follow-ups: `crates/cli/src/selftest/checks/secret.rs` (the kit's own secure-field osascript app) also sets Accessory and was not measured for a front steal.

## Live pass on macOS, 24 December 2026

The live check kit, pass 1 only: `DESKHAND_NO_BUILD=1 DESKHAND_RESULTS=<scratch dir> scripts/live-check.sh --no-foreground --skip R1.2,R4.3`,
on the owner's Mac, with the terminal app (T3 Code) **full-screen** in front. Not run: pass 2 (R1.2, R4.3 need the person at the
keyboard) and R1.3 (pointer, brings an app forward). Debug build, one macOS version.

| Check | Before (main 98fe5b3) | After (branch `fix/macos-live-pass1`) |
|---|---|---|
| `r2.5-r2.6-screen` | FAIL: `ocr` timed out (10 s) | PASS (`ocr` answered on the first try, 238 ms) |
| `r3.8-undo` | PASS | PASS |
| `r3.4-rollback` | PASS | PASS |
| `r4.5-type-secret` | FAIL: `type_secret` not_found, `perform focus` verify_failed | PASS: the field held the secret; no answer, read or audit line held it; unbound name refused |
| `r1.6-menus` | FAIL: File > New made "Untitled 44" but was "NOT verified" | PASS: read back by `list_windows` (new title), the window closed again, the document listed |
| `r7.6-window-leases` | FAIL: the scratch window was no longer listed | SKIP: TextEdit's windows on another Space (window server says so) |
| `r3.10-file-picker` | FAIL: no Open panel found | SKIP: no panel seen, TextEdit's windows on another Space |
| `r7.9-record` | FAIL (cascade) | PASS |
| `r7.2-replay` | FAIL (cascade) | PASS |
| `r7.8-top` | PASS | PASS |
| browser checks (R6.8, R6.11, R6.10, R4.4/R4.5) | PASS | PASS |
| `s6-focus-steals` | PASS | PASS (no focus steals; front app unchanged at the start and the end) |

Totals: before 8 pass / 7 fail / 3 skip; after 13 pass / 0 fail / 5 skip (R1.2, R4.3, R1.3 by choice; R7.6, R3.10 for the Space).

What was found:

- **Cascade (R7.6, R7.9, R7.2).** The terminal was full-screen, so TextEdit opened behind it on the desktop Space. There accessibility
  lists at most the window TextEdit brought forward last: after File > New only "Untitled 44" was listed; after closing it, none; after
  opening the document again (`open_resource`, background), the document again. AppleScript (`name of every window`) showed both
  windows all along, and the window server listed both as not on screen. The document was never closed. Fix (kit): R1.6 closes the
  window it makes, every check opens the document again when it is not listed, R7.6 opens and closes its own second window.
- **R1.6.** `menu_action` honestly cannot read back a menu choice; the check now does it itself (a window listed after that was not before,
  told apart by title). The product is unchanged.
- **R3.10.** With TextEdit on the Space in front (tested by hand while the person was in another app on the desktop Space) File > Open…
  in the background opened the panel and `file_picker_state` found it; behind a full-screen terminal the panel is not seen. In one
  sitting the panel was found but `file_picker_choose` answered `foreground_required` (the panel did not show the file and Go to Folder
  needs the keyboard): that is now a SKIP, as the docs already promised. In that same sitting the front app changed to Discord while
  `file_picker_choose` ran; that call only reads before it refuses, and the daemon does not have Discord on its allow list, so this was
  most likely the person switching apps. Not proven either way.
- **R4.5 (product bug, fixed).** The kit's field window was never key and its field never first responder, so the app had no focused
  element (`not_found`). With that set by the script (no activation; front unchanged), `type_secret` then "typed" with key events and
  the field stayed empty: a secure field ignores an `AXSelectedText` write, and key events posted to an app behind the front one do
  not reach its field. Writing `AXValue` does (measured). `type_secret` on macOS now writes the value of an EMPTY secure field (value
  reads empty, caret at 0, nothing selected, value settable); key events remain the fallback (`deskhand_core::secret_as_value`).
- **R2.5.** The product already documents that the first Vision request in a process loads models (about 25 s) and the call gives up at
  10 s with `timeout`. The kit now asks again while the answer is `timeout` (at most 4 tries, 5 s apart). In the rerun Vision answered
  on the first try, so **the retry path was exercised only on fakes, not live.**

Still open (manual checks for the owner):

1. Rerun with the terminal **not** full-screen, so R7.6 and R3.10 run for real:
   `DESKHAND_RESULTS=<dir> scripts/live-check.sh --no-foreground --only R7.6,R3.10`. Expect R7.6 PASS; R3.10 PASS, or SKIP with
   `foreground_required` from `file_picker_choose` if the panel does not open in the scratch folder.
2. Pass 2 and the pointer check, with the person at the keyboard: `scripts/live-check.sh --only R1.2,R4.3,R1.3`.
3. R2.5 from a cold start (after a reboot, so Vision is not warm) to see the `ocr` retry run live: `--only R2.5 --rerun`.
4. `type_secret` into a real app's password field behind the front app (not only the kit's own field), from a keychain item.

## Live pass on Windows, 27 Dec 2026 (real desktop, headless browser checks; the real-browser chain is BLOCKED, see below)

Machine: Windows 11 Pro 10.0.26300 x64, 8 CPUs, a person's everyday desktop session (T3 Code in front). rustc 1.100.0, cargo 1.100.0, Node 26.13.1, Python 3.12.10, git 2.56.1.windows.1, Playwright 1.66.1 Chromium 161.0.8219.4 (cache `%LOCALAPPDATA%\ms-playwright`). Repo: `origin/main` at 9d47ea7 (0.13.1), fresh clone, `cargo ... -j 4`, no whole-workspace run. No browser or profile of the person's was started, and no real native-messaging registration was read or written (that is why several rows below are not run). WSL: `wsl -l -v` says no distribution is installed, so the Linux pass was not run.

`deskhand doctor` (release build):
```
[ok] ui automation: connected
[ok] applications visible: 2: NVIDIA Overlay, T3 Code (Nightly)
[ok] focus detection: active window belongs to T3 Code (Nightly)
[ok] focus watch: a steal is seen by reading the foreground window every 15 ms while an action runs and for 1.5 s after (one read 48 us); the front is handed back with SetForegroundWindow only, which Windows refuses unless deskhand is allowed to take the foreground (foreground lock), in which case the result says `could not hand the front back` and no other method is tried; never while you are using the keyboard or mouse
```

| Item | Result | Command and raw numbers |
|---|---|---|
| Build | PASS | `cargo build --release -p deskhand-cli -j 4`: 3m 43s |
| Real-Chrome browser e2e (`extension/test/e2e/run.mjs`, 10 scenarios), reconnect R6.6, batch fill R6.9, dropdowns live R6.7, keys R6.8, xframes-live, stable ids and upload live R6.10, site policy live | NOT RUN (BLOCKED) | Two reasons. (1) `extension/test/e2e/lib/stack.mjs` `unsupported()` returns "needs macOS or Linux" and the harness uses `sh`, `pgrep`, `SIGSTOP`, `process.kill(-pid)`, `/tmp` and a Unix browser lookup. (2) On Windows Chrome finds the native host only through the registry, and `deskhand browser install` writes `HKCU\Software\<browser>\NativeMessagingHosts` even with `--dir` (`crates/browser/src/install.rs`). The owner's rule is to stop rather than write that key. Needs a decision: allow a harness-owned `HKCU\Software\Chromium\NativeMessagingHosts\dev.deskhand.engine` (what Playwright's Chromium reads, not the person's Chrome, Edge or Firefox), removed afterwards, plus a Windows port of the harness. |
| Firefox (`firefox.mjs`, expect 29 of 29) | SKIPPED | `node extension/test/firefox.mjs F:\nonexistent\firefox.exe`: `skipped: win32 is not supported (Firefox on Windows reads a registry key, which this test does not write)`, exit 77. No Firefox was downloaded. |
| `firefox-safety.mjs` | FAIL (test portability) | Two `FAIL` lines for the Linux and macOS directory lists, then `EPERM: operation not permitted, symlink` (no symlink right for an unelevated user). Not a product bug; the script is not Windows-portable. |
| Page agent in a real headless Chromium, `DESKHAND_CHROMIUM=<chrome-headless-shell 161>`: `run.mjs` | PASS | 462 ok, 0 fail |
| `captcha.mjs` (CAPTCHA detector fixtures) | PASS | 30 ok |
| `dropdowns.mjs` (R6.7 page-agent side) | PASS | 79 ok (2000 and 8000 react-select options read in 12 to 15 ms) |
| `shadow.mjs` (R6.2, R6.3) | PASS | 66 ok |
| `background.mjs` (service worker against a fake chrome) | PASS | 396 ok |
| `id.mjs` | PASS | 2 ok |
| `xframes.mjs` (cross-origin frames, fixtures) | FAIL on a CRLF checkout, PASS after the fix | `FAIL probeFrame not found in background.js`. Git for Windows' `core.autocrlf=true` checks the extension out as CRLF and `xframes.mjs:93` matches `\n` only. After the fix (PR 43) and a fresh checkout: 32 ok. |
| `package.mjs` | SKIPPED | exit 77, "needs POSIX sh, zip, and unzip" (the script skips on win32). `cargo test` reports this as a passing test. |
| `cargo test -p deskhand-browser -j 4 -- --skip install_writes_only_our_manifest` | PASS, with one test skipped on purpose | 108 + 16 + 6 + 8 + 19 + 3 + 11 + 139 = 310 passed. The 6 `extension_js` tests passed by skipping (no browser named); rerun with `DESKHAND_CHROMIUM` and `DESKHAND_REQUIRE_CHROMIUM=1`: 5 passed, 1 failed (the CRLF bug above). |
| `cargo test -p deskhand-cli --test browser_e2e -j 4` (daemon on the Windows AF_UNIX socket, native host over pipes in binary mode, bridge secret, peer refusal, a fake extension) | PASS | 8 passed, 2 skipped on purpose (they write the real registry; see below). After PR 42: 10 of 10. |
| Native host relay and daemon socket on Windows | PASS (fake extension, no browser) | The `browser_e2e` rows above drive the real `deskhand-browser-host.exe` through native-messaging frames on stdin and stdout and the real daemon bridge. Not tested here: CRLF and long paths through a real browser. |
| `browser_upload_file` with a Windows path, `--upload-dirs`, site policy with Windows file and URL forms | NOT RUN LIVE | Unit tests in `crates/browser` pass; `site.rs` covers backslash hosts (`http:\\\\example.com/`), `upload.rs` has one `cfg(windows)` branch. No live run (needs the real-browser chain). |
| `ci\windows-uia-test.ps1` (WinForms fixture, events, threads, OCR, list fixture) | PASS for 32 functional checks; FAIL for one timing guard | Run twice. Both times `FAIL n=300: cached at least 1.6x faster`: 1.54x then 1.57x (100 rows 1.47x and 1.54x, 1,000 rows 1.80x, 5,000 rows 1.91x and 1.90x; CI runners gave 2.21x to 2.92x). The focus hand-back was refused by the foreground lock, reported as `RestoreFailed`, as expected on a real desktop. Windows.Media.Ocr read a drawn picture and the fixture window. |
| `ci\windows-uia-toolkits.ps1 winforms` | PASS | 57 ok, `ALL [winforms] CHECKS PASSED`, 24 s (includes the R2.2 dialog scoping steps) |
| `ci\windows-uia-toolkits.ps1 wpf` | SKIPPED | `No .NET SDKs were found`; would need `winget install Microsoft.DotNet.SDK.*`, not installed without asking |
| `winui` | SKIPPED | needs the .NET SDK and a Windows App SDK download; ask first |

### Bugs found

1. **The install tests overwrite and delete the person's real browser registrations on Windows.** `deskhand browser install` and `uninstall` write and delete `HKCU\Software\{Google\Chrome,Chromium,Mozilla}\NativeMessagingHosts\dev.deskhand.engine` even with `--dir`. A unit test in `install.rs` and two tests in `crates/cli/tests/browser_e2e.rs` (Chrome and Firefox) did that, so `cargo test -p deskhand-cli` clobbered the key. Fix: `DESKHAND_NMH_REGISTRY_ROOT` plus a throwaway key in the tests. PR 42, branch `fix/browser-install-registry-isolation` (red commit 52c7b00, fix 5b802f4).
2. **CRLF checkout breaks `xframes.mjs`** (and would break `sh` scripts on Linux). PR 43, branch `fix/windows-crlf-checkout`. CI wiring of its `eol.mjs` check was left out because the push token has no `workflow` scope.
3. **Cache timing guard too tight on a real desktop** (n=300 gives 1.54x and 1.57x against 1.6x). Not changed; a finding for the owner to decide (loosen, or treat as CI-only).
4. Test-portability findings (no fix): `firefox-safety.mjs` needs symlinks and POSIX directory names; the e2e harness has no Windows support.

### What ran where

Real Windows desktop: the three `ci\windows-uia*` scripts and `doctor` (real UI Automation, real foreground lock). Headless fixtures only: every browser row (a headless Chromium shell on 127.0.0.1 fixtures, a fake extension speaking native messaging to the real host and daemon). Nothing ran in a real, signed-in browser, and no Firefox ran.

## Live pass on WSL Linux, 27 Dec 2026: NOT RUN

`wsl -l -v`: "Windows Subsystem for Linux has no installed distributions." Nothing was installed. To run it: `wsl --install -d Ubuntu` (owner's call), then in the distro `sudo apt install build-essential nodejs npm` (Node 22 or later for the global WebSocket) and `npx playwright@1.66.1 install --with-deps chromium`, clone into `~/deskhand-mcp` (not `/mnt/f`), then the `browser-e2e` CI steps (`node extension/test/e2e/run.mjs`, `cleanup-check.mjs`) and `node extension/test/firefox.mjs <throwaway firefox>`.

## Live pass on Windows, round 2, 27 Dec 2026 (real desktop; headless Chrome for Testing through the real extension, native host and daemon)

Same machine as the round above (Windows 11 Pro 10.0.26300 x64, 8 CPUs, the person's everyday desktop; rustc 1.100.1, Node 26.13.1, Python 3.12.10). Round 1 could not run the browser end to end on Windows for two reasons: the harness refused `win32`, and Chrome finds a native host only through the registry. This round ported the harness (branch `test/windows-browser-e2e`, stacked on PR 42, PR 43 and the `--upload-dirs` fix) and ran it, with the person's explicit approval for exactly one registry key. `origin/main` was 0.13.2 (2da07b0); PRs 42, 43, 44 and 47 were all still open drafts.

**The one registry key.** `HKCU\Software\Chromium\NativeMessagingHosts\dev.deskhand.engine`, the key Playwright's Chrome for Testing reads (`deskhand browser install --browser chromium`, no override needed: it is exactly what the command writes). It is not Chrome's, Edge's, Firefox's or Mozilla's. `extension/test/e2e/lib/registry.mjs` records whether the key exists before the write (it did not, on every run below), backs it up with `reg export` if it does, and puts everything back on every way out: the run's cleanup, a failed start, a signal, the process exiting. It refuses any other key (`registry-check.mjs`, 17 checks, on a throwaway key). After every run below `reg query` said the key was not found, and each run's `registry.log` says `before: ... did not exist`, `restore: {"ok":true}`, `after: {"ok":true}`. `cleanup-check.mjs` also proves it on a start forced to fail, both with no key and with a pre-existing key of the person's (it is back with its value).

| Item | Result | Command and raw numbers |
|---|---|---|
| Build | PASS | `cargo build -p deskhand-cli --locked -j 4` (debug), 1m 09s |
| `registry-check.mjs` (the guard, on a throwaway key) | PASS | 17 of 17 |
| `cleanup-check.mjs` (a failed start leaves nothing: no work folder, no process, the registry key as found) | PASS | 10 of 10 (7 harness + 3 Windows registry checks) |
| Browser e2e, `node extension/test/e2e/run.mjs`, Chrome for Testing 161.0.8219.4 from Playwright's cache, `--headless=new`, throwaway profile, 127.0.0.1 fixtures | **PASS, 184 of 184** | 12 scenarios, 467 tool calls, 127 s, stack up in 320 to 340 ms. The 11 shared scenarios alone: 104 of 104, 324 tool calls, 95 s. |
| read-search (R6.3, R6.12) | PASS | 9 of 9 |
| fill-batch (R6.3, R6.9) | PASS | 9 of 9 |
| dropdowns (R6.7) | PASS | 8 of 8 |
| captcha (R6.11) | PASS | 15 of 15 |
| wait-shadow (R6.2, R6.3) | PASS | 13 of 13 |
| frames (R6.2) | PASS | 9 of 9 |
| keys (R6.8, debugger switch on: masks, caret keys, five date types, secrets refused) | PASS | 10 of 10 |
| stable-ids-upload (R6.10, a real `browser_upload_file`) | PASS | 8 of 8 |
| dialogs-errors (R6.3) | PASS | 10 of 10 |
| reconnect (R6.6: daemon SIGKILLed and restarted on the same sockets, a quiet link, a stopped service worker) | PASS | 8 of 8. Quiet link: judged silent 7.7 to 8.0 s after the host was suspended (`NtSuspendProcess`), a call then failed in 5 ms saying it reconnects, through a new host in about 20 s. |
| cleanup (the options page's Clean up, B11) | PASS | 5 of 5 |
| windows-paths (new, win32 only; below) | PASS after one product fix | 80 of 80 (first run: 75 of 80, three of the five were the bug below) |
| `xframes-live.mjs` (cross-origin frames, real extension) | PASS | 12 of 12 |
| `reconnect.mjs` (R6.6, live script) | PASS | 4 of 4 |
| `dropdowns-live.mjs` (R6.7, live script) | PASS | 12 of 12 |
| `batch-fill.mjs` (R6.9, live script) | PASS | 14 of 14 |
| `stable-ids.mjs` (R6.10, live script) | PASS | 14 of 14 |
| `gates-live.mjs` | SKIPPED on Windows | Left macOS only: the daemon refuses `--secrets-file` on Windows (`a secrets file is refused here: its mode cannot be checked as 0600`), which the script needs. Ported then reverted. |
| Firefox, `extension/test/firefox.mjs` | SKIPPED | `skipped: win32 is not supported (Firefox on Windows reads a registry key, which this test does not write)`, exit 77. See "What the person would have to approve" below. |
| `ci\windows-uia-toolkits.ps1 wpf` | functional PASS, timing guard FAIL | 52 `ok`, `ALL [wpf] CHECKS PASSED` (checks took 16 s, dumps in `toolkit-dumps\wpf\`); then the R5.3 guard "cached at least 1.15x faster" failed at every size: 0.96x, 1.08x, 1.03x, 1.05x (CI runner: 1.37x to 1.64x). Calls are as on CI: 23 cached against 206 uncached. |
| `ci\windows-uia-toolkits.ps1 winui` | functional PASS, timing guard FAIL | 52 `ok`, `ALL [winui] CHECKS PASSED` (11 s). Guard failed at 100, 1,000 and 5,000 rows: 1.14x, 1.10x, 1.15x (300 rows: 1.15x, passed on rounding); CI 1.66x. Calls 21 against 180, as on CI. |
| `ci\windows-uia-test.ps1` (debug build, nothing else running) | PASS | exit 0, 36 `ok`, 0 `FAIL`, 277 s, `ALL WINDOWS CHECKS PASSED`. Cache benchmark (WinForms list fixture): 100 rows 1.46x, **300 rows 1.66x** (floor 1.6x; round 1: 1.54x and 1.57x), 1,000 rows 1.84x, 5,000 rows 1.97x; calls 32 against 634 / 1,034 / 2,434 / 10,434. The focus hand-back was refused by the foreground lock (`RestoreFailed`), as on a real desktop. Round 1's `the append did not steal focus` failure did not repeat. |

### windows-paths: what the new Windows-only scenario covers (80 checks)

`browser_upload_file` through the real extension and daemon, with `--upload-dirs` on the fixture folder, each refusal checked in the real page (nothing attached):
- Allowed, attaches `resume.txt` (7): drive letter and backslashes; forward slashes; lower-case drive letter; the whole path in capitals; a verbatim `\\?\C:\...` path; doubled separators and a `.` component; and `resume.txt::$DATA` (the same file, inside the folder: it attaches `resume.txt` and nothing else).
- `invalid_input` (9): `..` out of the folder, `..` that comes back in, a relative path, a rooted path with no drive, `C:resume.txt`, an empty string, a control character, a folder, the same file twice in two spellings.
- `policy_blocked` (13): UNC through the admin share (`\\localhost\C$\...`, `\\127.0.0.1\C$\...`, `//localhost/C$/...`), verbatim UNC, a device path `\\.\C:\...`, a named pipe, a volume GUID path, a file outside the folder, a folder that only shares the name prefix, a missing file outside (same answer as one that exists), key and environment files (`id_rsa`, `.env`), a junction (`mklink /J`) inside the folder that leads out.
- Refused, nothing attached, any code (5): an alternate data stream (`resume.txt:evil`), the reserved names `NUL`, `COM1` and `CON.txt`, a trailing dot and space after a file outside; and `not_found` (1) for a missing file inside the folder.
- `--upload-dirs` on the command line (10): refused: the drive root, `C:\Users`, the home folder, **`C:\Windows`, Program Files and a `\\localhost\C$\Users` share (these three started a daemon before the fix below)**, a relative folder, a missing folder, a file; accepted: forward slashes with a lower-case drive letter.
- Site policy with Windows file and URL forms (35): 18 forms refused and no tab goes there (`file:///C:/Windows/win.ini` in six spellings, `file://localhost/C:/...`, `file:///C|/...`, `file:C:\...`, `file://127.0.0.1/c$/...`, `\\localhost\c$\...`, `C:\Windows\win.ini`, `view-source:file:///...`, `javascript:`, `data:`, `chrome://version`, `about:version`, `blob:`); 12 backslash, userinfo, fragment, query, ideographic full stop and full-width digit tricks with `evil.test`, where whatever the policy answers no tab ever ended up on a host other than 127.0.0.1 or localhost (refused: `http://evil.test\@127.0.0.1:PORT/`, `http:\\evil.test\@...`, the fragment and query forms, `127.0.0.1.evil.test`, `127.0.0.1:PORT@evil.test`, the full-width digits and the full stop; allowed because Chrome itself reads the host as 127.0.0.1: `http://evil.test%5C@127.0.0.1:PORT/` and `http://127.0.0.1:PORT\@evil.test/`, where the fixture server saw the request for the path `/@evil.test/page`); 4 spellings of the allowed host (`LOCALHOST`, `localhost.`, a query with a drive path; `http:\\127.0.0.1:PORT\page` is refused as not a full URL). The fixture server never saw a request for a refused `file:` URL; the audit log still verified.

### Bugs found

1. **`--upload-dirs C:\Windows` (and Program Files, ProgramData, a share) was accepted on Windows.** `system_folder()` only knew Unix paths, and `\\localhost\C$\Users` names `C:\Users` without tripping the breadth check, which compares paths and not shares. Uploads from a share are refused per file anyway, so nothing leaked; the startup check was wrong. Fix, test first: branch `fix/upload-dirs-windows-system-folders` (red commit accb677, fix 6a50676, clippy 55b332a), draft PR.
2. **PR 43's `extension/** text eol=lf` rule made git treat the icons, store images and the signed `.xpi` files as text.** `git hash-object` of `icon-16.png` gave `92b46ed` filtered and `0188494` raw; a commit would have rewritten bytes inside them, the signed add-on included. `eol.mjs` now checks it (red 94e8adb) and `.gitattributes` marks them `binary` (fix fe3c7a1); pushed to PR 43's branch.
3. **The harness's own registry guard restored twice, and the second restore deleted what the first had put back** (a run restores from its cleanup and again from its `exit` handler, by when the backup folder is gone). Found by the pre-existing-key check in `cleanup-check.mjs`; red test and fix are in `test/windows-browser-e2e`.
4. **Chrome on Windows starts a native host through `cmd.exe /d /s /c "host.exe" ...`**, so a process list by command line shows two processes per host (the harness' quiet-link check counts the host by image name).
5. **Cache timing guards on a real desktop.** WPF and WinUI (guard 1.15x) fail at 0.96x to 1.15x on this desktop, against 1.37x to 1.66x on the CI runner, with the call counts equal to CI's. The per-call wall time here is about 250 ms of finding the app among the person's windows (`find=236 ms read=52 ms` in the trace), which is the same for cached and uncached reads and hides the saving. The `windows-uia-test.ps1` floor (1.6x at 300 rows) passed this time at 1.66x and failed in round 1 at 1.54x and 1.57x: it depends on what else is open. Not changed; a decision for the owner (loosen, or treat the wall-clock guards as CI-only on a person's own desktop).
6. **A stale registration that is not from this round:** `HKCU\Software\Mozilla\NativeMessagingHosts\dev.deskhand.engine` exists and points at `C:\Users\<user>\AppData\Local\Temp\dh-bro-install-15332\dev.deskhand.engine.json`, a folder that no longer exists. It is the kind of key the install tests wrote before PR 42 (a leftover, dated before this round); it was read (read-only) and **not touched**, because only the Chromium key was approved. It points nowhere, so a Firefox that has the deskhand add-on would fail to start the host. To remove it: `reg delete "HKCU\Software\Mozilla\NativeMessagingHosts\dev.deskhand.engine" /f`.
7. Test portability, unchanged from round 1: `package.mjs` skips on win32; `firefox-safety.mjs` needs symlinks and POSIX directory names.

### What the person would have to approve for Firefox on Windows

Firefox reads native-messaging hosts on Windows only from the registry (`HKCU\Software\Mozilla\NativeMessagingHosts\dev.deskhand.engine`, or HKLM), a key shared with the person's own Firefox: there is no profile folder, flag or environment variable that moves it. So the test cannot be isolated the way Chrome for Testing's Chromium key is. To run it: (1) approve writing and then removing that one key, with the same guard (`registryGuard` accepts any `HKCU\...\NativeMessagingHosts\dev.deskhand.engine`; the stale key in item 6 would be backed up and restored, or deleted first at the person's choice); (2) approve a portable Firefox ZIP or MSI extracted to a throwaway folder (never the installed Firefox, never the person's profile) and passed by path; (3) a Windows port of `firefox.mjs` and `firefox-home.mjs` (the Windows host plan, `.exe`, `taskkill`). None of this was done; no Firefox was downloaded on Windows.

### What was installed on Windows

- **.NET SDK 8.0.428** (with the .NET 8.0.34 runtimes: NETCore.App, AspNetCore.App, WindowsDesktop.App), **per user**, in `%LOCALAPPDATA%\Microsoft\dotnet` (714 MB), by Microsoft's `dotnet-install.ps1 -Channel 8.0 -NoPath`. `winget install Microsoft.DotNet.SDK.8` was tried first and stopped at a UAC consent prompt that cannot be answered from here (the installer is machine-wide); that attempt was cancelled and installed nothing. The version is the one the fixtures need: `net8.0-windows` (WPF) and `net8.0-windows10.0.19041.0` (WinUI). Nothing was added to PATH or the registry; the runs set `DOTNET_ROOT` and `PATH` for their own process only. The machine's own `dotnet` host (10.0.15 runtimes, no SDK) is unchanged.
- **NuGet packages** for the fixtures, in `%USERPROFILE%\.nuget\packages` (667 MB in all): `Microsoft.WindowsAppSDK` 1.6.250108002, `Microsoft.Windows.SDK.BuildTools` 10.0.26100.1742, `Microsoft.Web.WebView2`, `Microsoft.Windows.SDK.NET.Ref`, and the `win-x64` runtime packs of NETCore.App, AspNetCore.App and WindowsDesktop.App.
- Nothing else: Playwright's Chromium 161.0.8219.4 was already in `%LOCALAPPDATA%\ms-playwright` from round 1.

### What ran where

Real Windows desktop: the three `ci\windows-uia*` scripts and their fixtures (real UI Automation, real foreground lock). Headless, against fixtures on 127.0.0.1: every browser row (Chrome for Testing 161.0.8219.4 with a throwaway `--user-data-dir`, the extension loaded from a build in the work folder, the native host Chrome started, a private daemon, `deskhand mcp` over stdio). Nothing ran in a real, signed-in browser; the person's Chrome, Edge and Firefox were not started, and their registrations and profiles were not touched (the only key written was the Chromium one above). Nothing took the front.

## Live pass on Linux (WSL Ubuntu), 27 Dec 2026

`wsl --install -d Ubuntu --no-launch` (WSL 3.0.5.0, kernel 6.18.58.1, WSLg 1.0.79): no UAC prompt, no reboot. Ubuntu 26.04.1 LTS, 8 CPUs, 7.8 GB. As user `dh` (passwordless sudo, made for this), with `appendWindowsPath=false` so no Windows tool can be picked up. `apt`: build-essential, pkg-config, libssl-dev, curl, git, ca-certificates, xz-utils, bzip2, unzip, zip, python3; later (for the AT-SPI script) at-spi2-core, dbus-x11, xvfb, x11-utils, openbox, python3-gi, gir1.2-gtk-3.0, gir1.2-atspi-2.0, libatk-adaptor, tesseract-ocr. Node v22.24.0 from nodejs.org (tarball checked against its `SHASUMS256.txt`), rustc/cargo 1.101.0 from rustup (minimal profile). The repo was cloned into `~/deskhand-mcp` on the distro's own ext4 (not `/mnt/f`) and checked out at `test/windows-browser-e2e` (890d9aa); `cargo build -p deskhand-cli --locked -j 4`: 53 s.

| Item | Result | Command and raw numbers |
|---|---|---|
| Playwright Chromium | PASS | `npx --yes playwright@1.66.1 install --with-deps chromium`: Chrome for Testing 161.0.8219.4 (the same build as on Windows), 41 s |
| Browser e2e, `DESKHAND_REQUIRE_E2E=1 node extension/test/e2e/run.mjs` | **PASS, 104 of 104** on the second run; first run **103 of 104** | 11 scenarios (windows-paths skipped: win32 only), 323 tool calls, 93 s both times. The one failure, `wait-shadow: a selector that never matches times out as a report`, was `3843 ms for a 600 ms wait` against a bound of 3,000 ms; three reruns of the scenario alone passed (10 to 11 s), the next full run passed. A timing bound that a busy VM can miss, not a product failure. |
| `cleanup-check.mjs` | PASS | 7 of 7 |
| `registry-check.mjs` | SKIPPED (exit 77, Windows only) | |
| `firefox-safety.mjs` | PASS | all `ok` |
| `firefox.mjs` against Firefox 162.0.2 (release), `DESKHAND_REQUIRE_FIREFOX=1` | **PASS, 29 of 29** | 64 s. Tarball from `download.mozilla.org`, checked against `archive.mozilla.org/.../SHA512SUMS` (the checksum file itself is not GPG-verified here). Unpacked into `~/ff-release`; never installed. |
| `firefox.mjs` against Firefox 153.9.0esr | **PASS, 29 of 29** | 63 s, same checks on the ESR tarball |
| `firefox.mjs ... --xpi extension/signed/deskhand-firefox-0.13.2.xpi` (PR 47's branch `test/firefox-signed-xpi`, 48ffdb2), release and ESR | **PASS, 29 of 29** each | the published, signed add-on; the `.xpi` files are intact in a Linux checkout (86,728 bytes for 0.13.2) |
| `ci/linux-atspi-test.sh`, in `dbus-run-session -- xvfb-run -a` (a private bus and a private Xvfb with openbox; never WSLg) | **FAIL (37 ok, 1 FAIL), twice** | Read first: it kills only its own children and writes nothing outside the repo. The one failure is the R5.2 `focus_live` test, `front is None`: doctor says `[ok] focus watch: X11, but the active window cannot be read (no window manager that publishes _NET_ACTIVE_WINDOW ...)`. A probe in the same kind of session: openbox 3.6.1 (Ubuntu 26.04) lists `_NET_ACTIVE_WINDOW` as supported but never sets it for the GTK fixture's window, so the X side of the focus watch cannot see the front while AT-SPI can (`focus detection: active window belongs to deskhand-fixture`). CI runs Ubuntu 24.04. Not diagnosed further. Note the scratch session inherited WSLg's `XDG_RUNTIME_DIR` (`/mnt/wslg/runtime-dir`), which dbus warned is world-writable; a private runtime dir would have been cleaner. |

What ran where: a WSL2 VM, headless (Chrome for Testing and Firefox with throwaway profiles, Xvfb for the AT-SPI script), fixtures on 127.0.0.1. No WSLg window was opened, and nothing of the Windows desktop was touched from inside WSL.

## Live pass on Windows, round 3: `firefox.mjs` on Windows, 27 Dec 2026

First run of `extension/test/firefox.mjs` on Windows. Firefox on Windows finds a native-messaging host only through the registry, so the run needs the one key the owner approved for this: the default value of `HKCU\Software\Mozilla\NativeMessagingHosts\dev.deskhand.engine`, which already existed (the leftover pointing at `C:\Users\<user>\AppData\Local\Temp\dh-bro-install-15332\dev.deskhand.engine.json`, a folder that is gone). Code: PR 51 (`test/firefox-windows-registry`, head `0ed3b40`), stacked on PR 49 (`test/windows-browser-e2e`, which already contains 42, 43 and 48) and PR 47 (`--xpi`). Nothing had merged since round 2 (`main` still `2da07b0`).

**This is headless Firefox with a throwaway `--profile` and `--no-remote`, started by the test, against fixtures on 127.0.0.1. It is not the owner's signed-in browser, their profiles or their installed Firefox, none of which was started or opened (no `firefox` or `zen` process of theirs was running, and none was started).**

| Item | Result | Command and raw numbers |
|---|---|---|
| Portable Firefox, release | downloaded and unpacked, not installed | `Firefox Setup 162.0.2.exe` from `archive.mozilla.org/pub/firefox/releases/162.0.2/win64/en-US/` (97,443,160 bytes), SHA-512 `c6c45593...bdbc` equal to the line in the release's `SHA512SUMS` (the checksum file itself is not GPG-verified). Mozilla publishes no Windows zip, so the installer was **not run**: `tar.exe -xf` (Windows' bsdtar reads the 7z payload; no 7-Zip needed) gave `core\firefox.exe`, file version 162.0.2 |
| Portable Firefox, ESR | same | `Firefox Setup 153.9.0esr.exe` (90,174,512 bytes), SHA-512 `e3c23b35...e18a` equal to `SHA512SUMS`, extracted the same way, 153.9.0 |
| Unit checks for the Windows plan, `node extension/test/firefox-windows.mjs` | **PASS, 71 of 71** (also on Linux Node 22.24 in WSL, as part of `firefox-safety.mjs`: 118 `ok`, exit 0) | an in-memory `reg`; four mutations of the code (no parking after the install, a restore that never imports, a loosened key check, an unchecked backup import) are each caught |
| `firefox-cleanup-check.mjs`, on the real key | **PASS, 11 of 11** | a start that fails after the key is armed (`node.exe` as the "browser") leaves the key byte for byte as it was; a run killed with `taskkill /F` while armed leaves the key pointing into its own work directory (shown), and the next run says `recovered after a killed earlier run`, writes nothing before that, and the key is identical again and the dead folder gone |
| `firefox.mjs` on Firefox 162.0.2 (release), plain | **PASS, 29 of 29** | `node extension/test/firefox.mjs <portable>\core\firefox.exe` with `DESKHAND_BIN` = the debug build, `DESKHAND_REQUIRE_FIREFOX=1`; 66 s; 4 of the 29 confirm a Chrome-only feature is refused as `unsupported` |
| same, release, `--xpi extension/signed/deskhand-firefox-0.13.2.xpi` | **PASS, 29 of 29** | 65 s. The package is Mozilla-signed (`META-INF/mozilla.rsa`, `cose.sig`), 86,728 bytes (the same size as on Linux: git on Windows did not rewrite it), id `deskhand-bridge@deskhand.dev`, version 0.13.2; the run prints `extension: the signed package ...` and does not build from source |
| ESR 153.9.0esr, plain | **PASS, 29 of 29** | 68 s |
| ESR 153.9.0esr, `--xpi` | **PASS, 29 of 29** | 69 s |

The four runs above were each done twice: once on `da3ba96` and once on the final `0ed3b40` (which only adds two log lines), 29 of 29 every time.

**The registry, proved with `reg query` and `reg export` from outside the test, after every run (and after the cleanup check):** the default value was exactly the original (`...\dh-bro-install-15332\dev.deskhand.engine.json`), `reg export` of the key had the same SHA-256 as the export taken before anything ran (`22387475...4A81`, also the file the owner asked for, `mozilla-key-backup.reg`), `HKCU\Software\Chromium|Google\Chrome|Microsoft\Edge\NativeMessagingHosts\dev.deskhand.engine` were all absent, no `dhff-` folder was left in `%TEMP%` and no process was left from the portable Firefox folders or a work directory. The `HKCU\Software\Mozilla\NativeMessagingHosts` subtree is byte-identical to its baseline export. In each run the test's own value was in the key for 64.0, 64.0, 66.2 and 67.7 s (printed by the run: from just before the browser is started to after it is stopped). Between the install, which writes the key itself on Windows, and the browser start, the key is put straight back and stays as the owner had it. **While a run is going a Firefox the owner starts would see this run's key: run it when no everyday Firefox or Zen is open, one run at a time.**

**What the Windows differences turned out to be:** the native host is started by Firefox through the registry key (the check `the browser started this test's own native host` passes with the host in the work folder, so Firefox read the manifest this run wrote and not the old leftover); the bridge and daemon sockets are AF_UNIX files in the work folder (`stat` cannot see one on Windows, so readiness is the daemon's `browser bridge listening` line), not named pipes; no CRLF problem in the native-messaging framing, the MCP stdio or the BiDi sockets (the host speaks length-prefixed binary and passed all 29); the CRLF seen were `firefox.exe --version` (`\r\n`), `reg` output and `.reg` files (UTF-16LE, CRLF), all handled. Unix-only code in `firefox.mjs` that had to change: `sh` for the extension build (Git for Windows' `sh`), `pgrep`, `SIGSTOP`/`SIGKILL` on the host, `process.kill(-pid)` for the browser, `target/debug/deskhand` without `.exe`, `/tmp`.

**What Firefox itself writes, not the test:** every launch of a Firefox on Windows adds bookkeeping under `HKCU\Software\Mozilla\Firefox`, keyed by the install path. Compared with an export taken before my first launch, after about ten launches of the two portable copies (release and ESR): 0 lines removed, 44 added, in five keys, all under `Mozilla\Firefox\`: `Default Browser Agent`, `DllPrefetchExperiment`, `PreXULSkeletonUISettings`, `Installer\D909C170601E25FE` and `Installer\DCE90003968FC1C5`, as values named `<scratch>\ff\x-release\core...` and `<scratch>\ff\x-esr\core...` (`AppLastRunTime`, `Launcher`, `Browser`, `Image`, `Blocklist`, `Telemetry`, ...). They are harmless but they are the owner's registry, so they were **not** deleted (the approval covers one key only); removing those two path-keyed sets of values and the two `Installer\...` keys is the owner's decision. Starting any portable Firefox does this; it is not avoidable from the test.

### Gaps and things not done

- `firefox-safety.mjs` still cannot run on Windows (it needs symlinks, which need Developer Mode or elevation here, and POSIX directory names): its first two checks `FAIL` on Windows on path separators, then it stops at `symlinkSync` with `EPERM`. Unchanged; PR 51 puts the Windows checks in `firefox-windows.mjs`, which runs everywhere.
- Not run: Zen, a real signed-in browser, HKLM, an installed Firefox, a headed (non-headless) run, a second run in parallel (it would fight over the one key; not supported).
- `deskhand browser install --browser firefox` always writes the registry value on Windows, even with `--dir` (there is no flag to skip it), which is why the test parks the key at once and arms it later.

Cleanup done: the downloaded installers and extracted copies stay in the scratch folder (outside the repos) for later runs; nothing was installed; no scheduled task, service or file association was made.

## A long form from one read, 30 Dec 2026 (macOS, headless Chrome for Testing 160.0.8195.19, throwaway profile)

- Command: `cargo build -p deskhand-cli && node extension/test/e2e/run.mjs --only long-form`. The page (`extension/test/e2e/fixtures/long-form.html`) is made up and has the habits of the forms that failed: searchable dropdowns that open as the mouse button goes down and wait for a focus event, status lines written above the control, lists fetched after a pause, two dropdowns called "Country", a phone picker that shows "+ 1", a multi-select with remove buttons, curly apostrophes, two "Attach" buttons over hidden file inputs, and a form that is drawn again at every choice.
- One `browser_form_snapshot` and one `read_tree`, then 11 dropdowns, 3 texts and 2 files by the names they gave: 0 errors in a background tab (`document.visibilityState` is `hidden` throughout the dropdowns) and 0 in a visible one, every field holding exactly what was asked for and nothing submitted. The same scenario on 0.13.6 (commit 6a313be): 14 of 16 calls failed in the background tab and 13 in the visible one.
- The same by hand against the real `react-select` 5 with React 18, in a page kept outside the repository, in a background tab: 9 of 9 dropdowns from one read (an async one after its ambiguous label was refused once, by design).
- Not run: a real Greenhouse or Workday page, the owner's Chrome, Firefox or Zen, Linux and Windows (the CI job `browser-e2e` runs every scenario on Linux and macOS; it had not run on this change when this was written).

## Window states on macOS, 30 December 2026

Every native tool against a window in every state a person leaves one in. macOS 27.3.1, one display (1512x982), the person away. **Fixture only:** a throwaway AppKit app (`crates/platform-macos/tests/fixture/Fixture.swift`: buttons, checkbox, text field, long text area, canvas, pop-up, sheet) that writes a line for every event that reaches it, so a cell below is what the app received and not what the tool said. A second copy of it was the cover. Nothing of the person's was read or acted on.

Before is `6a313be` (0.13.6), after is this change. `ok` = arrived and took effect; `refused` = nothing sent, with the reason; `wrong` = answered with another window's picture; `none` = sent, no effect.

| Tool | Behind another app | Covered whole | Another Space | Full screen, another app in front | In front | Minimized | App hidden |
|---|---|---|---|---|---|---|---|
| `list_windows`, `read_tree` | ok, ok | ok, ok | ok (1), ok | ok, ok | ok, ok | ok, ok | ok, ok |
| `press`, `set_value` | ok, ok | ok, ok | ok (1), ok | ok, ok | ok, ok | ok, ok | ok, ok |
| `type_text`, `press_key` (plain key) | ok, ok | ok, ok | ok, ok | ok, ok | ok, ok | refused, refused (2) | ok, ok |
| `press_key` `cmd+a` | refused, **ok** | refused, **ok** | refused, **ok** | refused, **ok** | ok, ok | refused, none (3) | refused, none (3) |
| `click_at` an element | refused, **ok** | refused, **ok** | refused, **ok** | refused, **ok** | refused (4), **ok** | refused, **ok** (5) | refused, **ok** (5) |
| `click_at` a point; double; right; `drag` | refused, **ok** | refused, **ok** | refused, **ok** | refused, **ok** | refused (4), **ok** | refused, refused (6) | refused, refused (6) |
| `scroll` at a point | refused, **ok** | refused, **ok** | refused, **ok** | refused, **ok** | refused (4), **ok** | refused, **ok** (5) | refused, **ok** (5) |
| `scroll` an element by lines | ok, ok | ok, ok | ok, ok | ok, ok | ok, ok | ok, ok | ok, ok |
| `hover` | refused, none (7) | refused, none (7) | refused, none (7) | refused, none (7) | refused (4), none (7) | refused, refused | refused, refused |
| `screenshot`, `zoom`, `ocr` | ok, ok | ok, ok | wrong, **ok** | ok, ok | ok, ok | wrong, **ok** | wrong, **ok** |

Each cell is before, after. In every cell, before and after, the front app and the cursor were the same afterwards, and the cover received nothing. The covered column was also run after the change with controls that ignore the first click on an inactive window: the same results.

1. Before, only for a window that accessibility already knew (this fixture's one main window). An app whose windows were opened on another Space had none in `list_windows`.
2. Keys go to a key window, and an app with only minimized windows has none. The answer says so; `set_value` and `append_text` work.
3. The chord is delivered and the app does nothing with it. The answer says it may have been ignored.
4. A full-screen overlay window of the Screenshot app was open on this Mac, and counted as covering every point. On a Mac without one, the old build clicks a window that is in front.
5. Through accessibility (a press, the scroll bars), which the answer says.
6. `conflict`: such a window takes no mouse events. The old Swift engine moved it to a virtual display for this; that was not brought back.
7. The event is posted, but AppKit hover is drawn from tracking areas, which follow the real cursor. It worked only in a full-screen window in front.

| While the task runs | Before | After |
|---|---|---|
| App hung (`SIGSTOP`): click, key, scroll, press, read, list | `press` and `read_tree` 18 s, `list_windows` 8 s and "no windows" | `unavailable` in about 2 s each; nothing arrives when it wakes, and it works again then |
| Window moved or resized between read and act, click by id | refused | ok; a point from before the move that is now outside is refused |
| Sheet open, click its button | refused | ok |
| Pop-up menu opened by click, item clicked by id (also on another Space) | refused | ok |
| Window closed | refused; `list_windows` says none | the same |
| Window reopened; app quit; app started again | refused; refused; refused | ok; refused; ok |
| Three windows, click by id in each; a point where they overlap | refused | ok; the topmost gets it |
| Window flipped front and back while six clicks run | refused | six of six arrive |
| App that comes forward when it is pressed | not run | the front stays with, or goes back to, the person's app |

**Chromium** (Chrome for Testing 146 with a throwaway profile, page events logged): click, right, double, drag and scroll arrive in the background. On another Space all but the wheel do; that scroll is reported as not verified.

**How to run it again:** `cargo test -p deskhand-platform-macos --test window_states -- --ignored --test-threads=1` (add `DESKHAND_LIVE_FRONT=1` for the states that take the front for some seconds). Needs Accessibility, Screen Recording and `swiftc`; it builds the fixture in `$TMPDIR/deskhand-fixture`.

**A window on another Space that nothing has read yet** (listed as `w<number>`): closing it, and a click at a point only it has, are refused; after `manage_window` `raise` both work, and the app in front stays. With `--risky deny` such a click is refused by the gate.

**Through a daemon:** the matrix was run in-process (`deskhand mcp`). A click, a scroll, `cmd+a` and `list_windows` on the covered fixture were also run through a daemon on its own socket, with the same results.

**Fallback:** with `DESKHAND_PRIVATE_API=off` the fixture behind another app gave the "before" results: every pointer tool and `cmd+a` answered `foreground_required`, nothing was sent, and the rest worked.

**Not run:** a second display (there was none), a window covered only in part as a state of its own (the same path as covered), Safari, TextEdit, Calculator or any other real app, an Electron app, another macOS version.

### Real apps in the background (30 Dec 2026, macOS 27.3)

Calculator and TextEdit, opened with `open -g`, driven through `deskhand mcp --start-daemon` on a private socket with Finder in front the whole time. After every step the front app and the real cursor were read: neither ever changed.

| State | What was done | Result |
|---|---|---|
| behind | five `click_at` on Calculator's buttons; `cmd+a`, `type_text`, `cmd+z` in TextEdit | 7 x 8 = 56; text replaced, then back |
| covered (Calculator moved over TextEdit) | double-click, typing, a drag that selects, a wheel at a point, `cmd+a`, `cmd+z` in TextEdit | all took effect |
| minimized, restored, hidden, shown again | a different sum in each | 72, 42, 63, 32, all right |

Not tried here: another Space and a second display with real apps, Safari, an Electron app.

## Browser tabs under window states and link loss, macOS, 30 December 2026

Chrome for Testing 160.0.8195.19 with throwaway profiles and an own daemon, socket and audit log, on macOS 27.3. "Before" is 0.13.6 (`6a313be`) driven by the same scenarios. In each window state: open tab, navigate, read, read_tree, press, fill, select option, press key, screenshot, form snapshot, `wait_for_selector` (met and timed out), content drawn in `requestAnimationFrame` ("frame"), content drawn by an `IntersectionObserver` ("lazy").

`cargo build -p deskhand-cli && node extension/test/e2e/run.mjs --headed --only window-states` (29 of 29; with `DESKHAND_E2E_DEBUGGER=1`, the debugger switch on for the whole matrix, 29 of 29). It opens windows, in the background. "Said" means that it cannot be done in that state and the answer says so.

| State | Before | After, debugger off | After, debugger on |
| --- | --- | --- | --- |
| tab in the background | frame and lazy never came | all work | all work |
| tab in front; torn off into its own window | all work | all work | all work |
| window minimized (tab behind, tab in front, during a call) | no screenshot, frame or lazy | screenshot, frame and lazy: said; the rest works | all work |
| covered by another app | frame and lazy never came | screenshot, frame and lazy: said; the rest works | all work |
| app hidden | no screenshot, frame or lazy | screenshot: said; the rest works | all work |
| fullscreen, another Space in front | frame and lazy never came | all work | all work |
| hidden past the browser's grace | no screenshot, frame or lazy | all work | all work |
| the person switches tabs | no screenshot, frame or lazy | frame and lazy: said; the rest works | all work |
| moved to another window, out of the group, group collapsed, tabs dragged, several windows | no screenshot, frame or lazy | all work | all work |
| discarded | nearly nothing worked | all work (loaded again; what was typed is gone) | all work |
| frozen, crashed | nearly nothing worked; the person's page was read instead | all work | all work |
| the person closes the window | the person's page was read instead | said; a new tab works | the same |
| no window open | `unavailable` | said after 14 s; works once there is a window | the same |
| only an incognito window | not run | a tab opens in a new ordinary window | the same |
| `target=_blank` | not run | the new tab is the agent's | the same |
| popup by `window.open` | not run | the browser blocks it | the browser blocks it |
| `alert`, `beforeunload` | not run | nothing hangs | the dialog is named at once and can be answered |
| browser quit and started again (lease on, last session restored) | not run | the tab is the agent's again; a call made meanwhile waited 1 s | not run with the lease on |

`node extension/test/e2e/run.mjs --only link-loss` (15 of 15; the whole headless suite 130 of 130). First call afterwards:

| Link loss | Before | After |
| --- | --- | --- |
| native host killed (then read, tab list, select, press) | `unavailable` or `not_found` in about 0.1 s | works after 0.05 to 0.5 s, a press runs once |
| native host killed five times in a row | `unavailable` | works after 0.15 s |
| daemon killed mid-form; away for 20 s; ended by SIGTERM | `not_found` in about 0.1 s | same tab, text still there, after 0.6 s; 0.2 s; 3.9 s |
| service worker stopped | `unavailable` | works after 5.5 s |
| extension reloaded | aimed at the person's page (`policy_blocked`) | works after 0.06 s |
| everything stopped for 50 s (SIGSTOP) | aimed at the person's page (`policy_blocked`) | works after 0.06 s |
| two agents, daemon killed | the tab was not given back | each its own, and neither can take the other's |
| a new client process | not run | given nothing; the kept tab is taken over by choosing it |

Firefox 162.0.2 (a downloaded copy, throwaway profile, headless): `node extension/test/firefox.mjs <binary>`, 29 of 29.

Mutation checks (the rule broken, a test seen to fail, the rule put back): the owner of a tab ignored by the daemon; one hash for every client; the 120 s reserve removed, and kept for a session seen to end; the ping before a call removed; `replaced` not sent; the owner ignored in the extension's `reclaim`; a tab restored from disk whatever its address; a child tab adopted whatever its address; the retry reset always, and never; the extra alarms never set, and never cleared.

Not run: a real sleep of the machine (only the 50 s stop above and a fake clock), Memory Saver itself (`tabs.discard` and a freeze over DevTools instead), Chrome and Edge as people have them, headed windows on Windows and Linux, window states in Firefox. `gates-live.mjs` (12 of 14) and `viewer.mjs` fail in the same way on 0.13.6.
