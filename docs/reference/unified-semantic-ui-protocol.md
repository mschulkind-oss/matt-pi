---
title: "Unified semantic UI protocol — single-source extension UI across classic Pi and pi-native-tui"
status: accepted
stage: CURRENT
verified: 2026-12-22
verified_commit: b2b900a6da
covers:
  - forks/pi/packages/coding-agent/src/modes/interactive/components/semantic-surface.ts
  - forks/pi/packages/coding-agent/src/modes/rpc/rpc-mode.ts
  - yolo-packs/pi-native-tui/src/internal/semantic/
  - tests/extensions/semantic-visual-golden.test.mjs
  - tools/storybook/semantic-goldens.json
tags: [pi, tui, semantic-ui, rpc, native-tui, reference]
summary: "As-built reference for the unified SemanticNode UI protocol shared by classic Pi (TypeScript) and pi-native-tui (Go), including RPC ui_attach/ui_flush framing, Tier 1/Tier 2 consolidated extension surfaces, and the permanent semantic visual golden gate."
vantage:
  status-chip: true
---

# Unified semantic UI protocol — single-source extension UI across classic Pi and pi-native-tui

**Status:** Verified 2026-12-22 against `b2b900a6da` (Tier 1 `s1`–`s4d` landed in `883c03ba5`; Tier 2 `s5`–`s5c` landed in `b0e8b9d41`).

Extensions describe interactive surfaces once using `SemanticNode` trees (`setSemanticSurface`, `requestSemanticDialog<T>`, `SemanticTranscriptItem`), and both frontends render the same contract natively: classic Pi via `SemanticSurfaceComponent` in `forks/pi/packages/coding-agent`, and `pi-native-tui` via `internal/semantic` over Neovim-style `ui_attach` / `ui_flush` RPC frames. Unported extensions continue to work through the ANSI fallback path.

| Component | Lives in | Key symbols |
| :--- | :--- | :--- |
| Schema & classic Pi renderer | `forks/pi/packages/coding-agent/src/modes/interactive/components/semantic-surface.ts` | `SemanticNode`, `SemanticSurfaceComponent`, `renderSemanticNode` |
| RPC `ui_attach` / `ui_flush` bridge | `forks/pi/packages/coding-agent/src/modes/rpc/rpc-mode.ts` | `ui_attach`, `viewport_resize`, `ui_flush`, `extension_semantic_dialog` |
| Native TUI Go renderer | `yolo-packs/pi-native-tui/src/internal/semantic/` | `Node`, `RenderNode`, `DialogModel` |
| Consolidated Tier 1 surfaces | `extensions/footer.ts`, `extensions/working-stopwatch.ts`, `forks/pi-manage-todo-list/src/ui/todo-widget.ts`, `forks/pi-background-tasks/tui.ts`, `forks/pi-subagents/src/matt-pi/fleet/semantic-surface.ts` | `setSemanticSurface` |
| Consolidated Tier 2 dialogs | `forks/pi-background-tasks/tui.ts`, `forks/pi-subagents/src/tui/fleet.ts`, `forks/pi-subagents/src/intercom/supervisor-ui.ts` | `requestSemanticDialog` |
| Permanent visual golden gate | `tests/extensions/semantic-visual-golden.test.mjs`, `tools/storybook/semantic-goldens.json` | `semantic UI visual golden regression gate` |

**Reads with:** [the native TUI daily-driver reference](native-tui-daily-driver/README.md), [the UI storybook reference](ui-storybook.md), and [the status bar reference](status-bar.md).

## Invariants

1. **Single semantic source of truth.** Ported extensions emit `SemanticNode` trees rather than maintaining parallel ANSI and Go renderers; unported extensions fall back cleanly to raw ANSI lines.
2. **Visual no-op migrations.** Semantic migrations must preserve rendered output unless a visual change is intentional, enforced permanently by `tests/extensions/semantic-visual-golden.test.mjs` against `tools/storybook/semantic-goldens.json` and by `npm run storybook:check` (zero passive action chrome).
3. **Explicit RPC UI handshake.** `pi-native-tui` sends `ui_attach` and `viewport_resize` before consuming `ui_flush` frames so width-dependent layouts stay synchronized across both processes.

## Verification

- `npm run test:extensions` (includes `tests/extensions/semantic-visual-golden.test.mjs`)
- `npm run storybook:check`
- `npm run test:native-tui` and `npm run test:native-tui-compare`
