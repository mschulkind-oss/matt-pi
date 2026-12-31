// Pure deterministic FrameJson -> SVG compiler (used by the self-contained HTML hub).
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
  const fg = cell.inverse ? (cell.bg || BG_TERM) : (cell.fg || DEFAULT_FG);
  return [
    fg,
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

export function frameToSvg(frame, options = {}) {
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
      if (cell?.w === 0) continue;
      const ch = typeof cell?.ch === "string" && cell.ch.length > 0 ? cell.ch : " ";
      // w=0 marks the continuation half of a wide glyph: it takes no column of its own.
      const w = Number(cell?.w) > 0 ? Number(cell.w) : Math.max(1, graphemeWidth(ch));
      const rawFg = cell?.fg || DEFAULT_FG;
      const rawBg = cell?.bg || "";
      const fg = cell?.inverse ? (rawBg || BG_TERM) : rawFg;
      const bg = cell?.inverse ? rawFg : rawBg;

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
            fg,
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
            fg,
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
    ...overlayRects(options.overlay, rows.length),
    `</svg>`,
  ].join("");
}

/**
 * Diff overlay: one translucent rect per differing cell. Each rect carries a
 * `ov-<kind>` class; the hub shows them only when its diff overlay toggle is on.
 */
function overlayRects(overlay, rowCount) {
  if (!Array.isArray(overlay)) return [];
  const out = [];
  for (const d of overlay) {
    if (d.row < 0 || d.row >= rowCount) continue;
    const x = PAD_X + d.col * CELL_W;
    const y = RULER_H + PAD_Y + d.row * ROW_H;
    const kind = escapeXml(String(d.kind || "text"));
    out.push(
      `<rect class="ov ov-${kind}" x="${fmtNum(x)}" y="${y}" width="${fmtNum(CELL_W)}" height="${ROW_H}"/>`
    );
  }
  return out;
}

