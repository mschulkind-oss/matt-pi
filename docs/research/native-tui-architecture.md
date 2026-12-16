---
title: "Native TUI acceleration and UI/agent split options for Pi"
date: 2026-12-16
status: complete
tags: [pi, tui, rust, zig, performance, architecture, research]
summary: "Why Node/TS coding-agent TUIs stall under load, what OpenTUI, opentui_rust, Codex CLI (Ratatui), Claude Code, and pi-rs/Omegon do differently, and the three viable paths for matt-pi: Rust napi-rs cell-buffer glue-in, UI/agent event-loop split, or full native TUI frontend."
---

# Native TUI acceleration and UI/agent split options for Pi

**Date:** 2026-12-16

## 1. Why Pi's TUI keeps stalling

Live CPU profiles (`MATT-PI-2`, `MATT-PI-3`) point to **two distinct failure classes** — and conflating them leads to picking the wrong native rewrite:

1. **Main-thread contention (architectural):** One Node.js event loop handles keyboard input, scrolling, layout, terminal writes, LLM SSE/JSON parsing, session JSONL projection, GC pauses, and every extension's timers, filesystem calls, and subprocess spawns. Even a zero-millisecond renderer still freezes if an extension runs synchronous I/O, spawns a subprocess, or triggers a 150ms GC pause on the same thread.
2. **String-based rendering & JS Unicode/ANSI math (computational):** `pi-tui` represents every component's output as `string[]` with embedded ANSI escape codes, then re-scans ANSI sequences and grapheme cluster widths (`visibleWidth`, `clusterWidth`, `isImageLine`, `paintBox`, `writeUtf8String`) in JavaScript on every frame. In PID 125 (`MATT-PI-3`), those paint/width/write primitives accounted for 34+ self samples even in a 31s capture.

A native rendering library alone fixes #2, **not** #1. Isolating the UI event loop from the agent/extension runtime fixes #1, **not** #2. Getting rock-solid 60 FPS under heavy autonomous sessions requires understanding which class dominates *after* our O(1) invalidation fixes (`22fdda807`, `6792238e4`) are measured.

## 2. Prior art in terminal coding agents

| Project | Stack | Core rendering & threading model | Key takeaway for `matt-pi` |
| :--- | :--- | :--- | :--- |
| **OpenCode / OpenTUI** (`sst/opentui`, `anomalyco/opentui`) | TypeScript API + **Zig native core** via FFI | Double-buffered cell grid + RLE ANSI diffing + grapheme width in Zig; TS owns component/app logic. Achieves sub-millisecond frame diffing and 60+ FPS. | Proves you can **glue a native cell-buffer renderer into a TS host** without rewriting the app or extension ecosystem. |
| **`opentui_rust`** (`Dicklesworthstone/opentui_rust`) | **Rust** port of OpenTUI (MIT) | Double-buffered cell composition, scissor clipping, grapheme/width handling, zero-allocation hot-path ANSI diffing, synchronized output (`\x1b[?2026h`). | Directly embeddable in Node.js via **`napi-rs`** (no Bun-only `bun:ffi` dependency). |
| **Codex CLI** (`openai/codex`) | **Rust** (`Ratatui` + `Crossterm`) | Native Rust immediate-mode double-buffer cell diffing; sub-millisecond frames; agent work runs on async Tokio tasks off the UI loop. | Shows the ceiling: native cell diffing + off-UI-thread agent work eliminates both #1 and #2. |
| **Claude Code** | Node.js / custom Ink-derived screen buffer | React reconciliation over full-screen layout; hit persistent keystroke-lag issues (`anthropics/claude-code#31194`) when full-screen React trees conflicted with typing responsiveness. | Confirms that **typing and scrolling must never share a heavy full-screen tree walk** in JS. |
| **Omegon / `pi-rs` / TUI Protocol** | **Rust** (`pi-rs`) or **Node bridge -> Rust TUI** over NDJSON RPC | Separates agent execution from presentation via Pi's NDJSON/stdio RPC. Notes the key constraint: `ctx.ui.setFooter()` / `setWidget()` / `custom()` take live TS `Component` objects, which Rust cannot invoke directly without a declarative widget protocol. | Shows the exact seam and migration cost for a Rust frontend on top of Pi. |

