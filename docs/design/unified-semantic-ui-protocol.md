---
title: "Unified Semantic UI Protocol, Classic Pi Renderer, and Native TUI Consolidation"
date: 2026-12-19
status: draft
stage: DESIGN
next: "Complete the full architecture, semantic primitive schema, code-deletion inventory, pi-native-tui adaptation plan, and open questions for owner review."
tags: [pi, tui, native-tui, rpc, semantic-ui, consolidation, architecture]
summary: "Design a unified semantic UI protocol and Neovim-inspired RPC contract shared by classic Pi (pi-tui) and pi-native-tui (Go), eliminating dual-target ANSI boilerplate in extensions while keeping full ANSI fallbacks and reusing all existing visual/parity test suites."
vantage:
  status-chip: true
---

# Unified Semantic UI Protocol, Classic Pi Renderer, and Native TUI Consolidation

**Status:** 2026-12-19. Design seed created from [split-ui-prior-art.md](../research/split-ui-prior-art.md). Pending full design authoring and owner rulings.

## Problem

Today, [`ctx.ui.setSemanticSurface`](../../extensions/footer.ts) is only rendered by [`pi-native-tui`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go) over `--mode rpc`, while classic `pi-tui` in [`forks/pi`](../../forks/pi) does not consume `SemanticNode` primitives. As a result:

1. **Dual-target extension duplication:** First-party and forked extensions ([`extensions/footer.ts`](../../extensions/footer.ts), [`forks/pi-manage-todo-list/src/ui/todo-widget.ts`](../../forks/pi-manage-todo-list/src/ui/todo-widget.ts), `forks/pi-subagents`, `forks/pi-background-tasks`) must maintain both a `SemanticNode` emitter and a hand-rolled ANSI renderer.
2. **Protocol gaps vs. split-UI prior art:** The current RPC bridge lacks Neovim-style `ui_attach` capability negotiation, atomic `flush` commit boundaries across simultaneous transcript/widget updates, pre-attach startup diagnostic buffering, and transport-agnostic framing for an optional Unix-socket mode.
3. **`pi-native-tui` adaptation:** The Go native TUI should be cleanly adapted/rewritten around this unified semantic + fallback + `ui_attach`/`flush` contract while keeping the prompt editor, Markdown/code rendering, wrapping, and `!followEnd` scrollback synchronous in Go—and keeping all existing `pi-native-tui` and storybook tests green.

## Design Goals

1. **Write-once semantic primitives in both Classic Pi and `pi-native-tui`:**
   - Implement a `SemanticNode` → `pi-tui` renderer inside `forks/pi` so classic `pi` advertises `uiCapabilities.semantic = true` and renders the exact same primitive schema natively.
   - Delete the duplicate hand-rolled ANSI rendering paths from `extensions/footer.ts`, `forks/pi-manage-todo-list`, `forks/pi-subagents`, and `forks/pi-background-tasks`.
2. **Full ANSI fallbacks preserved:**
   - Unported and third-party extensions using `setFooter`, `setHeader`, `setWidget`, and `custom()` continue to work identically in classic `pi` and over RPC in `pi-native-tui` (via ANSI surface/overlay fallback).
3. **Neovim-inspired RPC protocol hardening (without Xi-editor's async trap):**
   - `ui_attach` capability handshake (`semantic`, `24bit`, `osc8`, `overlays`).
   - Atomic `flush` batching so multi-widget + transcript updates commit tear-free.
   - Pre-attach startup diagnostic buffering and tolerant parsing of unknown events.
   - Keep typing, wrapping, and `!followEnd` scrolling synchronous in Go; keep NDJSON transport-agnostic so Unix-socket `--listen`/`--attach` can be layered on cleanly later.
4. **Reuse all existing testing & visual QA:**
   - Keep and apply `npm run test:native-tui`, `npm run test:native-tui-compare`, `npm run test:native-tui-visual`, `npm run storybook:build`, and `npm run storybook:check` throughout the consolidation and `pi-native-tui` rewrite.

## Architecture Sketch

```text
  Extensions (write once: setSemanticSurface)      Unported Extensions (ANSI fallback: setFooter / setWidget / custom)
                     │                                                           │
                     ▼                                                           ▼
        ┌─────────────────────────────────────────────────────────────────────────────────┐
        │                         forks/pi Core UI Surface Manager                        │
        ├────────────────────────────────────────┬────────────────────────────────────────┤
        │ Classic Pi (in-process pi-tui)         │ Headless RPC (--mode rpc)              │
        │ - SemanticNode -> pi-tui renderer      │ - ui_attach capability handshake       │
        │ - Direct Component rendering           │ - NDJSON events + atomic flush         │
        └────────────────────────────────────────┴────────────────────┬───────────────────┘
                                                                      │ (stdio pipes / future Unix socket)
                                                                      ▼
                                                 ┌────────────────────────────────────────┐
                                                 │ pi-native-tui (Go smart frontend)      │
                                                 │ - Synchronous editor, wrap, scrollback │
                                                 │ - Native SemanticNode renderer         │
                                                 │ - ANSI & overlay fallback renderer     │
                                                 └────────────────────────────────────────┘
```

## Scope to Flesh Out in Full Design

1. **Exact `SemanticNode` primitive catalog & action schema** (verifying every primitive needed across `footer.ts`, `pi-manage-todo-list`, `pi-subagents`, `pi-background-tasks`, and `pi-automode`).
2. **Classic Pi `SemanticNode` → `pi-tui` renderer** placement and minimal core diff in `forks/pi` (keeping upstreamability intact per [upstream-extension-points.md](./upstream-extension-points.md)).
3. **Code deletion & extension consolidation inventory** (which dual-target ANSI paths get deleted once classic Pi supports `setSemanticSurface`).
4. **`pi-native-tui` rewrite/adaptation architecture** around `ui_attach`, `flush`, semantic surfaces, and ANSI/overlay fallbacks.
5. **Testing & Storybook integration** (`test:native-tui`, `test:native-tui-compare`, `test:native-tui-visual`, `storybook:build`/`check`).
6. **Open Questions** for owner ruling before implementation.
