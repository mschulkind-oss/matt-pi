---
title: "Native TUI themes, 21-token recoloring, and /theme live preview"
status: accepted
stage: CURRENT
verified: 2026-12-24
verified_commit: d34cde6112
covers:
  - yolo-packs/pi-native-tui/src/cmd/pi-native-tui/theme.go
  - yolo-packs/pi-native-tui/src/cmd/pi-native-tui/themes/
  - yolo-packs/pi-native-tui/src/internal/theme/
  - yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go
tags: [pi, tui, native-tui, themes, settings, visual-parity, reference]
summary: "Standard Pi JSON theme discovery, value resolution, 21-token internal/theme.Tokens plumbing, light/dark appearance pairs, /theme live preview, and atomic settings.json persistence."
vantage:
  status-chip: true
---

# Native TUI themes, 21-token recoloring, and `/theme` live preview

**Status:** Verified 2026-12-24 against `d34cde6112`.

**Part of:** [Native TUI daily driver overview](README.md). **Reads with:** [Compositor and transcript](compositor-and-transcript.md), [Activity presentation and mouse](activity-and-mouse.md), and [Daily-driver workflows](daily-driver-workflows.md).

---

## Invariants and one-writer rules

- **Safe, non-destructive Pi theme compatibility.** Built-in themes (`dark`, `light`) are embedded in the binary and user themes load from `<agentDir>/themes/<name>.json` with path-traversal rejection, bounded `vars` indirection, and per-token fallback to `DefaultPalette(isDark)`. Persisting `"theme"` writes atomically (`os.CreateTemp` + `os.Rename`) without touching unrelated keys in `<agentDir>/settings.json`, and refuses to overwrite corrupt JSON.
- **Non-destructive live preview.** Moving the highlight in `/theme` previews via `App.previewTheme` without mutating `App.themeSetting` or `<agentDir>/settings.json` until `Enter` confirms; `Esc` restores the pre-open theme.

| State | Single writer | Rule |
| :--- | :--- | :--- |
| `App.theme`, `App.themeSetting`, `App.activeThemeName`, `App.previewTheme`, `<agentDir>/settings.json` `"theme"` | `App` under `a.mu` (`applyThemeSettingLocked`, `applyThemeLocked`, `previewHighlightedThemeLocked`, `endThemePreviewLocked`, `writeThemeSetting`) | `themeSetting` stores the persisted spec (including `"light/dark"` pairs); `previewTheme` drives `/theme` live preview without mutating `themeSetting` or `settings.json`; persistence preserves unrelated keys via atomic rename. |

---

## How it works

### Theme discovery and value resolution

