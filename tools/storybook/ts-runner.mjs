import { pathToFileURL } from "node:url";
import { graphemeWidth } from "./frame-to-svg.mjs";

const ANSI16 = [
  "#15161e", "#f7768e", "#9ece6a", "#e0af68",
  "#7aa2f7", "#bb9af7", "#7dcfff", "#a9b1d6",
  "#414868", "#f7768e", "#9ece6a", "#e0af68",
  "#7aa2f7", "#bb9af7", "#7dcfff", "#c0caf5",
];

function xterm256ToHex(idx) {
  if (idx < 16) return ANSI16[idx];
  if (idx >= 232) {
    const v = 8 + (idx - 232) * 10;
    return `#${v.toString(16).padStart(2, "0").repeat(3)}`;
  }
  const n = idx - 16;
  const r = Math.floor(n / 36);
  const g = Math.floor(n / 6) % 6;
  const b = n % 6;
  const scale = (v) => (v === 0 ? 0 : 55 + v * 40);
  return `#${[scale(r), scale(g), scale(b)]
    .map((c) => c.toString(16).padStart(2, "0"))
    .join("")}`;
}

function rgbToHex(r, g, b) {
  return `#${[r, g, b]
    .map((c) => Math.max(0, Math.min(255, Number(c) || 0)).toString(16).padStart(2, "0"))
    .join("")}`;
}

function applySgr(style, paramsStr) {
  if (paramsStr === "") {
    return { fg: "", bg: "", bold: false, italic: false, underline: false, dim: false, inverse: false };
  }
  const parts = paramsStr.split(";");
  const next = { ...style };
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i] === "" ? 0 : Number.parseInt(parts[i], 10);
    if (Number.isNaN(code)) continue;
    if (code === 0) {
      next.fg = "";
      next.bg = "";
      next.bold = false;
      next.italic = false;
      next.underline = false;
      next.dim = false;
      next.inverse = false;
    } else if (code === 1) next.bold = true;
    else if (code === 2) next.dim = true;
    else if (code === 3) next.italic = true;
    else if (code === 4) next.underline = true;
    else if (code === 7) next.inverse = true;
    else if (code === 22) {
      next.bold = false;
      next.dim = false;
    } else if (code === 23) next.italic = false;
    else if (code === 24) next.underline = false;
    else if (code === 27) next.inverse = false;
    else if (code >= 30 && code <= 37) next.fg = ANSI16[code - 30];
    else if (code === 39) next.fg = "";
    else if (code >= 90 && code <= 97) next.fg = ANSI16[code - 90 + 8];
    else if (code >= 40 && code <= 47) next.bg = ANSI16[code - 40];
    else if (code === 49) next.bg = "";
    else if (code >= 100 && code <= 107) next.bg = ANSI16[code - 100 + 8];
    else if (code === 38 || code === 48) {
      const isFg = code === 38;
      const sub = Number.parseInt(parts[i + 1] ?? "", 10);
      if (sub === 5 && i + 2 < parts.length) {
        const hex = xterm256ToHex(Number.parseInt(parts[i + 2], 10) || 0);
        if (isFg) next.fg = hex;
        else next.bg = hex;
        i += 2;
      } else if (sub === 2 && i + 4 < parts.length) {
        const hex = rgbToHex(parts[i + 2], parts[i + 3], parts[i + 4]);
        if (isFg) next.fg = hex;
        else next.bg = hex;
        i += 4;
      }
    }
  }
  return next;
}

