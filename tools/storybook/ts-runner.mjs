import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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
  success: "\x1b[38;2;158;206;106m",
  warning: "\x1b[38;2;224;175;104m",
  error: "\x1b[38;2;247;118;142m",
  dim: "\x1b[38;2;127;136;158m",
  muted: "\x1b[38;2;127;136;158m",
  text: "\x1b[38;2;216;222;233m",
};

const storyTheme = {
  fg(token, text) {
    const prefix = THEME_PALETTE[token] || THEME_PALETTE.text;
    return `${prefix}${text}\x1b[39m`;
  },
};

function makeUsage({ input = 0, output = 0, cacheRead = 0, cacheWrite = 0, cost = 0 }) {
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: input + output + cacheRead + cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
  };
}

export async function collectTsStories() {
  const scratchBase = process.env.YOLO_DURABLE_DIR || tmpdir();
  const agentDir = mkdtempSync(join(scratchBase, "storybook-ts-runner-"));
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  try {
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({ footer: { metrics: ["input", "output", "cost", "cacheHit"] } }),
      "utf8"
    );

    await import("../../tests/helpers/pi-sdk-resolver.mjs");
    const { SessionManager } = await import("@earendil-works/pi-coding-agent");
    const { registerFooter, resetModelShareState, resetStatsState } = await import(
      "../../extensions/footer.ts"
    );
    const { formatRequestStatus } = await import("../../extensions/working-stopwatch.ts");

    const stories = [];
    const widths = [48, 80, 120, 160];

    const renderFooterScenario = ({ idPrefix, titlePrefix, state, branch, modelId, contextTokens, contextWindow, usage, statuses, note }) => {
      const sm = SessionManager.inMemory("/workspace/matt-pi");
      sm.appendMessage({
        role: "assistant",
        model: modelId,
        provider: "anthropic",
        usage: makeUsage(usage),
        content: [{ type: "text", text: "ok" }],
      });

      resetStatsState();
      resetModelShareState();
      const handlers = new Map();
      let factory;
      const ctx = {
        cwd: "/workspace/matt-pi",
        sessionManager: sm,
        model: { provider: "anthropic", id: modelId, name: modelId, contextWindow },
        getContextUsage: () => ({ tokens: contextTokens, contextWindow, percent: Math.round((contextTokens / contextWindow) * 100) }),
        ui: {
          setFooter(next) {
            factory = next;
          },
          notify() {},
        },
      };
      const pi = {
        on(event, handler) {
          handlers.set(event, handler);
        },
        getThinkingLevel() {
          return state === "streaming" ? "medium" : "high";
        },
      };
      registerFooter(pi);
      handlers.get("session_start")?.({}, ctx);

      const footerData = {
        onBranchChange: () => () => {},
        getGitBranch: () => branch,
        getExtensionStatuses: () => statuses,
      };
      const component = factory({ rows: 24, requestRender() {} }, storyTheme, footerData);

      for (const w of widths) {
        const savedNow = Date.now;
        Date.now = () => 1_780_000_000_000;
        let lines;
        try {
          lines = component.render(w);
        } finally {
          Date.now = savedNow;
        }
        stories.push({
          id: `${idPrefix}-${w}`,
          title: `${titlePrefix} (${w} cols)`,
          category: "status-bar",
          surface: "status-bar",
          state,
          width: w,
          runtime: "ts",
          note,
          rows: ansiLinesToRows(lines, w),
        });
      }
    };

    renderFooterScenario({
      idPrefix: "ts-footer-idle",
      titlePrefix: "Extension Footer Idle",
      state: "idle",
      branch: "main",
      modelId: "claude-sonnet-4.6",
      contextTokens: 84_000,
      contextWindow: 200_000,
      usage: { input: 18_000, output: 4_200, cacheRead: 12_000, cost: 0.41 },
      statuses: new Map([["working-stopwatch", "12.4s"]]),
      note: "Real extensions/footer.ts render across 48/80/120/160 cols.",
    });

    renderFooterScenario({
      idPrefix: "ts-footer-warning",
      titlePrefix: "Extension Footer High Context Warning",
      state: "warning",
      branch: "feat/storybook-harness-long-branch-name",
      modelId: "claude-opus-4.6",
      contextTokens: 182_000,
      contextWindow: 200_000,
      usage: { input: 142_000, output: 19_400, cacheRead: 64_000, cost: 2.34 },
      statuses: new Map([
        ["working-stopwatch", "working 48.2s"],
        ["subagents", "2 active"],
      ]),
      note: "Real extensions/footer.ts under 91% context pressure and long branch name.",
    });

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

    return stories;
  } finally {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
  }
}

const isCli =
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url;

if (isCli) {
  const stories = await collectTsStories();
  process.stdout.write(JSON.stringify(stories) + "\n");
}