[`theme.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/theme.go) reads standard Pi JSON themes (`{ name, vars, colors }`) matching Pi core's directory resolution (`PI_CODING_AGENT_DIR` → `~/.pi/agent`, `resolveAgentDir`):

- **Discovery and precedence:** Built-in `dark` and `light` themes are embedded via `//go:embed themes/*.json` ([`themes/dark.json`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/themes/dark.json), [`themes/light.json`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/themes/light.json) — pre-resolved hex equivalents of Pi core's built-in themes). User themes under `<agentDir>/themes/<name>.json` override built-ins of the same name and appear sorted in `/theme`. `validThemeName` rejects empty names, `..`, path separators, and control characters.
- **Value resolution:** Colors accept `#RGB` / `#RRGGBB` hex strings, xterm 256-color integers (`0..255`), and `vars` references resolved up to depth `themeVarMaxDepth`. Unrecognized or empty values fall back per token to `DefaultPalette(isDark)`.

### 21-token plumbing and live recoloring

[`internal/theme`](../../../yolo-packs/pi-native-tui/src/internal/theme/) defines a 21-token `Tokens` struct (`FgSGR`, `BgSGR`) plumbed through `markdown.Options.Theme`, `semantic.Options.Theme`, and `App.theme` (`paletteFromTheme`) with nil-safe fallback to package defaults:

- **Chrome and transcript palette:** `accent` → `Accent`/`BorderActive`/`BrandCyan`, `border` → `BorderMuted`, `borderMuted` → `BorderSubtle`/`BorderRule`, `muted`/`dim` → `FgMuted`/`FgDim`, `text` → `FgPrimary`, `success`/`error`/`warning` → semantic status tones, `selectedBg` → `HoverBg`, `userMessageBg` → `UserMessageBg`, `userMessageText` → `UserMessageText`, `thinkingText` → `ThinkingFg`, and `bashMode` → `BashModeFg` (editor border and running shell block accent in `!`/`!!` mode).
- **Markdown and semantic surfaces:** `mdHeading`, `mdLink`, `mdLinkUrl`, `mdCode`, `mdCodeBlock`, `mdCodeBlockBorder`, `mdQuote`, `mdQuoteBorder`, `mdHr`, `mdListBullet`, `toolDiffAdded`, and `toolDiffRemoved` recolor headings, links, inline code, code blocks, quotes, rules, lists, diff foregrounds, and semantic surface accents/badges/borders.

### Appearance pairs, `/theme` live preview, and persistence

- **Startup and appearance pairs:** `NewApp` calls `readThemeSetting(agentDir)` to read `"theme"` from `<agentDir>/settings.json`, stores the raw value in `App.themeSetting`, and resolves Pi's `"<light>/<dark>"` pair syntax (`resolveThemePair`) against `App.isDark`. When `tea.BackgroundColorMsg` later updates `isDark`, `App` reapplies `App.themeSetting` without overwriting the stored pair or calling `writeThemeSetting`.
- **`/theme` picker live preview:** The preview is the same in both `pickerStyle` layouts (inline by default; see [Picker style](daily-driver-workflows.md)). Opening `/theme` snapshots `prePreviewTheme` (`activeThemeName`) and sets `previewTheme` as the user moves the highlight (`Up`/`Down`/`PgUp`/`PgDn`, typing to filter, or `Backspace`) via `previewHighlightedThemeLocked` → `applyThemeLocked` (re-rendering every tracked transcript block via `rebuildTranscriptLocked(false)` and redrawing chrome without mutating `themeSetting`, `settings.json`, or the welcome header). `Enter` calls `endThemePreviewLocked(true)` (persisting via `writeThemeSetting`, updating `themeSetting`, and redrawing the welcome header); `Esc` calls `endThemePreviewLocked(false)` to restore `prePreviewTheme` (or re-runs `applyThemeSettingLocked` if `prePreviewTheme` is empty).
- **Non-destructive persistence:** `writeThemeSetting` reads `<agentDir>/settings.json` into `map[string]any`, sets `"theme"` to the chosen name, writes to a sibling `os.CreateTemp` file, and atomically `os.Rename`s it into place.

---

## Edge cases and failure modes

- **Malformed, cyclic, or path-escaping themes:** `loadThemeFile` rejects names failing `validThemeName`, breaks `vars` cycles at depth `themeVarMaxDepth`, ignores non-hex/non-256 values per token, and falls back to `DefaultPalette(isDark)` if a theme file is missing or unreadable.
- **Corrupt or non-object `settings.json`:** `writeThemeSetting` returns an error and refuses to overwrite malformed JSON or non-object JSON roots (arrays, strings, numbers, booleans), surfacing a notice instead of clobbering user settings; empty files and JSON `null` are initialized as `{}`.

## What this does not cover

- **Colors intentionally excluded from theme recoloring:** Chroma syntax-highlighted code bodies, diff add/delete backgrounds, and pre-colored ANSI extension chrome keep their own palettes rather than being overridden by theme switching.
- **Deferred 200-message preview benchmark:** The planned Go benchmark verifying 200-message `/theme` live preview against the 50 ms frame budget remains unimplemented (see `D8` in [the overview](README.md#why-its-this-way)).
- **Runtime `okhsl` / Pi-core theme-compiler parsing:** Built-in `dark.json` and `light.json` are embedded as pre-resolved hex JSON; custom theme compilers are not executed at runtime.

---

## Current values

Verified at `d34cde6112`.

| Value | Setting | Defined in |
| :--- | :--- | :--- |
| Theme directory & settings file | `<agentDir>/themes/*.json`, `<agentDir>/settings.json` (`PI_CODING_AGENT_DIR` → `~/.pi/agent`) | `resolveAgentDir` in [`theme.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/theme.go) |
| Embedded built-in themes | `dark` (`themes/dark.json`), `light` (`themes/light.json`) | `builtinThemeFS` in [`theme.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/theme.go) |
| Theme `vars` indirection depth cap | `8` | `themeVarMaxDepth` in [`theme.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/theme.go) |
| Theme token contract size | `21` tokens | `Tokens` in [`internal/theme/tokens.go`](../../../yolo-packs/pi-native-tui/src/internal/theme/tokens.go) |
| Default dark / light `BashModeFg` | `#D29922` / `#9A6700` (overridden by theme `bashMode`) | `DefaultPalette` & `paletteFromTheme` in [`theme.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/theme.go) |
| Default dark / light `ThinkingFg` | `#8B949E` / `#57606A` (overridden by theme `thinkingText`) | `DefaultPalette` & `paletteFromTheme` in [`theme.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/theme.go) |
