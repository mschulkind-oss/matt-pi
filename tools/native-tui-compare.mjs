#!/usr/bin/env node
/**
 * Side-by-side Pi (TypeScript) vs pi-native-tui (Go) transcript formatting
 * comparison harness.
 *
 * Feeds a shared fixture corpus into BOTH:
 *   1. Pi's TypeScript formatActivityRow / formatActivitySummary
 *   2. pi-native-tui's Go FormatActivityRow / FormatActivitySummary (via cmd/compare-runner)
 * across 80, 120, and 160 columns, asserts exact plain-text structural &
 * column-alignment parity, and generates side-by-side before/after SVG & PNG
 * artifacts under $YOLO_DURABLE_DIR/native-tui-compare/.
 */

import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { escapeXml, frameToSvg, graphemeWidth } from "./storybook/frame-to-svg.mjs";
import { ansiLinesToRows } from "./storybook/ts-runner.mjs";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const GO_SRC_DIR = path.join(REPO_ROOT, "yolo-packs/pi-native-tui/src");
const DEFAULT_FIXTURES_PATH = path.join(REPO_ROOT, "tools/native-tui-compare-fixtures.json");

const CLOCK_RE = /^\d{2}:\d{2}:\d{2} (AM|PM)$/;

export function stripAnsi(str) {
	return String(str ?? "")
		.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
		.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

export function visibleWidth(str) {
	const plain = stripAnsi(str);
	const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
	let width = 0;
	for (const { segment } of segmenter.segment(plain)) {
		width += graphemeWidth(segment);
	}
	return width;
}

export function resolveCompareOutDir(explicitOut, env = process.env) {
	if (explicitOut) return path.resolve(explicitOut);
	const durableBase = env.YOLO_DURABLE_DIR || path.join(REPO_ROOT, ".yolo/durable");
	return path.join(path.resolve(durableBase), "native-tui-compare");
}

function findChromiumBinary(env = process.env) {
	const candidates = [
		env.CHROMIUM_BIN,
		"/bin/chromium",
		"/usr/bin/google-chrome",
		"/usr/bin/chromium",
		"/usr/bin/chromium-browser",
	].filter(Boolean);
	for (const candidate of candidates) {
		if (fs.existsSync(candidate)) return candidate;
	}
	return null;
}

function rasterizeSvgToPng(svgPath, pngPath, widthPx, heightPx, chromiumBin) {
	if (!chromiumBin) return false;
	const htmlPath = svgPath.replace(/\.svg$/, ".html");
	const svgContent = fs.readFileSync(svgPath, "utf8");
	fs.writeFileSync(
		htmlPath,
		`<!doctype html><html><body style="margin:0;padding:0;background:#1f201a;overflow:hidden;">${svgContent}</body></html>`,
		"utf8",
	);
	const res = spawnSync(
		chromiumBin,
		[
			"--headless",
			"--no-sandbox",
			"--disable-gpu",
			"--disable-dev-shm-usage",
			"--hide-scrollbars",
			`--window-size=${widthPx},${heightPx}`,
			`--screenshot=${pngPath}`,
			`file://${htmlPath}`,
		],
		{ encoding: "utf8", timeout: 20000 },
	);
	return res.status === 0 && fs.existsSync(pngPath);
}

async function runTsFormatters(corpus) {
	if (corpus.timezone) {
		process.env.TZ = corpus.timezone;
	}
	await import(pathToFileURL(path.join(REPO_ROOT, "tests/helpers/pi-sdk-resolver.mjs")).href);
	const { formatActivityRow } = await import(
		pathToFileURL(
			path.join(REPO_ROOT, "forks/pi/packages/coding-agent/src/modes/interactive/components/activity-row.ts"),
		).href
	);
	const { formatActivitySummary } = await import(
		pathToFileURL(
			path.join(REPO_ROOT, "forks/pi/packages/coding-agent/src/modes/interactive/components/activity-summary.ts"),
		).href
	);
	const { initTheme } = await import(
		pathToFileURL(
			path.join(REPO_ROOT, "forks/pi/packages/coding-agent/src/modes/interactive/theme/theme.ts"),
		).href
	);
	initTheme("dark", false);

	const widths = corpus.widths?.length ? corpus.widths : [80, 120, 160];
	const geometries = new Map();
	const results = [];

	for (const width of widths) {
		for (const fx of corpus.fixtures) {
			let rendered = "";
			if (fx.kind === "activityRow") {
				rendered = formatActivityRow(fx.data, width, Boolean(fx.expanded), Boolean(fx.hovered));
			} else if (fx.kind === "activitySummary") {
				let geom;
				if (fx.geometryGroup) {
					const key = `${fx.geometryGroup}:${width}`;
					geom = geometries.get(key);
					if (!geom) {
						geom = { widths: new Map() };
						geometries.set(key, geom);
					}
				} else {
					geom = { widths: new Map() };
				}
				rendered = formatActivitySummary(
					fx.activity ?? [],
					width,
					geom,
					Boolean(fx.collapse),
					Boolean(fx.incomplete),
					fx.timing,
				);
			} else {
				throw new Error(`Unknown fixture kind: ${fx.kind}`);
			}
			results.push({
				id: fx.id,
				kind: fx.kind,
				width,
				ansi: rendered,
				plain: stripAnsi(rendered),
			});
		}
	}
	return results;
}

async function runGoFormatters(corpus) {
	const env = {
		...process.env,
		GOPROXY: "off",
		TZ: corpus.timezone || process.env.TZ || "America/New_York",
	};
	const inputJson = JSON.stringify({
		widths: corpus.widths,
		fixtures: corpus.fixtures,
	});
	const { stdout } = await execFileAsync("go", ["run", "-mod=vendor", "./cmd/compare-runner"], {
		cwd: GO_SRC_DIR,
		env,
		input: inputJson,
		maxBuffer: 16 * 1024 * 1024,
	}).catch((err) => {
		// execFileAsync doesn't pass `input` directly on all Node versions; fallback to spawnSync if needed
		throw err;
	});
	return JSON.parse(stdout);
}

function runGoFormattersSync(corpus) {
	const env = {
		...process.env,
		GOPROXY: "off",
		TZ: corpus.timezone || process.env.TZ || "America/New_York",
	};
	const inputJson = JSON.stringify({
		widths: corpus.widths,
		fixtures: corpus.fixtures,
	});
	const res = spawnSync("go", ["run", "-mod=vendor", "./cmd/compare-runner"], {
		cwd: GO_SRC_DIR,
		env,
		input: inputJson,
		encoding: "utf8",
		maxBuffer: 16 * 1024 * 1024,
	});
	if (res.status !== 0) {
		throw new Error(`Go compare-runner failed (exit ${res.status}): ${res.stderr}`);
	}
	return JSON.parse(res.stdout);
}

export function assertParity(corpus, tsResults, goResults) {
	const failures = [];
	const byKeyGo = new Map(goResults.map((r) => [`${r.width}:${r.id}`, r]));
	const fixtureById = new Map(corpus.fixtures.map((f) => [f.id, f]));

	for (const ts of tsResults) {
		const key = `${ts.width}:${ts.id}`;
		const go = byKeyGo.get(key);
		if (!go) {
			failures.push({ id: ts.id, width: ts.width, reason: "Missing Go output for fixture" });
			continue;
		}

		const tsPlain = stripAnsi(ts.ansi);
		const goPlain = stripAnsi(go.ansi);

		if (/[\r\n]/.test(goPlain) || /[\r\n]/.test(tsPlain)) {
			failures.push({
				id: ts.id,
				width: ts.width,
				reason: "Output contains newline/CR (must be single-line)",
				tsPlain,
				goPlain,
			});
		}

		const goW = visibleWidth(goPlain);
		const tsW = visibleWidth(tsPlain);
		if (goW > ts.width || tsW > ts.width) {
			failures.push({
				id: ts.id,
				width: ts.width,
				reason: `Row width overflow: ts=${tsW}, go=${goW}, limit=${ts.width}`,
				tsPlain,
				goPlain,
			});
		}

		if (goPlain !== tsPlain) {
			failures.push({
				id: ts.id,
				width: ts.width,
				reason: "Plain-text parity mismatch between Pi (TS) and pi-native-tui (Go)",
				tsPlain,
				goPlain,
			});
			continue;
		}

		const fx = fixtureById.get(ts.id);
		const exp = fx?.expected;
		if (exp) {
			if (exp.glyph && ts.width >= 24) {
				const glyphIdx = ts.width >= 48 ? 12 : 0;
				const actualGlyph = [...goPlain][glyphIdx];
				if (actualGlyph !== exp.glyph) {
					failures.push({
						id: ts.id,
						width: ts.width,
						reason: `Expected status glyph "${exp.glyph}" at col ${glyphIdx}, got "${actualGlyph}"`,
						goPlain,
					});
				}
			}
			if (exp.hasStartClock && ts.width >= 48) {
				const clockSlice = goPlain.slice(0, 11);
				if (!CLOCK_RE.test(clockSlice)) {
					failures.push({
						id: ts.id,
						width: ts.width,
						reason: `Expected 11-char start clock at col 0..11, got "${clockSlice}"`,
						goPlain,
					});
				}
			}
			if (exp.hasEndClock && ts.width >= 96) {
				const endSlice = goPlain.slice(-11);
				if (!CLOCK_RE.test(endSlice)) {
					failures.push({
						id: ts.id,
						width: ts.width,
						reason: `Expected 11-char end clock at end of row, got "${endSlice}"`,
						goPlain,
					});
				}
			}
			if (exp.elapsed && !goPlain.includes(exp.elapsed)) {
				failures.push({
					id: ts.id,
					width: ts.width,
					reason: `Expected elapsed "${exp.elapsed}" in row`,
					goPlain,
				});
			}
			if (exp.tokens && !goPlain.includes(exp.tokens)) {
				failures.push({
					id: ts.id,
					width: ts.width,
					reason: `Expected token marker "${exp.tokens}" in row`,
					goPlain,
				});
			}
			if (Array.isArray(exp.truncatedAtWidths) && exp.truncatedAtWidths.includes(ts.width)) {
				if (!goPlain.includes("…")) {
					failures.push({
						id: ts.id,
						width: ts.width,
						reason: `Expected truncation ellipsis "…" at width ${ts.width}`,
						goPlain,
					});
				}
			}
			if (exp.anchor && !goPlain.includes(exp.anchor)) {
				failures.push({
					id: ts.id,
					width: ts.width,
					reason: `Expected summary anchor "${exp.anchor}"`,
					goPlain,
				});
			}
			if (Array.isArray(exp.orderedTokens) && (ts.width >= 160 || !goPlain.includes("…"))) {
				let cursor = 0;
				for (const tok of exp.orderedTokens) {
					const idx = goPlain.indexOf(tok, cursor);
					if (idx === -1) {
						failures.push({
							id: ts.id,
							width: ts.width,
							reason: `Expected ordered token "${tok}" after offset ${cursor}`,
							goPlain,
						});
						break;
					}
					cursor = idx + tok.length;
				}
			}
		}
	}

	return {
		total: tsResults.length,
		passed: tsResults.length - failures.length,
		failed: failures.length,
		failures,
	};
}

function buildLabeledRows(entries, width) {
	const ansiLines = [];
	for (const entry of entries) {
		ansiLines.push(`\x1b[2m── ${entry.id} ──\x1b[22m`);
		ansiLines.push(entry.ansi);
	}
	return ansiLinesToRows(ansiLines, width);
}

export function buildSideBySideSvg({ width, tsEntries, goEntries, passed }) {
	const leftSvg = frameToSvg({
		id: `pi-before-${width}`,
		width,
		rows: buildLabeledRows(tsEntries, width),
	});
	const rightSvg = frameToSvg({
		id: `native-tui-after-${width}`,
		width,
		rows: buildLabeledRows(goEntries, width),
	});

	const vbLeft = leftSvg.match(/viewBox="0 0 (\d+) (\d+)"/);
	const vbRight = rightSvg.match(/viewBox="0 0 (\d+) (\d+)"/);
	const panelW = vbLeft ? Number(vbLeft[1]) : 800;
	const panelH = Math.max(vbLeft ? Number(vbLeft[2]) : 400, vbRight ? Number(vbRight[2]) : 400);

	const pad = 16;
	const headerH = 44;
	const gap = 20;
	const totalW = pad * 2 + panelW * 2 + gap;
	const totalH = headerH + panelH + pad;
	const statusColor = passed ? "#9ece6a" : "#f7768e";
	const statusLabel = passed ? "PARITY PASS" : "PARITY FAIL";

	const leftInner = leftSvg.replace(/<svg class="term" /, `<svg x="${pad}" y="${headerH}" width="${panelW}" height="${panelH}" `);
	const rightInner = rightSvg.replace(/<svg class="term" /, `<svg x="${pad + panelW + gap}" y="${headerH}" width="${panelW}" height="${panelH}" `);

	return {
		widthPx: totalW,
		heightPx: totalH,
		svg: [
			`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalW} ${totalH}" width="${totalW}" height="${totalH}" style="font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;">`,
			`<rect width="${totalW}" height="${totalH}" fill="#1f201a"/>`,
			`<text x="${pad}" y="27" fill="#d8dee9" font-size="14" font-weight="bold">pi-before (Pi TS) — ${width} cols</text>`,
			`<text x="${pad + panelW + gap}" y="27" fill="#7aa2f7" font-size="14" font-weight="bold">native-tui-after (pi-native-tui Go) — ${width} cols</text>`,
			`<text x="${totalW - pad}" y="27" text-anchor="end" fill="${escapeXml(statusColor)}" font-size="13" font-weight="bold">${statusLabel} (${tsEntries.length} fixtures)</text>`,
			leftInner,
			rightInner,
			`</svg>`,
		].join("\n"),
	};
}

export async function collectFormatterResults(fixturesPath = DEFAULT_FIXTURES_PATH) {
	const corpus = JSON.parse(fs.readFileSync(fixturesPath, "utf8"));
	const tsResults = await runTsFormatters(corpus);
	const goResults = runGoFormattersSync(corpus);
	return { corpus, tsResults, goResults };
}

export async function runComparison({
	fixturesPath = DEFAULT_FIXTURES_PATH,
	outDir = resolveCompareOutDir(),
	generatePng = true,
} = {}) {
	const corpus = JSON.parse(fs.readFileSync(fixturesPath, "utf8"));
	const tsResults = await runTsFormatters(corpus);
	const goResults = runGoFormattersSync(corpus);
	const parity = assertParity(corpus, tsResults, goResults);

	fs.mkdirSync(outDir, { recursive: true });
	const widths = corpus.widths?.length ? corpus.widths : [80, 120, 160];
	const chromiumBin = generatePng ? findChromiumBinary() : null;
	const artifacts = [];

	for (const width of widths) {
		const tsEntries = tsResults.filter((r) => r.width === width);
		const goEntries = goResults.filter((r) => r.width === width);
		const widthPassed = !parity.failures.some((f) => f.width === width);

		const txtLines = [];
		for (let i = 0; i < tsEntries.length; i++) {
			const t = tsEntries[i];
			const g = goEntries[i];
			txtLines.push(`[${t.id}]`);
			txtLines.push(`  pi-before       : ${t.plain}`);
			txtLines.push(`  native-tui-after: ${g ? g.plain : "<missing>"}`);
		}
		const txtPath = path.join(outDir, `compare-${width}.txt`);
		fs.writeFileSync(txtPath, txtLines.join("\n") + "\n", "utf8");

		const { svg, widthPx, heightPx } = buildSideBySideSvg({
			width,
			tsEntries,
			goEntries,
			passed: widthPassed,
		});
		const svgPath = path.join(outDir, `compare-${width}.svg`);
		fs.writeFileSync(svgPath, svg, "utf8");

		const pngPath = path.join(outDir, `compare-${width}.png`);
		let hasPng = false;
		if (generatePng) {
			hasPng = rasterizeSvgToPng(svgPath, pngPath, widthPx, heightPx, chromiumBin);
			if (!hasPng) {
				throw new Error(
					`Failed to rasterize ${svgPath} to ${pngPath} (chromium=${chromiumBin || "not found"})`,
				);
			}
		}

		artifacts.push({ width, txtPath, svgPath, pngPath: hasPng ? pngPath : null, widthPx, heightPx });
	}

	const reportPath = path.join(outDir, "report.json");
	fs.writeFileSync(reportPath, JSON.stringify({ parity, artifacts }, null, 2) + "\n", "utf8");

	return { parity, artifacts, reportPath, outDir };
}

function parseArgs(argv) {
	const opts = { generatePng: true, outDir: undefined, fixturesPath: DEFAULT_FIXTURES_PATH };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--no-png") opts.generatePng = false;
		else if (arg === "--out" && argv[i + 1]) opts.outDir = argv[++i];
		else if (arg.startsWith("--out=")) opts.outDir = arg.slice("--out=".length);
		else if (arg === "--fixtures" && argv[i + 1]) opts.fixturesPath = argv[++i];
		else if (arg.startsWith("--fixtures=")) opts.fixturesPath = arg.slice("--fixtures=".length);
	}
	return opts;
}

const isCli = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isCli) {
	const opts = parseArgs(process.argv.slice(2));
	const res = await runComparison(opts);
	if (res.parity.failed > 0) {
		console.error(`native-tui-compare: FAILED (${res.parity.failed}/${res.parity.total} checks failed)`);
		for (const f of res.parity.failures) {
			console.error(`  [${f.width} cols] ${f.id}: ${f.reason}`);
			if (f.tsPlain !== undefined) console.error(`    ts: ${JSON.stringify(f.tsPlain)}`);
			if (f.goPlain !== undefined) console.error(`    go: ${JSON.stringify(f.goPlain)}`);
		}
		process.exit(1);
	}
	console.log(
		`native-tui-compare: PASSED ${res.parity.passed}/${res.parity.total} parity checks across ${res.artifacts.map((a) => a.width).join("/")} cols -> ${res.outDir}`,
	);
}
