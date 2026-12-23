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



### Add standard Pi themes and `/theme` picker menu

Honor Pi's standard theme format (`forks/pi/packages/coding-agent/src/modes/interactive/theme/`) in `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/{theme.go,picker.go,app.go}` instead of a single hardcoded palette, restoring the user's configured theme (`light/dark-readable` and `~/.pi/agent/themes/*.json`) and adding a `/theme` menu.



### Add mouse hover states and click-to-toggle on activity rows

Match Pi core's mouse interaction on transcript activity rows (`forks/pi/packages/coding-agent/src/modes/interactive/components/activity-row.ts`) in `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go` with hover highlights and click-to-toggle while keeping drag-to-select copy intact.


