import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const WORKFLOWS_DIR = path.join(REPO_ROOT, ".github/workflows");
const STORYBOOK_DIR = path.join(REPO_ROOT, "tools/storybook");
const NATIVE_TUI_DIR = path.join(REPO_ROOT, "yolo-packs/pi-native-tui/src/cmd/pi-native-tui");

// Zero continue-on-error: true steps are permitted on verification steps anywhere in .github/workflows/.
const ALLOWED_CONTINUE_ON_ERROR = [];

const REQUIRED_VISUAL_WORKFLOW_PATHS = [
	"forks/pi-subagents/**",
	"forks/pi-background-tasks/**",
	"forks/pi-manage-todo-list/**",
	"forks/pi-automode/**",
	"forks/pi/packages/coding-agent/src/modes/interactive/**",
	"forks/pi/packages/coding-agent/src/modes/rpc/**",
];

const EXTENSION_SCAN_ROOTS = [
	"extensions",
	"forks/pi-subagents",
	"forks/pi-background-tasks",
	"forks/pi-manage-todo-list",
	"forks/pi-automode",
];

// Explicit, audited allowlist for `mode === "tui"` / `mode !== "tui"` guards in
// extensions and extension forks. Every entry must either be genuinely TUI/RPC-only
// (e.g. raw TTY OSC writes or an RPC-only bridge command) or explicitly permit
// UI-bearing RPC hosts (via `ctx.hasUI` or `uiCapabilities`).
const ALLOWED_TUI_MODE_GUARDS = new Map([
	[
		"forks/pi-subagents/src/integrations/program-status.ts",
		{
			symbol: "sessionStarted",
			maxMatches: 1,
			mustMatch: /mode === "tui" && isTTY/,
			reason: "Writes raw terminal OSC escape sequences directly to stdout TTY; enabling in RPC mode would corrupt JSONL framing.",
		},
	],
	[
		"forks/pi-subagents/src/slash/slash-commands.ts",
		{
			symbol: "/subagents-inspect-rpc",
			maxMatches: 1,
			mustMatch: /if \(ctx\.mode === "tui"\)/,
			reason: "Host RPC-only child inspection bridge; redirects interactive TUI users to /subagents.",
		},
	],
	[
		"forks/pi-subagents/src/shared/extension-context.ts",
		{
			symbol: "canRenderComponents",
			maxMatches: 1,
			mustMatch: /ctx\.mode === "tui" \|\| process\.env\.PI_SUBAGENTS_COMPONENT_UI === "1"/,
			reason: "Capability-negotiated custom-UI helper; non-TUI RPC hosts opt in via ctx.ui.uiCapabilities.{components,overlays,semantic}.",
		},
	],
	[
		"forks/pi-automode/extensions/auto-mode/matt-pi/manual.ts",
		{
			symbol: "canUseDonorApproval",
			maxMatches: 1,
			mustMatch: /ctx\.mode === "tui" \|\| Boolean\(.*uiCapabilities\?\.overlays\)/,
			reason: "Capability-negotiated overlay helper; permits TUI or any RPC host declaring uiCapabilities.overlays.",
		},
	],
	[
		"forks/pi-automode/extensions/auto-mode/matt-pi/donor-ui.ts",
		{
			symbol: "requestDonorApproval",
			maxMatches: 1,
			mustMatch: /ctx\.mode === "tui" \|\| Boolean\(.*uiCapabilities\?\.overlays\)/,
			reason: "Capability-negotiated overlay guard; permits TUI or any RPC host declaring uiCapabilities.overlays.",
		},
	],
	[
		"extensions/session-recap/index.ts",
		{
			symbol: "eligible / invalidate",
			maxMatches: 2,
			mustMatch: /\(ctx\.mode === "tui" \|\| ctx\.hasUI\)/,
			reason: "Print/headless guard paired with ctx.hasUI so UI-bearing RPC hosts (pi-native-tui) remain enabled.",
		},
	],
	[
		"extensions/turn-bell.ts",
		{
			symbol: "ring / settleRing",
			maxMatches: 2,
			mustMatch: /ctx\.mode !== "tui" && !ctx\.hasUI/,
			reason: "Skips terminal BEL only in print/headless mode (neither TUI nor UI-bearing RPC host).",
		},
	],
	[
		"extensions/session-lifecycle.ts",
		{
			symbol: "session_start",
			maxMatches: 1,
			mustMatch: /ctx\.mode !== "tui" && !ctx\.hasUI/,
			reason: "Skips session lifecycle markers only in print/headless mode (neither TUI nor UI-bearing RPC host).",
		},
	],
]);

