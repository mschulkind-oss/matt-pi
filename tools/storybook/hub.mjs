// Self-contained HTML hub compiler: three tabs (Compare, Original Pi, Our Pi),
// status filter chips, width switcher, terminal canvas switcher, and a diff overlay toggle.
// Zero I/O, zero timestamps, zero external network assets (no scripts, fonts, or images
// are loaded from anywhere but this file).

import { escapeXml } from "./frame-to-svg.mjs";

export const TABS = [
  { id: "compare", label: "Side-by-Side Compare" },
  { id: "original", label: "Original Pi Storybook" },
  { id: "ours", label: "Our Pi Storybook" },
];

export const STATUSES = [
  { id: "unexpected", label: "🔴 Unexpected" },
  { id: "accepted", label: "🟡 Accepted" },
  { id: "identical", label: "🟢 Identical" },
  { id: "n/a", label: "⚪ Not compared" },
];

export const WIDTHS = ["48", "80", "120", "160"];

export const CANVASES = [
  { id: "warm", label: "Warm dark #1f201a" },
  { id: "black", label: "Pure black #000000" },
  { id: "light", label: "Light #ffffff" },
];

const STYLE = `
    :root {
      --bg: #0f1117; --panel: #161922; --border: #262b38; --text: #d8dee9; --muted: #7f889e;
      --accent: #7aa2f7; --green: #9ece6a; --amber: #e0af68; --red: #f7768e;
      --canvas: #1f201a;
      --mono: "JetBrains Mono", "Fira Code", "Cascadia Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
      --sans: system-ui, -apple-system, "Segoe UI", sans-serif;
    }
    * { box-sizing: border-box; }
    body { margin: 0; padding: 24px 32px 64px; background: var(--bg); color: var(--text); font-family: var(--sans); line-height: 1.5; }
    body[data-canvas="black"] { --canvas: #000000; }
    body[data-canvas="light"] { --canvas: #ffffff; }
    body[data-canvas="light"] svg.term text tspan[fill="#d8dee9"] { fill: #1f2328; }
    header, .toolbar, main, footer { max-width: 1360px; margin: 0 auto; }
    header { padding-bottom: 14px; border-bottom: 1px solid var(--border); }
    h1 { margin: 0 0 6px; font-size: 20px; font-weight: 600; }
    .subtitle { margin: 0; color: var(--muted); font-size: 13px; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; border: 1px solid var(--border); background: var(--panel); color: var(--green); margin-left: 8px; vertical-align: middle; }
    .toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: 16px auto; }
    .group-label { font-size: 11px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.06em; margin-right: 2px; }
    .sep { width: 1px; height: 18px; background: var(--border); margin: 0 4px; }
    .btn { background: var(--panel); color: var(--muted); border: 1px solid var(--border); border-radius: 6px; padding: 6px 11px; font-size: 12px; font-family: var(--sans); cursor: pointer; }
    .btn:hover { color: var(--text); border-color: #3a4256; }
    .btn.active, .btn[aria-pressed="true"] { color: var(--text); background: #1f2535; border-color: var(--accent); }
    .btn.tab { font-weight: 600; }
    .count { margin-left: auto; font-size: 12px; color: var(--muted); font-family: var(--mono); }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(540px, 1fr)); gap: 16px; }
    .card { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; overflow: hidden; }
    .card.wide { grid-column: 1 / -1; }
    .card.hidden, .tab-panel[hidden] { display: none !important; }
    .card-head { padding: 10px 14px; background: #131620; border-bottom: 1px solid var(--border); display: flex; justify-content: space-between; align-items: center; gap: 12px; font-size: 12px; }
    .card-title { font-weight: 600; font-family: var(--mono); overflow-wrap: anywhere; }
    .card-meta { color: var(--muted); font-family: var(--mono); font-size: 11px; white-space: nowrap; }
    .pill { display: inline-block; padding: 1px 6px; border-radius: 4px; border: 1px solid var(--border); background: #1a1e29; color: var(--text); font-size: 10px; margin-left: 4px; }
    .pill.s-unexpected { color: var(--red); }
    .pill.s-accepted { color: var(--amber); }
    .pill.s-identical { color: var(--green); }
    .panel-cap { padding: 6px 14px 0; font-size: 11px; color: var(--muted); background: var(--term-bg, #11131a); }
    .term-wrap { padding: 12px; background: var(--canvas); overflow-x: auto; }
    .term-wrap svg.term > rect:first-child { fill: var(--canvas); }
    svg.term { display: block; width: 100%; height: auto; font-family: var(--mono); }
    .ov { display: none; pointer-events: none; }
    .ov-text { fill: rgba(247, 118, 142, 0.5); }
    .ov-palette { fill: rgba(224, 175, 104, 0.5); }
    .ov-attr { fill: rgba(122, 162, 247, 0.5); }
    body.show-diff .ov { display: inline; }
    .notes { padding: 8px 14px 10px; border-top: 1px solid var(--border); font-size: 12px; color: var(--muted); }
    .notes div { margin: 2px 0; }
    footer { margin-top: 24px; font-size: 12px; color: var(--muted); }
`;

