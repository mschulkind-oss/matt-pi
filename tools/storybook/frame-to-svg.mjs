// Pure deterministic FrameJson -> SVG and self-contained HTML gallery compiler.
// Zero I/O, zero timestamps, zero external network dependencies.

const DEFAULT_FG = "#d8dee9";
const BG_TERM = "#11131a";
const BG_SURFACE = "#171b26";
const BORDER_COLOR = "#262b38";
const MUTED_COLOR = "#565f89";

const CELL_W = 7.2;
const ROW_H = 18;
const RULER_H = 22;
const PAD_X = 14;
const PAD_Y = 10;

export function escapeXml(str) {
  return String(str)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Conservative terminal cell width estimator for raw FrameJson cells without explicit `w`.
export function graphemeWidth(ch) {
  if (!ch || ch.length === 0) return 0;
  const cp = ch.codePointAt(0);
  if (cp === undefined) return 0;
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
  // Combining marks
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f)
  ) {
    return 0;
  }
  // East Asian Wide / Fullwidth + Emoji / Pictographs
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3040 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

function fmtNum(n) {
  return Number.isInteger(n) ? String(n) : n.toFixed(1).replace(/\.0$/, "");
}

function styleKey(cell) {
  return [
    cell.fg || DEFAULT_FG,
    cell.bold ? "1" : "0",
    cell.italic ? "1" : "0",
    cell.underline ? "1" : "0",
    cell.dim ? "1" : "0",
  ].join("|");
}

function renderRuler(cols, svgW) {
  const ticks = [0, 48, 80, 120, 160].filter((t) => t <= cols);
  if (!ticks.includes(cols)) ticks.push(cols);
  const parts = [
    `<line x1="0" y1="${RULER_H - 4}" x2="${svgW}" y2="${RULER_H - 4}" stroke="${BORDER_COLOR}" stroke-width="1"/>`,
  ];
  for (const t of ticks) {
    const isEnd = t === cols;
    const x = isEnd ? svgW - PAD_X : PAD_X + t * CELL_W;
    const anchor = isEnd ? ` text-anchor="end"` : "";
    parts.push(
      `<text x="${fmtNum(x)}" y="13" fill="${MUTED_COLOR}" font-size="10"${anchor}>${t}</text>`
    );
  }
  return parts.join("");
}

export function frameToSvg(frame) {
  const cols = Math.max(1, Number(frame?.width) || 80);
  const rows = Array.isArray(frame?.rows) ? frame.rows : [];
  const svgW = Math.max(320, Math.round(PAD_X * 2 + cols * CELL_W));

  if (rows.length === 0) {
    const svgH = RULER_H + 54;
    return [
      `<svg class="term" viewBox="0 0 ${svgW} ${svgH}" xmlns="http://www.w3.org/2000/svg">`,
      `<rect width="${svgW}" height="${svgH}" rx="6" fill="${BG_TERM}"/>`,
      renderRuler(cols, svgW),
      `<rect x="${PAD_X}" y="${RULER_H + 8}" width="${svgW - PAD_X * 2}" height="34" rx="4" fill="${BG_SURFACE}" stroke="${BORDER_COLOR}" stroke-dasharray="4 3"/>`,
      `<text x="${fmtNum(svgW / 2)}" y="${RULER_H + 29}" text-anchor="middle" fill="${MUTED_COLOR}" font-size="12">0 rows · empty frame</text>`,
      `</svg>`,
    ].join("");
  }

  const contentH = rows.length * ROW_H;
  const svgH = RULER_H + PAD_Y * 2 + contentH;
  const bgRects = [];
  const textRows = [];

  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    const cells = Array.isArray(row?.cells) ? row.cells : [];
    const rowTop = RULER_H + PAD_Y + r * ROW_H;
    const textY = rowTop + 13;

    let col = 0;
    let activeBg = "";
    let bgStartCol = 0;

    const flushBg = (endCol) => {
      if (activeBg && endCol > bgStartCol) {
        const x = PAD_X + bgStartCol * CELL_W;
        const w = (endCol - bgStartCol) * CELL_W;
        bgRects.push(
          `<rect x="${fmtNum(x)}" y="${rowTop}" width="${fmtNum(w)}" height="${ROW_H}" fill="${escapeXml(activeBg)}"/>`
        );
      }
      activeBg = "";
    };

    const runs = [];
    let currentRun = null;

    const flushRun = () => {
      if (currentRun && currentRun.text.length > 0) {
        runs.push(currentRun);
      }
      currentRun = null;
    };

    for (const cell of cells) {
      const ch = typeof cell?.ch === "string" && cell.ch.length > 0 ? cell.ch : " ";
      const w = Number(cell?.w) > 0 ? Number(cell.w) : Math.max(1, graphemeWidth(ch));
      const bg = cell?.bg || "";

      if (bg !== activeBg) {
        flushBg(col);
        if (bg) {
          activeBg = bg;
          bgStartCol = col;
        }
      }

      if (ch !== " " || cell?.underline) {
        const key = styleKey(cell || {});
        if (w > 1) {
          // Isolate wide glyphs so browser font metrics cannot shift subsequent columns.
          flushRun();
          runs.push({
            col,
            text: ch,
            fg: cell?.fg || DEFAULT_FG,
            bold: Boolean(cell?.bold),
            italic: Boolean(cell?.italic),
            underline: Boolean(cell?.underline),
            dim: Boolean(cell?.dim),
          });
        } else if (currentRun && currentRun.key === key && currentRun.nextCol === col) {
          currentRun.text += ch;
          currentRun.nextCol = col + w;
        } else {
          flushRun();
          currentRun = {
            key,
            col,
            nextCol: col + w,
            text: ch,
            fg: cell?.fg || DEFAULT_FG,
            bold: Boolean(cell?.bold),
            italic: Boolean(cell?.italic),
            underline: Boolean(cell?.underline),
            dim: Boolean(cell?.dim),
          };
        }
      } else {
        flushRun();
      }

      col += w;
    }

    flushBg(col);
    flushRun();

    if (runs.length > 0) {
      const tspans = runs
        .map((run) => {
          const attrs = [
            `x="${fmtNum(PAD_X + run.col * CELL_W)}"`,
            `fill="${escapeXml(run.fg)}"`,
          ];
          if (run.bold) attrs.push(`font-weight="bold"`);
          if (run.italic) attrs.push(`font-style="italic"`);
          if (run.underline) attrs.push(`text-decoration="underline"`);
          if (run.dim) attrs.push(`opacity="0.62"`);
          return `<tspan ${attrs.join(" ")}>${escapeXml(run.text)}</tspan>`;
        })
        .join("");
      textRows.push(`<text y="${textY}" font-size="12" xml:space="preserve">${tspans}</text>`);
    }
  }

  return [
    `<svg class="term" viewBox="0 0 ${svgW} ${svgH}" xmlns="http://www.w3.org/2000/svg">`,
    `<rect width="${svgW}" height="${svgH}" rx="6" fill="${BG_TERM}"/>`,
    renderRuler(cols, svgW),
    ...bgRects,
    ...textRows,
    `</svg>`,
  ].join("");
}

