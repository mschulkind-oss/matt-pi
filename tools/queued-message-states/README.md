# queued-message-states

Product checks for the Pi fork's queued-message state machine: immediate promotion,
steering, follow-up, asides, drain-on-settle, and the visible queued-message journal.

These checks exercise the Pi fork source in `forks/pi` and the product extensions directly,
without relying on external harness code.

Run: `node --test tools/queued-message-states/*.test.mjs`