function stripYamlComment(line) {
	let inSingle = false;
	let inDouble = false;
	for (let i = 0; i < line.length; i++) {
		const ch = line[i];
		if (ch === "'" && !inDouble) inSingle = !inSingle;
		else if (ch === '"' && !inSingle) inDouble = !inDouble;
		else if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
			return line.slice(0, i);
		}
	}
	return line;
}

function unquoteYamlScalar(value) {
	const trimmed = stripYamlComment(value).trim();
	if ((trimmed.startsWith("'") && trimmed.endsWith("'")) || (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
		return trimmed.slice(1, -1);
	}
	return trimmed;
}

/**
 * Parse GitHub Actions workflow steps without external YAML dependencies.
 */
function parseWorkflowSteps(text) {
	const lines = text.split(/\r?\n/);
	const steps = [];
	const nonStepContinueOnError = [];

	let i = 0;
	while (i < lines.length) {
		const line = lines[i];
		const stepsMatch = line.match(/^(\s*)steps:\s*(?:#.*)?$/);
		if (!stepsMatch) {
			if (/^\s*continue-on-error:\s*true\b/i.test(stripYamlComment(line))) {
				nonStepContinueOnError.push({ line: i + 1, text: line.trim() });
			}
			i++;
			continue;
		}

		const stepsIndent = stepsMatch[1].length;
		i++;
		let itemIndent = null;
		let current = null;

		const flush = () => {
			if (current) {
				steps.push(current);
				current = null;
			}
		};

		while (i < lines.length) {
			const curLine = lines[i];
			const trimmed = curLine.trim();
			if (trimmed === "" || trimmed.startsWith("#")) {
				if (current && current._inRunBlock) {
					current.run += "\n";
				}
				i++;
				continue;
			}

			const indent = curLine.match(/^(\s*)/)[1].length;
			if (indent <= stepsIndent) {
				break;
			}

			const itemMatch = curLine.match(/^(\s*)-\s+(.*)$/);
			if (itemMatch && (itemIndent === null || itemMatch[1].length === itemIndent)) {
				flush();
				itemIndent = itemMatch[1].length;
				current = {
					name: "",
					run: "",
					continueOnError: false,
					startLine: i + 1,
					_inRunBlock: false,
					_runKeyIndent: -1,
				};
				parseStepField(current, itemMatch[2], itemIndent + 2);
				i++;
				continue;
			}

			if (current) {
				if (current._inRunBlock) {
					if (indent > current._runKeyIndent) {
						current.run += (current.run ? "\n" : "") + curLine.slice(current._runKeyIndent + 2);
						i++;
						continue;
					}
					current._inRunBlock = false;
				}
				parseStepField(current, curLine.slice(indent), indent);
			}
			i++;
		}
		flush();
	}

	return { steps, nonStepContinueOnError };
}

function parseStepField(step, content, keyIndent) {
	const cleaned = stripYamlComment(content).trim();
	const kv = cleaned.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
	if (!kv) return;
	const [, key, rawVal] = kv;
	if (key === "name") {
		step.name = unquoteYamlScalar(rawVal);
	} else if (key === "continue-on-error") {
		if (unquoteYamlScalar(rawVal).toLowerCase() === "true") {
			step.continueOnError = true;
		}
	} else if (key === "run") {
		if (/^[|>][+-]?$/.test(rawVal.trim())) {
			step._inRunBlock = true;
			step._runKeyIndent = keyIndent;
		} else {
			step.run = unquoteYamlScalar(rawVal);
		}
	}
}

/**
 * Extract `on.<trigger>.paths` list entries from a GitHub Actions workflow.
 */
function parseTriggerPaths(text, triggerName) {
	const lines = text.split(/\r?\n/);
	const triggerRe = new RegExp(`^(\\s*)${triggerName}:\\s*(?:#.*)?$`);
	const paths = [];

	let i = 0;
	while (i < lines.length) {
		const m = lines[i].match(triggerRe);
		if (!m) {
			i++;
			continue;
		}
		const triggerIndent = m[1].length;
		i++;
		while (i < lines.length) {
			const line = lines[i];
			const trimmed = line.trim();
			if (trimmed === "" || trimmed.startsWith("#")) {
				i++;
				continue;
			}
			const indent = line.match(/^(\s*)/)[1].length;
			if (indent <= triggerIndent) break;

			const pathsMatch = line.match(/^(\s*)paths:\s*(?:#.*)?$/);
			if (pathsMatch) {
				const pathsIndent = pathsMatch[1].length;
				i++;
				while (i < lines.length) {
					const pLine = lines[i];
					const pTrimmed = pLine.trim();
					if (pTrimmed === "" || pTrimmed.startsWith("#")) {
						i++;
						continue;
					}
					const pIndent = pLine.match(/^(\s*)/)[1].length;
					if (pIndent <= pathsIndent) break;
					const item = pLine.match(/^\s*-\s+(.*)$/);
					if (item) {
						paths.push(unquoteYamlScalar(item[1]));
					}
					i++;
				}
				continue;
			}
			i++;
		}
	}
	return paths;
}

function isVerificationStep(step) {
	const hay = `${step.name}\n${step.run}`;
	return /\b(test|parity|storybook|e2e|qa|unittest|run-fork-ci)\b/i.test(hay);
}

function stripJsComments(source) {
	return source
		.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "))
		.replace(/(^|[^:\\])\/\/[^\n]*/g, (match, prefix) => prefix + " ".repeat(match.length - prefix.length));
}

function walkTsFiles(dir, out = []) {
	if (!fs.existsSync(dir)) return out;
	const entries = fs.readdirSync(dir, { withFileTypes: true });
	for (const entry of entries) {
		if (entry.isDirectory()) {
			if (entry.name === "test" || entry.name === "tests" || entry.name === "dist" || entry.name === "node_modules") {
				continue;
			}
			walkTsFiles(path.join(dir, entry.name), out);
		} else if (entry.isFile() && entry.name.endsWith(".ts")) {
			if (entry.name.endsWith(".test.ts") || entry.name.endsWith(".spec.ts") || entry.name.endsWith(".d.ts")) {
				continue;
			}
			out.push(path.join(dir, entry.name));
		}
	}
	return out;
}

test("CI workflows: no unallowlisted continue-on-error or || true on verification steps", () => {
	const workflowFiles = fs
		.readdirSync(WORKFLOWS_DIR)
		.filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))
		.sort();
	assert.ok(workflowFiles.length > 0, "expected at least one workflow file under .github/workflows/");

	const violations = [];
	for (const file of workflowFiles) {
		const text = fs.readFileSync(path.join(WORKFLOWS_DIR, file), "utf8");
		const { steps, nonStepContinueOnError } = parseWorkflowSteps(text);

		for (const hit of nonStepContinueOnError) {
			violations.push(`${file}:${hit.line} has job/top-level continue-on-error: true (${hit.text})`);
		}

		for (const step of steps) {
			const label = `${file}:${step.startLine} (${step.name || step.run.split("\n")[0] || "unnamed step"})`;
			if (step.continueOnError) {
				const allowed = ALLOWED_CONTINUE_ON_ERROR.some(
					(entry) => entry.workflow === file && step.run.includes(entry.runSubstring),
				);
				if (!allowed) {
					violations.push(`${label} sets continue-on-error: true without an explicit allowlist entry`);
				}
			}

			if (isVerificationStep(step) && /\|\|\s*(?:true|:)\b/.test(step.run)) {
				violations.push(`${label} suppresses failures with '|| true' in a verification step`);
			}
		}
	}

	assert.deepEqual(violations, [], `CI parity-gate violations:\n${violations.join("\n")}`);
});

test("CI workflows: native-tui-visual.yml paths cover all extension forks and Pi interactive/RPC modes", () => {
	const visualPath = path.join(WORKFLOWS_DIR, "native-tui-visual.yml");
	const text = fs.readFileSync(visualPath, "utf8");

	for (const trigger of ["push", "pull_request"]) {
		const paths = parseTriggerPaths(text, trigger);
		assert.ok(paths.length > 0, `native-tui-visual.yml on.${trigger}.paths must not be empty`);
		const missing = REQUIRED_VISUAL_WORKFLOW_PATHS.filter((req) => !paths.includes(req));
		assert.deepEqual(
			missing,
			[],
			`native-tui-visual.yml on.${trigger}.paths is missing required parity trigger paths: ${missing.join(", ")}`,
		);
	}
});

test("Parity scripts: tools/storybook/*parity*.mjs must not strip leading whitespace via trimStart/trimLeft", () => {
	const parityFiles = fs
		.readdirSync(STORYBOOK_DIR)
		.filter((f) => f.includes("parity") && f.endsWith(".mjs"))
		.sort();
	assert.ok(parityFiles.length > 0, "expected at least one *parity*.mjs file in tools/storybook/");

	const violations = [];
	for (const file of parityFiles) {
		const raw = fs.readFileSync(path.join(STORYBOOK_DIR, file), "utf8");
		const stripped = stripJsComments(raw);
		const lines = stripped.split(/\r?\n/);
		for (let idx = 0; idx < lines.length; idx++) {
			if (/\.trim(?:Start|Left)\s*\(/.test(lines[idx])) {
				violations.push(`tools/storybook/${file}:${idx + 1}: ${lines[idx].trim()}`);
			}
		}
	}

	assert.deepEqual(
		violations,
		[],
		`Parity scripts must preserve leading indentation (no .trimStart() / .trimLeft()):\n${violations.join("\n")}`,
	);
});

test("Go native TUI tests: no leading-whitespace stripping on ANSI-stripped rendered lines", () => {
	const testFiles = fs
		.readdirSync(NATIVE_TUI_DIR)
		.filter((f) => f.endsWith("_test.go"))
		.sort();
	assert.ok(testFiles.length > 0, "expected Go *_test.go files under pi-native-tui");

	const violations = [];
	for (const file of testFiles) {
		const raw = fs.readFileSync(path.join(NATIVE_TUI_DIR, file), "utf8");
		const lines = raw.split(/\r?\n/);
		for (let idx = 0; idx < lines.length; idx++) {
			const code = lines[idx].replace(/\/\/.*$/, "");

			if (/strings\.TrimLeft\s*\(\s*ansi\.Strip\s*\(/.test(code)) {
				violations.push(`${file}:${idx + 1}: disallowed strings.TrimLeft(ansi.Strip(...)): ${lines[idx].trim()}`);
			}

			if (/strings\.TrimSpace\s*\(\s*ansi\.Strip\s*\(/.test(code)) {
				const isBlankLineCheck = /strings\.TrimSpace\s*\(\s*ansi\.Strip\s*\([^)]*\)\s*\)\s*[!=]=\s*""/.test(code);
				if (!isBlankLineCheck) {
					violations.push(
						`${file}:${idx + 1}: disallowed strings.TrimSpace(ansi.Strip(...)) (use strings.TrimRight(..., " ") to preserve leading margins): ${lines[idx].trim()}`,
					);
				}
			}

			if (/strings\.Fields\s*\([^)]*(?:plainTranscript|ansi\.Strip)\s*\(/.test(code)) {
				violations.push(
					`${file}:${idx + 1}: disallowed strings.Fields on rendered transcript (collapses leading margins/indentation): ${lines[idx].trim()}`,
				);
			}
		}
	}

	assert.deepEqual(violations, [], `Go test whitespace-stripping violations:\n${violations.join("\n")}`);
});

test("Extension RPC boundary: no unallowlisted mode === 'tui' / mode !== 'tui' guards", () => {
	const modeGuardRe = /\b(?:ctx\.)?mode\s*[!=]==?\s*["']tui["']/;
	const violations = [];

	// Ensure every allowlisted file still exists.
	for (const relPath of ALLOWED_TUI_MODE_GUARDS.keys()) {
		assert.ok(
			fs.existsSync(path.join(REPO_ROOT, relPath)),
			`Allowlisted RPC boundary file does not exist: ${relPath}`,
		);
	}

	const matchCounts = new Map();
	for (const root of EXTENSION_SCAN_ROOTS) {
		const absRoot = path.join(REPO_ROOT, root);
		const files = walkTsFiles(absRoot);
		assert.ok(files.length > 0, `expected TypeScript source files under ${root}`);

		for (const absFile of files) {
			const relPath = path.relative(REPO_ROOT, absFile).split(path.sep).join("/");
			const raw = fs.readFileSync(absFile, "utf8");
			const stripped = stripJsComments(raw);
			const lines = stripped.split(/\r?\n/);

			for (let idx = 0; idx < lines.length; idx++) {
				const line = lines[idx];
				if (!modeGuardRe.test(line)) continue;

				const allow = ALLOWED_TUI_MODE_GUARDS.get(relPath);
				if (!allow) {
					violations.push(
						`${relPath}:${idx + 1}: unallowlisted TUI-only mode guard (use ctx.hasUI or ctx.ui.uiCapabilities instead): ${line.trim()}`,
					);
					continue;
				}

				const count = (matchCounts.get(relPath) ?? 0) + 1;
				matchCounts.set(relPath, count);

				if (!allow.mustMatch.test(line)) {
					violations.push(
						`${relPath}:${idx + 1}: allowlisted guard changed away from audited pattern (${allow.symbol}): ${line.trim()}`,
					);
				}
				if (count > allow.maxMatches) {
					violations.push(
						`${relPath}:${idx + 1}: exceeds allowlisted match count (${count} > ${allow.maxMatches}) for ${allow.symbol}: ${line.trim()}`,
					);
				}
			}
		}
	}

	assert.deepEqual(violations, [], `Extension RPC boundary violations:\n${violations.join("\n")}`);
});

test("Anti-rot: synthetic visual goldens are retired (no semantic-goldens.json or IDENTITY_THEME in tests)", () => {
	const retiredFiles = [
		"tools/storybook/semantic-goldens.json",
		"tests/extensions/semantic-visual-golden.test.mjs",
	];
	for (const relPath of retiredFiles) {
		assert.equal(
			fs.existsSync(path.join(REPO_ROOT, relPath)),
			false,
			`Retired synthetic visual golden artifact must not exist: ${relPath} (verify real Core + pi-native-tui PTYs instead)`,
		);
	}

	const scanDirs = ["tests/extensions", "tests/tools"];
	const selfRelPath = "tests/tools/parity-gate-integrity.test.mjs";
	const violations = [];

	for (const relDir of scanDirs) {
		const absDir = path.join(REPO_ROOT, relDir);
		const entries = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			if (!entry.isFile()) continue;
			const relFile = `${relDir}/${entry.name}`;
			if (relFile === selfRelPath) continue;

			const raw = fs.readFileSync(path.join(absDir, entry.name), "utf8");
			const stripped = stripJsComments(raw);
			const lines = stripped.split(/\r?\n/);
			for (let idx = 0; idx < lines.length; idx++) {
				const line = lines[idx];
				if (/\bIDENTITY_THEME\b/.test(line)) {
					violations.push(
						`${relFile}:${idx + 1}: disallowed IDENTITY_THEME fake visual golden renderer: ${line.trim()}`,
					);
				}
				if (/\bUPDATE_SEMANTIC_GOLDENS\b|semantic-goldens\.json/.test(line)) {
					violations.push(
						`${relFile}:${idx + 1}: disallowed synthetic semantic-goldens reference: ${line.trim()}`,
					);
				}
			}
		}
	}

	assert.deepEqual(
		violations,
		[],
		`Synthetic visual golden anti-rot violations (use real Core + pi-native-tui PTY tests instead):\n${violations.join("\n")}`,
	);
});