function uniqueValues(items, key, preferredOrder = []) {
  const set = new Set(items.map((x) => String(x[key] ?? "")).filter(Boolean));
  const ordered = [];
  for (const v of preferredOrder) {
    if (set.has(v)) {
      ordered.push(v);
      set.delete(v);
    }
  }
  for (const v of [...set].sort()) {
    ordered.push(v);
  }
  return ordered;
}

const SURFACE_LABELS = {
  "native-tui": "Native TUI (Go)",
  "status-bar": "Status Bar (TS)",
  extension: "Extensions (TS)",
};

export function buildGalleryHtml(stories, options = {}) {
  const list = Array.isArray(stories) ? stories : [];
  const title = options.title || "matt-pi UI Storybook";
  const surfaces = uniqueValues(list, "surface", ["native-tui", "status-bar", "extension"]);
  const widths = ["48", "80", "120", "160"];
  const states = ["idle", "streaming", "warning", "empty"];

  const surfaceButtons = [
    `<button class="btn active" data-filter="surface" data-value="all">All Surfaces</button>`,
    ...surfaces.map(
      (s) =>
        `<button class="btn" data-filter="surface" data-value="${escapeXml(s)}">${escapeXml(
          SURFACE_LABELS[s] || s
        )}</button>`
    ),
  ].join("\n        ");

  const widthButtons = [
    `<button class="btn active" data-filter="width" data-value="all">All Widths</button>`,
    ...widths.map(
      (w) => `<button class="btn" data-filter="width" data-value="${w}">${w} cols</button>`
    ),
  ].join("\n        ");

  const stateButtons = [
    `<button class="btn active" data-filter="state" data-value="all">All States</button>`,
    ...states.map(
      (st) => `<button class="btn" data-filter="state" data-value="${st}">${st}</button>`
    ),
  ].join("\n        ");

  const cardsHtml = list
    .map((story) => {
      const id = escapeXml(story.id || "story");
      const sTitle = escapeXml(story.title || id);
      const surface = escapeXml(story.surface || "native-tui");
      const width = escapeXml(String(story.width || 80));
      const state = escapeXml(story.state || "idle");
      const runtime = escapeXml((story.runtime || "go").toUpperCase());
      const rowCount = Array.isArray(story.rows) ? story.rows.length : 0;
      const wideClass = Number(story.width) >= 160 ? " wide" : "";
      const noteHtml = story.note
        ? `<div class="note">${escapeXml(story.note)}</div>`
        : "";
      const svg = frameToSvg(story);

      return `<article class="card${wideClass}" id="${id}" data-surface="${surface}" data-width="${width}" data-state="${state}">
        <div class="card-head">
          <span class="card-title">${sTitle}</span>
          <span class="card-meta"><span class="pill">${runtime}</span> <span class="pill state-${state}">${state}</span> ${width}×${rowCount}</span>
        </div>
        <div class="term-wrap">${svg}</div>
        ${noteHtml}
      </article>`;
    })
    .join("\n      ");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeXml(title)}</title>
  <style>
    :root {
      --bg: #0f1117;
      --panel: #161922;
      --border: #262b38;
      --text: #d8dee9;
      --muted: #7f889e;
      --accent: #7aa2f7;
      --green: #9ece6a;
      --amber: #e0af68;
      --red: #f7768e;
      --term-bg: #11131a;
      --mono: "JetBrains Mono", "Fira Code", "Cascadia Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
      --sans: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 28px 32px 64px;
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      line-height: 1.5;
    }
    header {
      max-width: 1360px;
      margin: 0 auto 24px;
      padding-bottom: 18px;
      border-bottom: 1px solid var(--border);
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: flex-end;
      gap: 16px;
    }
    h1 { margin: 0 0 6px; font-size: 20px; font-weight: 600; letter-spacing: -0.01em; }
    .subtitle { margin: 0; color: var(--muted); font-size: 13px; }
    .badge {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      border: 1px solid var(--border);
      background: var(--panel);
      color: var(--green);
      margin-left: 8px;
      vertical-align: middle;
    }
    .controls {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
      max-width: 1360px;
      margin: 0 auto 20px;
    }
    .sep { width: 1px; height: 18px; background: var(--border); margin: 0 2px; }
    .btn {
      background: var(--panel);
      color: var(--muted);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 6px 11px;
      font-size: 12px;
      font-family: var(--sans);
      cursor: pointer;
    }
    .btn:hover { color: var(--text); border-color: #3a4256; }
    .btn.active { color: var(--text); background: #1f2535; border-color: var(--accent); }
    .count { margin-left: auto; font-size: 12px; color: var(--muted); font-family: var(--mono); }
    main { max-width: 1360px; margin: 0 auto; }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(540px, 1fr));
      gap: 16px;
    }
    .card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 10px;
      overflow: hidden;
    }
    .card.wide { grid-column: 1 / -1; }
    .card-head {
      padding: 10px 14px;
      background: #131620;
      border-bottom: 1px solid var(--border);
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      font-size: 12px;
    }
    .card-title { font-weight: 600; color: var(--text); }
    .card-meta { color: var(--muted); font-family: var(--mono); font-size: 11px; white-space: nowrap; }
    .pill {
      display: inline-block;
      padding: 1px 6px;
      border-radius: 4px;
      border: 1px solid var(--border);
      background: #1a1e29;
      color: var(--text);
      font-size: 10px;
    }
    .pill.state-streaming { color: var(--accent); }
    .pill.state-warning { color: var(--amber); }
    .pill.state-empty { color: var(--muted); }
    .term-wrap { padding: 14px; background: var(--term-bg); overflow-x: auto; }
    svg.term { display: block; width: 100%; height: auto; font-family: var(--mono); }
    .note { padding: 10px 14px; border-top: 1px solid var(--border); font-size: 12px; color: var(--muted); }
    .hidden { display: none !important; }
  </style>
