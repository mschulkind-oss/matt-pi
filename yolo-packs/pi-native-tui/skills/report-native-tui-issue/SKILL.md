---
name: report-native-tui-issue
description: Collect bounded pi-native-tui debug/perf logs, terminal dimensions, and reproduction context and file a Flapboard bug ticket to project:matt-pi. Use when reporting a pi-native-tui UI glitch, missing content, picker/scroll issue, RPC error, or slow frame.
---

# Report a `pi-native-tui` Issue

Use this skill when the user (or another agent) hits a bug, visual glitch, RPC failure, or frame stall in `pi-native-tui` and wants to report it to `project:matt-pi`.

## 1. Locate the default rotating logs

`pi-native-tui` enables bounded rotating JSONL logging **by default** under `${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/logs/` (capped at 2 MiB + 1 `.1` backup = 4 MiB max per log):

- **Event / RPC / stderr log:** `native-tui.jsonl` (override with `PI_NATIVE_TUI_LOG=<path>`, disable with `=off`)
- **Frame perf log:** `native-tui-perf.jsonl` (logs slow frames `>= 16ms` + 100-frame summaries by default; set `PI_NATIVE_TUI_PERF_VERBOSE=1` to record every frame; override with `PI_NATIVE_TUI_PERF_LOG=<path>`)

Inspect the recent entries (redact any secrets or unrelated prompts before filing):

```sh
LOG_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/logs"
ls -lh "$LOG_DIR"/native-tui*.jsonl* 2>/dev/null
tail -n 60 "$LOG_DIR/native-tui.jsonl" 2>/dev/null
tail -n 30 "$LOG_DIR/native-tui-perf.jsonl" 2>/dev/null
```

## 2. Capture environment & reproduction context

Collect:
- Terminal size (`tput cols`, `tput lines`), `$TERM`, `$COLORTERM`
- Binary path and mtime (`which pi-native-tui`, `ls -la $(readlink -f $(which pi-native-tui))`)
- Exact user action (e.g., `/resume` selection, `/model` search, scrolling, resize, tool card)
- Observed vs. expected behavior (include any `rpc_call_error`, `rpc_stderr`, `slow_frame`, or `success: false` entries from the logs)
- If a screenshot is available, summarize what is visibly wrong (clipping, blank area, wrapping, misaligned border, stale highlight)

## 3. Search Flapboard first, then file to `project:matt-pi`

Deduplicate against existing tickets before filing:

```sh
flapboard search "native-tui" --project matt-pi
```

File a new bug (attribute with your `--as project:<repo>/agent`):

```sh
flapboard file --project matt-pi \
  --kind bug \
  --priority normal \
  --slug "<3-5-word-kebab-slug>" \
  --as "project:<your-repo>/agent" \
  --title "pi-native-tui: <concise symptom>" \
  --body "<repro steps, terminal size, relevant redacted log excerpts from native-tui.jsonl / native-tui-perf.jsonl>"
```

## Rules
- Never paste raw secrets, tokens, or full private session transcripts into Flapboard; include only the relevant redacted log lines and reproduction steps.
- If you are already inside the `matt-pi` workspace, fix the bug directly (and verify with `node tools/native-tui-qa.mjs`) instead of self-filing a Flapboard ticket.