## 3. Three concrete architectural paths for `matt-pi`

### Path 1 — Drop-in Rust `napi-rs` rendering accelerator inside `pi-tui` ("Glue-in speedup")

Replace `pi-tui`'s hottest pure-compute primitives with a small Rust crate compiled via `napi-rs`:
- `visibleWidth` / `clusterWidth` / `truncateToWidth` / ANSI-aware line wrapping (`unicode-width` + `unicode-segmentation` in Rust).
- Double-buffered cell grid (`paintBox`, `isImageLine`, scissor clipping, minimal cell-level ANSI diff emission with synchronized output — either custom or wrapping `opentui_rust`).

- **Blast radius:** Low. Zero changes to Pi's TypeScript extension API (`setFooter`, `setWidget`, `custom`, `Container`, `RoutineToolTranscript`).
- **Expected gain:** 10–30x speedup on paint, width calculation, wrapping, and terminal diff emission; eliminates JS string-diff GC pressure.
- **What it does NOT fix:** Synchronous extension I/O, slow `buildSessionProjection`, or GC pauses from the agent loop blocking the Node main thread.

### Path 2 — Event-loop split: Dedicated UI thread/process + isolated Agent/Extension runtime

Separate **input + scrolling + frame painting** from **LLM streaming + session JSONL + tool/extension I/O**:
- **Variant 2A (Node `worker_threads` split):** Keep the entire product in Node/TS, but move `TuiAltScreen` + `Editor` + `ScrollView` + viewport rendering onto a dedicated UI thread (or move `AgentSession` + LLM streaming + `SessionManager` + background extension polls onto a worker thread) communicating via structured messages / `SharedArrayBuffer`.
- **Variant 2B (Rust TUI frontend over Pi RPC):** Run a native Rust TUI (`Ratatui` or `opentui_rust`) as the foreground terminal owner talking to Pi's existing NDJSON RPC backend. Existing TS extensions that draw custom UI (`footer`, `fleet-status`, `background-tasks`, `tillr-status`) emit declarative lines/segments over RPC rather than synchronous JS `Component` objects.

- **Blast radius:** Medium (2A) to High (2B, requires declarative widget/footer protocol for extensions).
- **Expected gain:** **Guarantees 60–120 FPS typing and scrolling even during 300ms agent/extension/GC stalls**, because the UI loop is physically isolated.

### Path 3 — Staged Hybrid (Recommended)

1. **Measure post-`22fdda807`/`6792238e4` baseline first** using the self-profiling harness (`docs/design/self-profiling-harness.md`) so we see the *actual* remaining split between paint CPU vs. main-thread blocking.
2. **Glue in Rust `napi-rs` cell-buffer & ANSI/width engine (Path 1)** if paint/width/diff (`paintBox`, `visibleWidth`, `clusterWidth`, `isImageLine`) remains >15% of frame time or drives GC churn — zero extension breakage, immediate sub-ms paint.
3. **Split the UI loop (Path 2A or 2B)** if main-thread blocking from agent/extension/GC work still causes p99 frame times > 33.3ms (30 FPS) or any stall >= 150ms.

## 4. Measured Parallel Spike Results (2026-12-16)

Four isolated spikes ran in parallel against a common 500-message transcript + 20-subagent fleet + 60Hz streaming/typing/scrolling workload to ground the trade-offs in real numbers:

