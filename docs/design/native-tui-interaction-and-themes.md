---
title: Native TUI Main-Session Interaction & Pi Themes
status: settled
created: 2026-12-23
---

# Native TUI Main-Session Interaction & Pi Themes

## Goal

Close the remaining main-session interaction and theming parity gaps between `pi-native-tui` (`yolo-packs/pi-native-tui/src/`) and Pi core (`forks/pi/packages/coding-agent`) **without changing the main session display layout or visual structure**.

## Non-goals

- Do not redesign the main session transcript layout, spacing, header/footer geometry, or markdown/tool-card rendering structure.
- Do not change drag-to-select + clipboard copy or `Alt+M` mouse-capture toggling (`tea.MouseModeNone`).
- Do not break existing `npm run storybook:check` or `npm run test:native-tui*` gates.

## Work Streams

### Add Pi-core activity presentation keybindings

Match Pi core's activity presentation model (`forks/pi/packages/coding-agent/src/core/keybindings.ts` and `src/modes/interactive/components/routine-tool-transcript.ts`) in `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go` so `Ctrl+I` / `Alt+I`, `Ctrl+O`, `Ctrl+Shift+I`, `Ctrl+Shift+O`, and `Ctrl+L` work identically to Pi core without changing the main session display layout.

<!-- tillr: item id="item-native-tui-activity-keys" paths="yolo-packs/pi-native-tui/src/" -->

- **c1:** `activityExpanded bool` is replaced by a 3-mode presentation (`activitySummary`, `activityInspect`, `activityFull`) where `Ctrl+I` / `Alt+I` toggles `activitySummary` ↔ `activityInspect` (every activity row shown as a compact 1-line header with tool details closed) and `Ctrl+O` toggles `activitySummary` ↔ `activityFull` (all activity rows and tool details expanded).
- **c2:** `Ctrl+Shift+I` / `Alt+Shift+I` collapses all activity groups to `activitySummary` (clearing per-group/per-card overrides), `Ctrl+Shift+O` expands all to `activityFull`, and `Ctrl+L` opens the `/model` selector overlay (`app.model.select`), preserving scroll-anchor stability when scrolled up (`!FollowEnd`).
- **c3:** Focused Go unit tests in `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/` verify `Ctrl+I`, `Alt+I`, `Ctrl+O`, `Ctrl+Shift+I`, `Ctrl+Shift+O`, and `Ctrl+L`, and `(cd yolo-packs/pi-native-tui/src && go test -mod=vendor ./...)` passes.

### Add standard Pi themes and `/theme` picker menu

Honor Pi's standard theme format (`forks/pi/packages/coding-agent/src/modes/interactive/theme/`) in `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/{theme.go,picker.go,app.go}` instead of a single hardcoded palette, restoring the user's configured theme (`light/dark-readable` and `~/.pi/agent/themes/*.json`) and adding a `/theme` menu.

<!-- tillr: item id="item-native-tui-pi-themes-picker" paths="yolo-packs/pi-native-tui/src/" -->

- **c1:** Built-in `dark` and `light` themes (matching Pi core `dark.json` / `light.json` tokens) plus all `<agentDir>/themes/*.json` files (`PI_CODING_AGENT_DIR/themes` or `~/.pi/agent/themes`) are loaded with `vars` indirection and hex/256-color resolution into `ThemePalette` (including `HoverBg` from `selectedBg`, `UserMessageBg`, `ToolPendingBg`, `ToolSuccessBg`, `ToolErrorBg`), falling back cleanly to `DefaultPalette(isDark)` when unconfigured or missing.
- **c2:** Startup reads `"theme"` from `<agentDir>/settings.json`, supporting both single theme names (`"dark-readable"`) and Pi's `"light/dark"` pair syntax (`"light/dark-readable"`), choosing the matching half on startup and on `tea.BackgroundColorMsg`.
- **c3:** A `/theme` slash command (registered in slash autocomplete alongside `/model`, `/settings`, `/resume`) opens a theme picker overlay listing built-in themes, discovered `<agentDir>/themes/*.json` themes, and the configured light/dark pair if set; applies the chosen theme immediately; and persists `"theme"` to `<agentDir>/settings.json` while preserving all other keys.
- **c4:** Go unit tests cover `vars` resolution, `"light/dark-readable"` pair switching, `/theme` picker selection, and non-destructive `settings.json` persistence, and `(cd yolo-packs/pi-native-tui/src && go test -mod=vendor ./...)` + `npm run storybook:check` pass.

### Add mouse hover states and click-to-toggle on activity rows

Match Pi core's mouse interaction on transcript activity rows (`forks/pi/packages/coding-agent/src/modes/interactive/components/activity-row.ts`) in `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go` with hover highlights and click-to-toggle while keeping drag-to-select copy intact.

<!-- tillr: item id="item-native-tui-mouse-hover-click" paths="yolo-packs/pi-native-tui/src/" blocked_by="item-native-tui-activity-keys,item-native-tui-pi-themes-picker" -->

- **c1:** When mouse capture is enabled (`a.mouseCaptureEnabled`), Bubble Tea uses `tea.MouseModeAllMotion` so hover motion events arrive without a button held (`Alt+M` continues to toggle `tea.MouseModeNone` ↔ `tea.MouseModeAllMotion`).
- **c2:** Mouse motion while not dragging (`!a.selecting`) tracks the hovered viewport document line and highlights interactive rows (collapsed `activityGroup` summary rows, individual tool/thinking card header rows in `inspect`/`full` mode, and `semanticEntry` rows) using the active theme's `HoverBg` (`selectedBg`, padded to viewport width) without shifting layout or scroll position.
- **c3:** Left-click release without drag (`selStart == selEnd` inside the viewport) toggles a clicked collapsed `activityGroup` summary row to `inspect` (or back to `summary`), and toggles an individual tool card's detail expansion when clicking its header row, while keeping drag-to-select copy (`selStart != selEnd`) and screen-wide selection completely intact.
- **c4:** Focused Go unit tests verify hover highlight, click-to-toggle on groups and individual cards, and unchanged drag-to-select copy, and `(cd yolo-packs/pi-native-tui/src && go test -mod=vendor ./...)` passes.