export function ansiLinesToRows(lines, width) {
  if (!Array.isArray(lines) || lines.length === 0) return [];
  const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
  const rows = [];

  for (const rawLine of lines) {
    const line = String(rawLine ?? "");
    const cells = [];
    let style = { fg: "", bg: "", bold: false, italic: false, underline: false, dim: false, inverse: false };
    let col = 0;

    // Strip OSC sequences (e.g. OSC-8 hyperlinks) while keeping CSI SGR.
    let i = 0;
    while (i < line.length && col < width) {
      if (line[i] === "\x1b") {
        if (line[i + 1] === "[") {
          let end = -1;
          for (let j = i + 2; j < line.length; j++) {
            const code = line.charCodeAt(j);
            if (code >= 0x40 && code <= 0x7e) {
              end = j;
              break;
            }
          }
          if (end === -1) break;
          if (line[end] === "m") {
            style = applySgr(style, line.slice(i + 2, end));
          }
          i = end + 1;
          continue;
        }
        if (line[i + 1] === "]") {
          const bel = line.indexOf("\x07", i + 2);
          const st = line.indexOf("\x1b\\", i + 2);
          if (bel !== -1 && (st === -1 || bel < st)) {
            i = bel + 1;
          } else if (st !== -1) {
            i = st + 2;
          } else {
            break;
          }
          continue;
        }
        i += 2;
        continue;
      }

      // Read text chunk up to next ESC
      const nextEsc = line.indexOf("\x1b", i);
      const chunk = nextEsc === -1 ? line.slice(i) : line.slice(i, nextEsc);
      i = nextEsc === -1 ? line.length : nextEsc;

      for (const { segment } of segmenter.segment(chunk)) {
        const w = graphemeWidth(segment);
        if (w === 0) continue;
        if (col + w > width) break;
        let fg = style.fg;
        let bg = style.bg;
        if (style.inverse) {
          [fg, bg] = [bg || "#11131a", fg || "#c0caf5"];
        }
        const cell = { ch: segment };
        if (fg) cell.fg = fg;
        if (bg) cell.bg = bg;
        if (style.bold) cell.bold = true;
        if (style.italic) cell.italic = true;
        if (style.underline) cell.underline = true;
        if (style.dim) cell.dim = true;
        if (w > 1) cell.w = w;
        cells.push(cell);
        col += w;
      }
    }

    while (cells.length > 0) {
      const last = cells[cells.length - 1];
      if (last.ch === " " && !last.bg && !last.underline) {
        cells.pop();
      } else {
        break;
      }
    }
    rows.push({ cells });
  }
  return rows;
}

const THEME_PALETTE = {
  accent: "\x1b[38;2;122;162;247m",
  cyan: "\x1b[38;2;125;207;255m",
  success: "\x1b[38;2;158;206;106m",
  warning: "\x1b[38;2;224;175;104m",
  error: "\x1b[38;2;247;118;142m",
  dim: "\x1b[38;2;127;136;158m",
  muted: "\x1b[38;2;127;136;158m",
  text: "\x1b[38;2;216;222;233m",
};

function storyColorize(tone, text) {
  const prefix = THEME_PALETTE[tone] || THEME_PALETTE.text;
  return `${prefix}${text}\x1b[39m`;
}

const STATUS_BAR_META = {
  idle: { titlePrefix: "Status Bar Idle", state: "idle" },
  "streaming-pills": { titlePrefix: "Status Bar Streaming + Pills", state: "streaming" },
  "context-warning-92": { titlePrefix: "Status Bar Context Warning (92%)", state: "warning" },
  "dirty-worktree": { titlePrefix: "Status Bar Dirty Worktree", state: "idle" },
};