| Spike | What it measured | Frame Latency (p50 / p95 / p99) | Under 4×250ms Agent/Extension Stalls | Key Finding |
| :--- | :--- | :---: | :---: | :--- |
| **Spike 0 — Baseline Self-Profiler** (`22fdda807` + `6792238e4`, quiet loop) | 500-msg typing/scroll, 20-subagent fleet, 60Hz stream, 2s idle | Typing: `0.09 / 1.20 / 2.47ms`<br>Scroll: `0.05 / 0.10 / 1.26ms`<br>Fleet: `0.11 / 0.55 / 1.79ms`<br>Stream: `0.17 / 0.92 / 4.15ms` | *(quiet loop — no injected stalls)* | Pure TS steady-state `doRender()` is **already well under 60 FPS (16.6ms)** with `0` idle wakeups and `0` warm FS calls; chaos matrix caught 3 real scroll-jump bugs (now fixed, 12/12 PASS). |
| **Spike 1 — Compiled Native C N-API `.node`** (exact `napi-rs` seam) | 200×50 ANSI/Unicode frames, 500-frame bursts | `visibleWidth`: **10–30× faster** (260× less heap)<br>`truncateToWidth`: **8.5–21.5× faster**<br>Full `diffFrame`: **2.75–4.31× faster** (480× less heap) | *(still single-thread)* | Big GC/width win, but passing full `prevLines`/`nextLines` arrays across N-API on sparse edits pays ~200–350ns/line UTF-8 marshaling vs ~1ns JS `===`; only wins if persistent cell grid lives in native memory. |
| **Spike 2 — Node `worker_threads` UI/Agent Split** | 60Hz typing + scroll while agent injects 4×250ms sync stalls | Single-thread: `250.68ms p99` (6 stalls, 82 dropped ticks)<br>**Worker-split: `18.36ms p99` (0 stalls, 0 jank)**, `0.047ms` `MessagePort` | **0 stalls, 0 jank** *(1 repeat run saw a 46.6ms UI V8 GC spike)* | **Directly explains Spike 0 vs. live stalls:** even a 1ms renderer freezes for 250ms when sharing an event loop with blocking work; splitting the loop eliminates stalls while staying 100% TypeScript. |
| **Spike 3 — Out-of-Process Native Go TUI over NDJSON RPC** | 500-msg scrollback + editor + 2-row footer + 20-row fleet @ 60Hz | **`0.092ms` p50 / `0.270ms` p95** (`66B` steady ANSI diff) | **0 stalls >50ms** (60 frames & 29 keys typed during 4×250ms Node freezes), **229/229 scroll checks 0 drift** | Highest speed & GC-isolation ceiling, but requires a hybrid declarative + remote-overlay protocol for interactive TS widgets (`pi-subagents`, `pi-background-tasks`, `ctx.ui.custom()`). |

**Takeaway:** Spike 0's `~1.2ms` p95 only measured a quiet, synthetic lab slice (small `Text` nodes, small heap, no concurrent blocking work) — it does **not** mean single-threaded TS is fast enough in real 8-hour sessions with 700 MB V8 heaps, huge tool outputs, and concurrent extensions. Real-world stalls come from sharing one Node.js thread and V8 GC heap across the UI, agent loop, and every extension (Spike 2: `250.7ms` single-thread vs. `0` stalls split; Spike 3: `0.27ms` p95 with zero V8 GC on the UI process). **Structural UI isolation — ideally an out-of-process native Rust/Go TUI over Pi RPC (Spike 3), or at minimum a `worker_threads` split (Spike 2) — is required** rather than a standalone N-API paint swap (Spike 1) or endless JS component micro-fixes.

## 5. Open considerations for packaging

- Any `napi-rs` Rust crate or Rust TUI binary must build cleanly inside `yolo-jail` (`podman-self`) and fit `matt-pi`'s pack/build workflow (similar to how `yolo-packs/pi-profiler/src` already compiles a Go binary via `npm run build:profiler`).
- Keeping a pure-TS fallback behind the `pi-tui` seam ensures tests and unsupported platforms continue to work if the native addon is absent.
