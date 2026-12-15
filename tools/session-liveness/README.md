# session-liveness

Product checks for Pi fork session liveness: tool-call watchdog warnings, bounded stuck-operation
abandonment on shutdown/new-session, and the idle/settle boundary that prevents false completion.

These checks exercise the Pi fork source in `forks/pi` and the product extensions directly,
without relying on external harness code.

Run: `node --test tools/session-liveness/*.test.mjs`