</head>
<body>
  <header>
    <div>
      <h1>${escapeXml(title)} <span class="badge">REAL RENDERERS</span></h1>
      <p class="subtitle">Generated deterministically from Go (<code>pi-native-tui</code>) and TypeScript (<code>extensions/</code>) renderers.</p>
    </div>
  </header>
  <div class="controls" aria-label="Story filters">
    ${surfaceButtons}
    <span class="sep"></span>
    ${widthButtons}
    <span class="sep"></span>
    ${stateButtons}
    <span class="count" id="story-count"></span>
  </div>
  <main>
    <div class="grid">
      ${cardsHtml}
    </div>
  </main>
  <script>
    (() => {
      const filters = { surface: "all", width: "all", state: "all" };
      const cards = [...document.querySelectorAll(".card")];
      const countEl = document.getElementById("story-count");
      function applyFilters() {
        let visible = 0;
        for (const card of cards) {
          const ok =
            (filters.surface === "all" || card.dataset.surface === filters.surface) &&
            (filters.width === "all" || card.dataset.width === filters.width) &&
            (filters.state === "all" || card.dataset.state === filters.state);
          card.classList.toggle("hidden", !ok);
          if (ok) visible++;
        }
        if (countEl) countEl.textContent = visible + " / " + cards.length + " stories";
      }
      document.querySelectorAll(".btn[data-filter]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const kind = btn.dataset.filter;
          filters[kind] = btn.dataset.value;
          document.querySelectorAll('.btn[data-filter="' + kind + '"]').forEach((b) => {
            b.classList.toggle("active", b === btn);
          });
          applyFilters();
        });
      });
      applyFilters();
    })();
  </script>
</body>
</html>
`;
}