export async function collectTsStories() {
  await import("../../tests/helpers/pi-sdk-resolver.mjs");
  const { STATUS_BAR_STORY_FIXTURES, planStatusBar } = await import("../../extensions/footer.ts");
  const { formatRequestStatus } = await import("../../extensions/working-stopwatch.ts");
  const { renderSemanticNode } = await import(
    "../../forks/pi/packages/coding-agent/src/modes/interactive/components/semantic-surface.ts"
  );
  const semanticTheme = {
    fg: (token, text) => storyColorize(token, text),
    bold: (text) => `\x1b[1m${text}\x1b[22m`,
  };

  const stories = [];
  const widths = [48, 80, 120, 160];

  for (const [key, fixture] of Object.entries(STATUS_BAR_STORY_FIXTURES)) {
    const meta = STATUS_BAR_META[key] || { titlePrefix: `Status Bar ${key}`, state: "idle" };
    for (const w of widths) {
      const plan = planStatusBar(fixture.snapshot, w);
      const lines = renderSemanticNode(plan.semanticNodes[0], w, semanticTheme).lines;
      stories.push({
        id: `ts-footer-${key}-${w}`,
        title: `${meta.titlePrefix} (${w} cols)`,
        category: "status-bar",
        surface: "status-bar",
        state: meta.state,
        width: w,
        runtime: "ts",
        note: `Real extensions/footer.ts planStatusBar + renderSemanticNode: ${fixture.description}`,
        rows: ansiLinesToRows(lines, w),
      });
    }
  }

  // Working stopwatch extension status stories.
  const stopwatchCases = [
    {
      id: "ts-stopwatch-streaming-80",
      title: "Working Stopwatch Active (80 cols)",
      state: "streaming",
      width: 80,
      text: formatRequestStatus(14_250, { turns: 2, toolCalls: 5, filesTouched: 3 }, 80, "working"),
    },
    {
      id: "ts-stopwatch-idle-120",
      title: "Working Stopwatch Finished (120 cols)",
      state: "idle",
      width: 120,
      text: formatRequestStatus(23_800, { turns: 3, toolCalls: 8, filesTouched: 4 }, 120, "finished"),
    },
    {
      id: "ts-stopwatch-warning-80",
      title: "Working Stopwatch Failed (80 cols)",
      state: "warning",
      width: 80,
      text: formatRequestStatus(9_100, { turns: 1, toolCalls: 2, filesTouched: 0 }, 80, "failed"),
    },
  ];

  for (const sc of stopwatchCases) {
    stories.push({
      id: sc.id,
      title: sc.title,
      category: "extension",
      surface: "extension",
      state: sc.state,
      width: sc.width,
      runtime: "ts",
      note: "Real extensions/working-stopwatch.ts formatRequestStatus output.",
      rows: ansiLinesToRows([sc.text], sc.width),
    });
  }

  // Classic Pi semantic surface stories: real renderSemanticNode output (pure, no I/O).
  const semanticCases = [
    {
      id: "ts-semantic-metrics-120",
      title: "Semantic Metrics Bar (120 cols)",
      width: 120,
      state: "idle",
      note: "Real semantic-surface.ts renderSemanticNode metricsBar with priority collapse.",
      node: {
        kind: "metricsBar",
        items: [
          { label: "model", value: "claude-sonnet", tone: "cyan", priority: 2 },
          { label: "ctx", value: "62%", tone: "warning", priority: 1 },
          { label: "cost", value: "$1.23", tone: "dim", priority: 3 },
        ],
        right: [{ label: "branch", value: "main", tone: "success" }],
      },
    },
    {
      id: "ts-semantic-tree-80",
      title: "Semantic Tree (80 cols)",
      width: 80,
      state: "streaming",
      note: "Real semantic-surface.ts renderSemanticNode tree with nested status and meta.",
      node: {
        kind: "tree",
        nodes: [
          {
            id: "run",
            label: "Run tests",
            status: "running",
            tone: "accent",
            meta: "14s",
            children: [{ id: "unit", label: "unit", status: "passed", tone: "success" }],
          },
        ],
      },
    },
    {
      id: "ts-semantic-form-80",
      title: "Semantic Form With Secret (80 cols)",
      width: 80,
      state: "idle",
      note: "Real semantic-surface.ts renderSemanticNode form with a masked secret field.",
      node: {
        kind: "form",
        title: "Login",
        fields: [
          { kind: "input", id: "user", label: "User", value: "matt" },
          { kind: "input", id: "pw", label: "Password", inputType: "secret", value: "hunter2" },
        ],
      },
    },
    {
      id: "ts-semantic-log-80",
      title: "Semantic Log Tail (80 cols)",
      width: 80,
      state: "idle",
      note: "Real semantic-surface.ts renderSemanticNode log with tail-follow window.",
      node: {
        kind: "log",
        title: "Build",
        maxHeight: 3,
        lines: ["compile", "bundle", "test", "done"].map((text) => ({ text })),
      },
    },
    {
      id: "ts-semantic-text-80",
      title: "Semantic Text (80 cols)",
      width: 80,
      state: "text",
      note: "Real semantic-surface.ts renderSemanticNode plain text primitive with toned lines.",
      node: {"kind": "text", "title": "Notes", "lines": [{"text": "hello", "tone": "dim"}, {"text": "world", "tone": "cyan"}]},
    },
    {
      id: "ts-semantic-input-80",
      title: "Semantic Input (80 cols)",
      width: 80,
      state: "idle",
      note: "Real semantic-surface.ts renderSemanticNode single-line input with placeholder.",
      node: {"kind": "input", "id": "search", "label": "Search", "placeholder": "type to filter", "value": "abc"},
    },
    {
      id: "ts-semantic-list-80",
      title: "Semantic List (80 cols)",
      width: 80,
      state: "idle",
      note: "Real semantic-surface.ts renderSemanticNode list with badges and detail.",
      node: {"kind": "list", "title": "Models", "items": [{"id": "a", "label": "alpha", "badge": "new", "tone": "success"}, {"id": "b", "label": "beta", "detail": "slow"}]},
    },
    {
      id: "ts-semantic-picker-80",
      title: "Semantic Picker (80 cols)",
      width: 80,
      state: "idle",
      note: "Real semantic-surface.ts renderSemanticNode picker with checked item.",
      node: {"kind": "picker", "title": "Pick", "items": [{"id": "a", "label": "one"}, {"id": "b", "label": "two", "checked": true}]},
    },
    {
      id: "ts-semantic-picker-placeholder-80",
      title: "Semantic Picker Placeholder (80 cols)",
      width: 80,
      state: "idle",
      note: "Real semantic-surface.ts renderSemanticNode picker with placeholder and active marker.",
      node: {"kind":"picker","title":"Pick Model","placeholder":"Search models","items":[{"id":"a","label":"alpha","detail":"fast"},{"id":"b","label":"beta"}]},
    },
    {
      id: "ts-semantic-automode-model-picker-80",
      title: "Semantic Automode Model Picker (80 cols)",
      width: 80,
      state: "idle",
      note: "Real semantic-surface.ts renderSemanticNode pi-automode classifier model picker with current-model marker.",
      node: {"kind":"picker","title":"Select classifier model","placeholder":"Type to filter models...","items":[{"id":"anthropic/claude-sonnet","label":"claude-sonnet","detail":"[anthropic]","checked":true,"badge":"\u2713"},{"id":"google/gemini-pro","label":"gemini-pro","detail":"[google]"},{"id":"openai/gpt-5","label":"gpt-5","detail":"[openai]"}]},
    },
    {
      id: "ts-semantic-automode-model-picker-120",
      title: "Semantic Automode Model Picker (120 cols)",
      width: 120,
      state: "idle",
      note: "Real semantic-surface.ts renderSemanticNode pi-automode classifier model picker with current-model marker.",
      node: {"kind":"picker","title":"Select classifier model","placeholder":"Type to filter models...","items":[{"id":"anthropic/claude-sonnet","label":"claude-sonnet","detail":"[anthropic]","checked":true,"badge":"\u2713"},{"id":"google/gemini-pro","label":"gemini-pro","detail":"[google]"},{"id":"openai/gpt-5","label":"gpt-5","detail":"[openai]"}]},
    },
    {
      id: "ts-semantic-automode-model-picker-160",
      title: "Semantic Automode Model Picker (160 cols)",
      width: 160,
      state: "idle",
      note: "Real semantic-surface.ts renderSemanticNode pi-automode classifier model picker with current-model marker.",
      node: {"kind":"picker","title":"Select classifier model","placeholder":"Type to filter models...","items":[{"id":"anthropic/claude-sonnet","label":"claude-sonnet","detail":"[anthropic]","checked":true,"badge":"\u2713"},{"id":"google/gemini-pro","label":"gemini-pro","detail":"[google]"},{"id":"openai/gpt-5","label":"gpt-5","detail":"[openai]"}]},
    },
    {
      id: "ts-semantic-panel-split-80",
      title: "Semantic Split Panel (80 cols)",
      width: 80,
      state: "idle",
      note: "Real semantic-surface.ts renderSemanticNode split panel with 38/62 columns and divider.",
      node: {"kind":"panel","layout":"split","children":[{"kind":"list","title":"Roster","items":[{"id":"a","label":"alpha"},{"id":"b","label":"beta"}]},{"kind":"text","title":"Detail","lines":[{"text":"selected alpha"}]}]},
    },
    {
      id: "ts-semantic-picker-placeholder-120",
      title: "Semantic Picker Placeholder (120 cols)",
      width: 120,
      state: "idle",
      note: "Real semantic-surface.ts renderSemanticNode picker with placeholder and active marker.",
      node: {"kind":"picker","title":"Pick Model","placeholder":"Search models","items":[{"id":"a","label":"alpha","detail":"fast"},{"id":"b","label":"beta"}]},
    },
    {
      id: "ts-semantic-panel-split-120",
      title: "Semantic Split Panel (120 cols)",
      width: 120,
      state: "idle",
      note: "Real semantic-surface.ts renderSemanticNode split panel with 38/62 columns and divider.",
      node: {"kind":"panel","layout":"split","children":[{"kind":"list","title":"Roster","items":[{"id":"a","label":"alpha"},{"id":"b","label":"beta"}]},{"kind":"text","title":"Detail","lines":[{"text":"selected alpha"}]}]},
    },
    {
      id: "ts-semantic-picker-placeholder-160",
      title: "Semantic Picker Placeholder (160 cols)",
      width: 160,
      state: "idle",
      note: "Real semantic-surface.ts renderSemanticNode picker with placeholder and active marker.",
      node: {"kind":"picker","title":"Pick Model","placeholder":"Search models","items":[{"id":"a","label":"alpha","detail":"fast"},{"id":"b","label":"beta"}]},
    },
    {
      id: "ts-semantic-panel-split-160",
      title: "Semantic Split Panel (160 cols)",
      width: 160,
      state: "idle",
      note: "Real semantic-surface.ts renderSemanticNode split panel with 38/62 columns and divider.",
      node: {"kind":"panel","layout":"split","children":[{"kind":"list","title":"Roster","items":[{"id":"a","label":"alpha"},{"id":"b","label":"beta"}]},{"kind":"text","title":"Detail","lines":[{"text":"selected alpha"}]}]},
    },
    {
      id: "ts-semantic-table-80",
      title: "Semantic Table (80 cols)",
      width: 80,
      state: "idle",
      note: "Real semantic-surface.ts renderSemanticNode table with columns and rows.",
      node: {"kind": "table", "columns": ["name", "status"], "rows": [{"cells": ["api", "ok"]}, {"cells": ["db", "down"]}]},
    },
    {
      id: "ts-semantic-diff-80",
      title: "Semantic Diff (80 cols)",
      width: 80,
      state: "idle",
      note: "Real semantic-surface.ts renderSemanticNode diff hunks primitive.",
      node: {"kind": "diff", "hunks": ["@@ -1 +1 @@", "-old", "+new"]},
    },
    {
      id: "ts-semantic-panel-80",
      title: "Semantic Panel (80 cols)",
      width: 80,
      state: "idle",
      note: "Real semantic-surface.ts renderSemanticNode panel wrapping a text child.",
      node: {"kind": "panel", "title": "Info", "children": [{"kind": "text", "lines": [{"text": "inside"}]}]},
    },
    {
      id: "ts-semantic-actions-80",
      title: "Semantic Actions (80 cols)",
      width: 80,
      state: "idle",
      note: "Real semantic-surface.ts renderSemanticNode action chips primitive.",
      node: {"kind": "actions", "items": [{"id": "ok", "label": "OK"}, {"id": "cancel", "label": "Cancel"}]},
    },
    {
      id: "ts-semantic-todo-list-80",
      title: "Semantic Todo List (80 cols)",
      width: 80,
      state: "idle",
      note: "Real todo-widget SemanticNode list rendered by renderSemanticNode.",
      node: {"kind":"list","title":"Todo List — 2 remaining","items":[{"id":"1","icon":"◉","label":"1. Build parser","tone":"warning"},{"id":"2","icon":"○","label":"2. Write tests"}]},
    },
    {
      id: "ts-semantic-metrics-strip-80",
      title: "Semantic Metrics Strip (80 cols)",
      width: 80,
      state: "streaming",
      note: "Real working-stopwatch metricsBar single dim strip rendered by renderSemanticNode.",
      node: {"kind":"metricsBar","items":[{"id":"working-stopwatch","label":"","value":"Working · 1m40s","tone":"dim","spans":[{"text":"Working · 1m40s","tone":"dim"}]}]},
    },
    {
      id: "ts-semantic-queued-strip-80",
      title: "Semantic Queued Strip (80 cols)",
      width: 80,
      state: "streaming",
      note: "Real queued-message-watch metricsBar strip rendered by renderSemanticNode.",
      node: {"kind":"metricsBar","items":[{"id":"queued-message-watch","label":"","value":"2 queued, oldest 3m50s · holding: tool bash","tone":"dim","spans":[{"text":"2 queued, oldest 3m50s · holding: tool bash","tone":"dim"}]}]},
    },
    {
      id: "ts-semantic-quota-strip-80",
      title: "Semantic Quota Strip (80 cols)",
      width: 80,
      state: "streaming",
      note: "Real quota-resume metricsBar strip rendered by renderSemanticNode.",
      node: {"kind":"metricsBar","items":[{"id":"quota","label":"","value":"quota: blocked · resumes in 4m12s","tone":"dim","spans":[{"text":"quota: blocked · resumes in 4m12s","tone":"dim"}]}]},
    },
    {
      id: "ts-semantic-todo-list-120",
      title: "Semantic Todo List (120 cols)",
      width: 120,
      state: "idle",
      note: "Real todo-widget SemanticNode list rendered by renderSemanticNode.",
      node: {"kind":"list","title":"Todo List — 2 remaining","items":[{"id":"1","icon":"◉","label":"1. Build parser","tone":"warning"},{"id":"2","icon":"○","label":"2. Write tests"}]},
    },
    {
      id: "ts-semantic-metrics-strip-120",
      title: "Semantic Metrics Strip (120 cols)",
      width: 120,
      state: "streaming",
      note: "Real working-stopwatch metricsBar single dim strip rendered by renderSemanticNode.",
      node: {"kind":"metricsBar","items":[{"id":"working-stopwatch","label":"","value":"Working · 1m40s","tone":"dim","spans":[{"text":"Working · 1m40s","tone":"dim"}]}]},
    },
    {
      id: "ts-semantic-queued-strip-120",
      title: "Semantic Queued Strip (120 cols)",
      width: 120,
      state: "streaming",
      note: "Real queued-message-watch metricsBar strip rendered by renderSemanticNode.",
      node: {"kind":"metricsBar","items":[{"id":"queued-message-watch","label":"","value":"2 queued, oldest 3m50s · holding: tool bash","tone":"dim","spans":[{"text":"2 queued, oldest 3m50s · holding: tool bash","tone":"dim"}]}]},
    },
    {
      id: "ts-semantic-quota-strip-120",
      title: "Semantic Quota Strip (120 cols)",
      width: 120,
      state: "streaming",
      note: "Real quota-resume metricsBar strip rendered by renderSemanticNode.",
      node: {"kind":"metricsBar","items":[{"id":"quota","label":"","value":"quota: blocked · resumes in 4m12s","tone":"dim","spans":[{"text":"quota: blocked · resumes in 4m12s","tone":"dim"}]}]},
    },
    {
      id: "ts-semantic-todo-list-160",
      title: "Semantic Todo List (160 cols)",
      width: 160,
      state: "idle",
      note: "Real todo-widget SemanticNode list rendered by renderSemanticNode.",
      node: {"kind":"list","title":"Todo List — 2 remaining","items":[{"id":"1","icon":"◉","label":"1. Build parser","tone":"warning"},{"id":"2","icon":"○","label":"2. Write tests"}]},
    },
    {
      id: "ts-semantic-metrics-strip-160",
      title: "Semantic Metrics Strip (160 cols)",
      width: 160,
      state: "streaming",
      note: "Real working-stopwatch metricsBar single dim strip rendered by renderSemanticNode.",
      node: {"kind":"metricsBar","items":[{"id":"working-stopwatch","label":"","value":"Working · 1m40s","tone":"dim","spans":[{"text":"Working · 1m40s","tone":"dim"}]}]},
    },
    {
      id: "ts-semantic-queued-strip-160",
      title: "Semantic Queued Strip (160 cols)",
      width: 160,
      state: "streaming",
      note: "Real queued-message-watch metricsBar strip rendered by renderSemanticNode.",
      node: {"kind":"metricsBar","items":[{"id":"queued-message-watch","label":"","value":"2 queued, oldest 3m50s · holding: tool bash","tone":"dim","spans":[{"text":"2 queued, oldest 3m50s · holding: tool bash","tone":"dim"}]}]},
    },
    {
      id: "ts-semantic-quota-strip-160",
      title: "Semantic Quota Strip (160 cols)",
      width: 160,
      state: "streaming",
      note: "Real quota-resume metricsBar strip rendered by renderSemanticNode.",
      node: {"kind":"metricsBar","items":[{"id":"quota","label":"","value":"quota: blocked · resumes in 4m12s","tone":"dim","spans":[{"text":"quota: blocked · resumes in 4m12s","tone":"dim"}]}]},
    },
    ...[80, 120, 160].map((width) => ({
      id: `ts-semantic-fleet-strip-${width}`,
      title: `Semantic Fleet Strip (${width} cols)`,
      width,
      state: "streaming",
      note: "Real pi-subagents fleet-status SemanticTree strip rendered by renderSemanticNode.",
      node: {
        kind: "tree",
        nodes: [
          {
            id: "async:wf-1",
            label: "workflow",
            detail: "Audit semantic surfaces",
            status: "running",
            tone: "accent",
            meta: "01:24",
            expanded: true,
            children: [
              {
                id: "async:wf-1:0",
                label: "worker",
                detail: "Migrate fleet-status.ts",
                status: "running",
                tone: "accent",
                meta: "00:42 · ↓12.4k",
              },
              {
                id: "async:wf-1:1",
                label: "verifier",
                detail: "Check storybook parity",
                status: "running · tool failed",
                tone: "warning",
                meta: "00:18",
              },
            ],
          },
        ],
      },
    })),
    ...[80, 120, 160].map((width) => ({
      id: `ts-subagent-fleet-dashboard-${width}`,
      title: `Subagent Fleet Dashboard (${width} cols)`,
      width,
      state: "streaming",
      note: "SubagentFleetComponent semantic split dashboard rendered by renderSemanticNode.",
      node: {"kind":"panel","layout":"split","title":"Subagent Fleet · live","children":[{"kind":"list","title":"Roster · 3","items":[{"id":"async:wf-1:0","label":"worker","icon":"●","detail":"Migrate semantic fleet · wf-1 · workflow","checked":true,"badge":"running","tone":"accent"},{"id":"async:wf-1:1","label":"reviewer","icon":"●","detail":"Check transcript rendering · wf-1 · workflow","badge":"running","tone":"muted"},{"id":"foreground-recent:done:0","label":"scout","icon":"✓","detail":"done · single","badge":"completed","tone":"muted"}]},{"kind":"log","title":"worker · running · tools folded","followEnd":true,"maxHeight":28,"lines":[{"text":"Reading fleet.ts"},{"text":"Updated semantic dashboard","tone":"cyan"},{"text":"Running targeted tests"}]}],"actions":[{"id":"refresh","label":"Refresh","shortcut":"r"},{"id":"steer","label":"Steer","shortcut":"s"},{"id":"stop","label":"Stop","shortcut":"D","destructive":true},{"id":"toggle-tools","label":"Tools","shortcut":"x/X/ctrl+o"},{"id":"prompt-audit","label":"Prompt Audit","shortcut":"p"},{"id":"inspect","label":"Inspect","shortcut":"enter"},{"id":"close","label":"Close","shortcut":"q/esc"}]},
    })),
    ...[80, 120, 160].map((width) => ({
      id: `ts-background-task-strip-${width}`,
      title: `Background Task Strip (${width} cols)`,
      width,
      state: "streaming",
      note: "Real background-tasks buildTaskStatusSemanticNode strip rendered by renderSemanticNode.",
      node: {"kind":"list","items":[{"id":"summary","label":"Background tasks · 1 running · 0 stopping · 1 watch","tone":"accent"},{"id":"watchers","label":"watchers: ● flapboard-dotfiles","tone":"muted"}]},
    })),
    ...[80, 120, 160].map((width) => ({
      id: `ts-background-task-dashboard-${width}`,
      title: `Background Task Dashboard (${width} cols)`,
      width,
      state: "streaming",
      note: "TaskDashboardComponent semantic panel rendered by renderSemanticNode.",
      node: {
        kind: "panel", layout: "stack", title: "Background tasks · live · 1s",
        children: [
          {kind:"metricsBar",items:[{id:"running",label:"",value:"● 1 run",tone:"accent",spans:[{text:"● 1 run",tone:"accent"}]},{id:"completed",label:"",value:"✓ 2 done",tone:"success",spans:[{text:"✓ 2 done",tone:"success"}]}],narrowMode:"wrap"},
          {kind:"list",title:"Tasks",items:[{id:"abc12345",label:"Build project",icon:"●",checked:true,badge:"+640 B unread",detail:"abc12345 · 00:42 · 1 watch",tone:"accent"},{id:"def67890",label:"Test suite",icon:"✓",detail:"def67890 · 00:18",tone:"success"}]},
          {kind:"text",title:"Running · Build project",wrap:true,lines:[{text:"Command  npm run build",tone:"text"},{text:"Process  ID abc12345 · PID 1234 · policy wake",tone:"dim"},{text:"active watch watch001 · wake model · output “ready”",tone:"cyan"}]},
          {kind:"log",title:"Output tail · 24 kB · 640 B unread",followEnd:true,maxHeight:8,lines:[{text:"… 12 earlier lines hidden",tone:"dim"},{text:"building semantic dashboard"},{text:"ready"}]},
          {kind:"actions",items:[{id:"refresh",label:"Refresh",shortcut:"r"},{id:"toggle-output",label:"Expand output",shortcut:"l"},{id:"stop",label:"Stop",shortcut:"x",destructive:true},{id:"close",label:"Close",shortcut:"esc"}]},
        ],
      },
    })),
  ];
  for (const sc of semanticCases) {
    const lines = renderSemanticNode(sc.node, sc.width, semanticTheme).lines;
    stories.push({
      id: sc.id,
      title: sc.title,
      category: "extension",
      surface: "extension",
      state: sc.state,
      width: sc.width,
      runtime: "ts",
      note: sc.note,
      rows: ansiLinesToRows(lines, sc.width),
    });
  }

  return stories;
}

const isCli =
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url;

if (isCli) {
  const stories = await collectTsStories();
  process.stdout.write(JSON.stringify(stories) + "\n");
}
