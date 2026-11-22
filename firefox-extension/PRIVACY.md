# Deskhand Zen Capture privacy notice

Deskhand Zen Capture reads the active tab's visible page, title, and URL only when
the locally installed Deskhand native helper requests a screenshot. It sends that
information over Firefox native messaging to the helper running on the same
computer so the user's active T3 Code session can inspect the page.

The extension does not send data directly to Mozilla, Deskhand, advertisers, or
any other remote service. It does not retain browsing data after the current
request. The local native helper and the T3 Code session control any later use
of the screenshot.

The extension periodically inspects tabs only to remove stale Deskhand activity
indicators. That cleanup is performed locally and does not transmit page data.