const SCRIPT = `
(() => {
  const state = { tab: "compare", status: "all", width: "all" };
  const cards = [...document.querySelectorAll(".card")];
  const panels = [...document.querySelectorAll(".tab-panel")];
  const countEl = document.getElementById("hub-count");
  function mark(group, btn) {
    document.querySelectorAll('.btn[data-group="' + group + '"]').forEach((b) => {
      const on = b === btn;
      b.classList.toggle("active", on);
      if (b.dataset.set === "overlay") b.setAttribute("aria-pressed", String(on));
    });
  }
  function apply() {
    for (const p of panels) p.hidden = p.dataset.tab !== state.tab;
    let inTab = 0, visible = 0;
    for (const c of cards) {
      if (c.dataset.tab !== state.tab) continue;
      inTab++;
      const ok = (state.status === "all" || c.dataset.status === state.status) &&
        (state.width === "all" || c.dataset.width === state.width);
      c.classList.toggle("hidden", !ok);
      if (ok) visible++;
    }
    if (countEl) countEl.textContent = visible + " / " + inTab + " cards";
  }
  document.querySelectorAll(".btn[data-set]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const kind = btn.dataset.set;
      const value = btn.dataset.value;
      if (kind === "tab") { state.tab = value; mark("tab", btn); }
      else if (kind === "status") { state.status = value; mark("status", btn); }
      else if (kind === "width") { state.width = value; mark("width", btn); }
      else if (kind === "canvas") { document.body.dataset.canvas = value; mark("canvas", btn); }
      else if (kind === "overlay") { document.body.classList.toggle("show-diff"); btn.classList.toggle("active"); btn.setAttribute("aria-pressed", String(document.body.classList.contains("show-diff"))); }
      apply();
    });
  });
  apply();
})();
`;

function pill(label, cls = "") {
  return `<span class="pill${cls ? " " + cls : ""}">${escapeXml(label)}</span>`;
}

/**
 * cards: [{ tab, id, title, width, status, meta, panels: [{ label, svg }], notes: [string] }]
 * tabCounts is derived from cards. Returns the complete HTML document as a string.
 */
export function buildHubHtml(cards, options = {}) {
  const title = options.title || "matt-pi Visual Parity Storybook";
  const list = Array.isArray(cards) ? cards : [];
  const counts = Object.fromEntries(TABS.map((t) => [t.id, list.filter((c) => c.tab === t.id).length]));

  const tabButtons = TABS.map(
    (t, i) =>
      `<button class="btn tab${i === 0 ? " active" : ""}" data-set="tab" data-group="tab" data-value="${t.id}">${escapeXml(t.label)} (${counts[t.id]})</button>`
  ).join("\n      ");
  const statusButtons = [
    `<button class="btn active" data-set="status" data-group="status" data-value="all">All</button>`,
    ...STATUSES.map(
      (s) => `<button class="btn" data-set="status" data-group="status" data-value="${escapeXml(s.id)}">${escapeXml(s.label)}</button>`
    ),
  ].join("\n      ");
  const widthButtons = [
    `<button class="btn active" data-set="width" data-group="width" data-value="all">All widths</button>`,
    ...WIDTHS.map((w) => `<button class="btn" data-set="width" data-group="width" data-value="${w}">${w} cols</button>`),
  ].join("\n      ");
  const canvasButtons = CANVASES.map(
    (c, i) =>
      `<button class="btn${i === 0 ? " active" : ""}" data-set="canvas" data-group="canvas" data-value="${c.id}">${escapeXml(c.label)}</button>`
  ).join("\n      ");

  const cardHtml = (card) => {
    const wide = Number(card.width) >= 120 ? " wide" : "";
    const panels = (card.panels || [])
      .map((p) => `<div class="panel-cap">${escapeXml(p.label)}</div><div class="term-wrap">${p.svg}</div>`)
      .join("");
    const notes = (card.notes || []).map((n) => `<div>${escapeXml(n)}</div>`).join("");
    const status = card.status || "n/a";
    return `<article class="card${wide}" id="${escapeXml(card.id)}" data-tab="${escapeXml(card.tab)}" data-status="${escapeXml(status)}" data-width="${escapeXml(String(card.width))}">
        <div class="card-head">
          <span class="card-title">${escapeXml(card.title)}</span>
          <span class="card-meta">${pill(String(card.width) + " cols")}${card.meta ? " " + escapeXml(card.meta) : ""}${pill(status, "s-" + status)}</span>
        </div>
        ${panels}
        ${notes ? `<div class="notes">${notes}</div>` : ""}
      </article>`;
  };

  const panelsHtml = TABS.map(
    (t) => `<section class="tab-panel" data-tab="${t.id}"${t.id === "compare" ? "" : " hidden"}>
      <div class="grid">
      ${list.filter((c) => c.tab === t.id).map(cardHtml).join("\n      ")}
      </div>
    </section>`
  ).join("\n    ");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeXml(title)}</title>
  <style>${STYLE}</style>
</head>
<body data-canvas="warm">
  <header>
    <h1>${escapeXml(title)} <span class="badge">STATIC · NO NETWORK</span></h1>
    <p class="subtitle">Generated by <code>npm run storybook:build</code> from the Original Pi (TypeScript) and pi-native-tui (Go) renderers, plus full-screen PTY captures from <code>tools/native-tui-qa.mjs</code>. Do not edit by hand.</p>
  </header>
  <div class="toolbar" aria-label="Hub controls">
    <span class="group-label">View</span>
    ${tabButtons}
    <span class="sep"></span>
    <span class="group-label">Status</span>
    ${statusButtons}
    <span class="sep"></span>
    <span class="group-label">Width</span>
    ${widthButtons}
    <span class="sep"></span>
    <span class="group-label">Canvas</span>
    ${canvasButtons}
    <span class="sep"></span>
    <button class="btn" data-set="overlay" aria-pressed="false">Diff overlay</button>
    <span class="count" id="hub-count"></span>
  </div>
  <main>
    ${panelsHtml}
  </main>
  <footer>${list.length} cards · compare ${counts.compare} · original ${counts.original} · ours ${counts.ours}</footer>
  <script>${SCRIPT}</script>
</body>
</html>
`;
}
