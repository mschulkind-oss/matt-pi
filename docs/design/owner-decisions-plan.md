---
title: "Plan: probe the compiled Pi, and draw native pickers inline"
status: draft
stage: DESIGN
planning-actions: none
date: 2026-12-26
next: "Awaiting owner ruling on OQ-SB2 for Task s4 (s1–s3, s5 shipped on main; s4 shipped in 6ea07d9ce7 and updated in d5efa217dd); owner cached-compaction rollout steps remain"
depends-on:
  - owner-decisions.md
summary: "Two independent builds from the owner rulings: a cached-compaction probe that tests the compiled Pi it approves, and inline pickers in pi-native-tui with the centered box behind pickerStyle. The owner's rollout steps are listed separately and belong to no task."
---

# Plan: owner decisions

Written against `0a81f8dc5c`, 2026-12-26. Design: [`owner-decisions.md`](./owner-decisions.md).

**Precedence.** The design wins on behavior, the tree wins on fact, and this file is advice: it is the first thing to be wrong. Never twist the code to match the plan.

**Stop and report, without committing,** when a red test does not fail as described, a named symbol is gone, a file in the task is dirty with someone else's work, the fix needs a file outside the task's fence, or a gate fails outside the task's scope. A renamed helper or moved line is not a reason to stop: follow the tree and say so.

**No task sends a live request.** No implementer runs the probe with `--live` against a real build, writes an approval, edits anyone's `settings.json`, or changes the shipped default (`compaction.cached.enabled: false`). Those steps are the owner's: see [Owner steps](#owner-steps-not-tasks).

Terms: **Core** is Pi's own interactive TUI (`forks/pi/packages/coding-agent/src/modes/interactive/`). **Native** is the Go front end (`yolo-packs/pi-native-tui/src/`); its app code is in `cmd/pi-native-tui/` there, and Go file names below are relative to that directory. **Picker chrome** is defined in the [design](./owner-decisions.md#picker-box-drawing-chrome-parity): everything a picker draws around its rows. **Lockstep** is `npm run storybook:lockstep`, which sends the same keys to Core and Native and compares the screens.

## How the tests here were checked

The tests below were run at the commit above. Each new test failed on the current code, except the modal one in s4, which describes today's behavior. The tests for s1 to s4 then passed against a throwaway prototype that was deleted, so they can be satisfied together. The one exception is the `/settings` layout, which s4 changes on purpose. The s5 test was only seen to fail. The prototype also showed what the new default breaks; s2 and s4 list it.

## Trace to the design

| Design acceptance | Task |
| :--- | :--- |
| [Probe fix](./owner-decisions.md#what-done-looks-like-for-the-probe-fix): all four points | s1 |
| [Pickers](./owner-decisions.md#what-done-looks-like-for-the-pickers): component chrome for all nine, normal and short terminals | s3 (drawing), s4 (in the app) |
| Closing restores the draft, cursor and transcript height | s4 |
| `modal` draws today's box; an invalid value draws inline with a notice | s4 |
| The `/settings` row switches the open picker and survives a restart | s4 |
| Lockstep `C01`–`C05`, `C07`, `C10` show no picker-chrome difference, both old rules gone | s5 |
| `/history` and `/thinking` covered by native tests | s3, s4 |
| `storybook:check` passes; reference pages describe the default and the setting | s2, s5 |

## Map

| Path | Change | Task |
| :--- | :--- | :--- |
| `tools/cached-compaction-probe.mjs` | Load Pi per mode; `--pi-root`; refuse unstamped builds | s1 |
| `tests/tools/cached-compaction-probe-live.test.mjs` | New: compiled-build tests with a stub session | s1 |
| `tests/tools/cached-compaction-probe.test.mjs` | One import line | s1 |
| `docs/reference/cached-compaction.md` | Probe section, code map, constants | s1 |
| `tools/storybook/menu-parity.mjs`, `tests/tools/menu-parity.test.mjs` | Accept inline markers | s2 |
| `tools/native-tui-qa.mjs`, `tests/tools/native-tui-qa.test.mjs` (new) | Accept an inline selected row | s2 |
| `tests/tools/native-tui-real-rpc-e2e.test.mjs` | Theme step accepts both styles | s2 |
| `picker_inline.go`, `picker_inline_test.go` | New: inline renderer | s3 |
| `app.go`, `picker.go`, `settings.go`, `picker_placement_test.go` (new) | Setting, placement, height | s4 |
| `tools/storybook/accepted-diffs.json`, `tools/storybook/lockstep/accepted-diffs.json` | Delete and narrow rules | s5 |
| `src/cmd/storybook-runner/main.go`, `tools/storybook/pty-frames.json`, `docs/storybook/index.html` | Gallery | s5 |
| `tests/tools/lockstep-parity.test.mjs` | Test that no rule covers picker chrome | s5 |
| `docs/reference/ui-storybook.md`, `docs/reference/native-tui-daily-driver/*.md` | Default and setting | s5 |
| `docs/research/native-tui-lockstep-baseline.md` | N5 note | s5 |

## Reuse

- `stampRuntimeBuild(root)` in `forks/pi/scripts/stamp-runtime-build.mjs` stamps a fixture tree the way the real build does. Do not hand-write a digest.
- `ansi.Cut`, `truncateToWidth`, `treeRowBody`, `treeHorizontalScroll` and `formatPickerRow` in `picker.go` already handle row width. Rows keep their current words and columns.
- `persistSettingLocked(key, value)` in `app.go` writes a setting and shows "Setting applied but not saved" on failure. The `doubleEscapeAction` case is the pattern to copy.
- `appendTranscriptNoticeLocked(text, "warning")` is the startup-notice path.
- `a.kb`, loaded by `loadKeybindingTable`, holds the user's keybindings for hint text.

## Traps

- **`resolveRuntimeBuildId()` falls back** to a commit and then a version. The probe must read `runtimeBuildIdentity.buildDigest` itself, or an unstamped build passes.
- **`tests/helpers/pi-sdk-resolver.mjs` redirects `@earendil-works/*` imports** to other installs. If it is registered during a live run, the probe tests one Pi's compaction code with another Pi's provider code. Importing it at the top of the probe is enough to cause this.
- **`runRouteProbe` turns every thrown error into `provider_error`** and prints only the error's name. A refusal raised inside that `try` loses its reason and writes a telemetry record.
- **`--json` stdout is one JSON document.** Anything printed before the request goes to stderr.
- **`View` computes a fresh height, but the viewport keeps its own.** Every change to the picker's line count needs `viewport.MutationSetChromeHeight`, or scrolling and the scrollbar are wrong while the frame looks right.
- **The frame is cut to the terminal height from the bottom,** so a picker that is one line too tall silently removes the footer.
- **`pal.BorderFg` is Core's `borderMuted`.** Core's rules use `border`, which is `pal.EditorBorderFg`.
- **`07-live-streaming-and-working: missing running bash tool card`** in `npm run test:native-tui-visual` failed on the unchanged tree in the planning container. It is not caused by this work. Record it if it appears; do not fix it here.

## Tasks

Build order: s1 stands alone. s2 and s3 are independent of each other. s4 needs both, and s5 needs s4. The default style changes in s4, not before.

**Shipped status (2026-12-28):** All five build tasks have landed on `main` (`s1`: `71e2a9efb5`, `s2`: `edd0cc4d55`, `s3`: `2502b798e5`, `s4`: `6ea07d9ce7`, `s5`: `81806978cd`). Subsequent Lockstep Wave 3 commit `d5efa217dd` aligned `/history` with Pi Core so it prints a transcript notice instead of opening a picker. Only the [owner rollout steps](#owner-steps-not-tasks) remain open.

### Task s1: Make the live probe test the compiled Pi it approves

- **Status:** Shipped in `71e2a9efb5` (`fix(compaction): probe the compiled Pi that an approval names`).
- **After:** item-design-design-owner-decisions
- **Seat:** build
- **Waits on questions:** none
- **Settled, do not re-open** ([D1](./owner-decisions.md#approvals-are-tied-to-one-pi-build)):
  - `--pi-root <dir>` names the compiled `coding-agent` package. Without it, the probe uses this checkout's `forks/pi/packages/coding-agent`.
  - Before the first request it prints the package directory and its build id.
  - If the compiled output is missing, will not load, or has no `buildDigest`, it exits non-zero before sending anything and says why. It never falls back to TypeScript source, a commit, or a version.
  - `--fake` keeps working from source, needs no build, and sends nothing.
- **Preconditions:** `node --test tests/tools/cached-compaction-probe.test.mjs` passes 4 tests.
- **Tests first:** add the file [below](#s1-test-file). Run `node --test tests/tools/cached-compaction-probe-live.test.mjs`. All 6 fail today with `Unknown argument: --pi-root`. The provider is a stub inside the fixture, so no socket is opened.
- **Change,** in `tools/cached-compaction-probe.mjs`:
  1. Remove the top-level resolver import and the top-level `Promise.all` of TypeScript modules. Add one loader per mode. Each returns the same object: the planner constants, `attemptCachedCompaction`, `LastRequestCapture`, `computeRouteFingerprint`, the two telemetry exports and `buildId`; the compiled loader adds `ModelRuntime`, `createAgentSession`, `SessionManager` and `packageDir`.
  2. The source loader, for `--fake`, imports the resolver helper dynamically and then the TypeScript modules. Its `buildId` stays `resolveRuntimeBuildId()`.
  3. The compiled loader, exported as `loadCompiledPi(piRoot)`, imports by file URL from `<piRoot>/dist/core/`: `runtime-build.js`, `sdk.js`, `model-runtime.js`, `session-manager.js`, and `compaction/cached-{planner,executor,route,telemetry}.js`. The package's `exports` map does not list these, so a bare import fails. It throws a named error class whose message says "compiled output", "buildDigest", or the load error.
  4. `runRouteProbe` calls the loader before it creates the recorder and before its `try`. In live mode it then reports `{ packageDir, buildId }` through an optional callback, which `main()` prints to stderr.
  5. `buildApprovalSnippet` and `runLiveDisposableSession` take the loaded object. The three dynamic TypeScript imports in `runLiveDisposableSession` go away.
  6. `parseArgs` and `printHelp` learn `--pi-root <dir>` and `--pi-root=<dir>`. With `--fake` it is a usage error, exit 2. `main()` turns a refusal into `Error: <reason>` on stderr and a non-zero exit; resolve the path to an absolute one first.
  7. Drop the `CachedCompactionTelemetryRecorder` re-export, because it forces a source load in every mode. In `cached-compaction-probe.test.mjs`, import the resolver helper and then load the class dynamically from `cached-telemetry.ts`. Change nothing else in that file.
- **Cheap and yours:** the callback's name, the error class's name, and the exact wording around the required phrases.
- **Docs, same commit:** `docs/reference/cached-compaction.md`: the probe entries in the code map (~line 34), the one-writer table (~60), "manual route probe" (~101) and the constants table (~143). Say that a live probe exercises a compiled Pi, how to name it, and that each approval is tied to that build.
- **Gates:** `node --test tests/tools/cached-compaction-probe.test.mjs tests/tools/cached-compaction-probe-live.test.mjs`. If an installed Pi is present, also run `node -e 'import("./tools/cached-compaction-probe.mjs").then((m) => m.loadCompiledPi(process.argv[1])).then((pi) => console.log(pi.buildId))' <package dir>`. It only loads modules and sends nothing.
- **Fences:** nothing under `forks/pi/packages`; not `tools/cached-compaction-backtest.mjs`; not `pi-sdk-resolver.mjs`, which other tests share. Never run `--live` outside the stub fixture.
- **Commit:** `fix(compaction): probe the compiled Pi that an approval names`
- **Criteria:**
  - **c1:** A record printed for a stamped fixture build matches that build in `matchRouteApproval` and is `stale_build_or_serializer` for a build with another digest.
  - **c2:** A missing build, a build without `buildDigest`, and a build that does not load each exit non-zero with a reason, before any request and with no telemetry record.
  - **c3:** The package directory and build id reach stderr before the first request, and `--json` stdout stays one JSON document.
  - **c4:** The four existing probe tests pass with no compiled Pi present, and no test sends a live request.
  - **c5:** `docs/reference/cached-compaction.md` describes `--pi-root` and the refusals.

#### s1 test file

`tests/tools/cached-compaction-probe-live.test.mjs`:

```js
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { stampRuntimeBuild } from "../../forks/pi/scripts/stamp-runtime-build.mjs";
import "../helpers/pi-sdk-resolver.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const PROBE = join(REPO_ROOT, "tools/cached-compaction-probe.mjs");
const RESOLVER = pathToFileURL(join(REPO_ROOT, "tests/helpers/pi-sdk-resolver.mjs")).href;
const SRC_CORE = join(REPO_ROOT, "forks/pi/packages/coding-agent/src/core");

const { matchRouteApproval } = await import(pathToFileURL(join(SRC_CORE, "compaction/cached-route.ts")).href);

// An in-process stand-in for a provider: no socket is ever opened. Each prompt writes REQUEST to
// stderr and creates REQUEST_SENT, so a test can prove what happened before the first request.
const STUB_SDK = `
import { writeFileSync } from "node:fs";
import { LastRequestCapture } from "./compaction/cached-executor.js";
import { computeRouteFingerprint } from "./compaction/cached-route.js";
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
export async function createAgentSession({ model, customTools }) {
	const tools = customTools.map(({ name, description, parameters }) => ({ name, description, parameters }));
	const systemPrompt = "stub";
	const base = { role: "assistant", api: model.api, provider: model.provider, model: model.id };
	const usage = { input: 200, output: 40, cacheRead: 2200, cacheWrite: 0, totalTokens: 2440, cost };
	const messages = [
		{ role: "user", content: [{ type: "text", text: "Call the probe_echo tool" }], timestamp: 1 },
		{ ...base, content: [{ type: "toolCall", id: "c1", name: "probe_echo", arguments: { value: "a" } }], usage, stopReason: "toolUse", timestamp: 2 },
		{ role: "toolResult", toolCallId: "c1", toolName: "probe_echo", content: [{ type: "text", text: "echo:a" }], isError: false, timestamp: 3 },
		{ ...base, content: [{ type: "text", text: "OK" }], usage, stopReason: "stop", timestamp: 4 },
	];
	const capture = new LastRequestCapture();
	capture.recordPendingPayload({
		serializedPayload: { model: model.id, system: systemPrompt, tools, messages: messages.map(({ role, content }) => ({ role, content })) },
		model, systemPrompt, tools, messages,
	});
	capture.commitPendingLiveSuccess({ branchLeafId: "leaf", routeFingerprint: computeRouteFingerprint(model).fingerprint, thinkingLevel: "off", usage });
	const summary = { ...base, content: [{ type: "text", text: "## Goal\\nStub summary." }], usage: { ...usage, input: 80, cacheRead: 2400 }, stopReason: "stop", timestamp: 5 };
	return { session: {
		messages, _lastRequestCapture: capture,
		agent: { state: { systemPrompt, tools }, streamFunction: () => ({
			async *[Symbol.asyncIterator]() { yield { type: "done", reason: "stop", message: summary }; },
			result: async () => summary,
		}) },
		async prompt() { writeFileSync(process.env.REQUEST_SENT, "x"); process.stderr.write("REQUEST\\n"); },
		async abort() {}, dispose() {},
	} };
}
`;

const STUB_RUNTIME = `
export const ModelRuntime = { create: async () => ({
	getModel: (provider, id) => ({ id, wireId: id, name: id, provider, api: "openai-completions", baseUrl: "https://probe.invalid/v1", reasoning: true, input: ["text"], cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 }, contextWindow: 128000, maxTokens: 4096 }),
	hasConfiguredAuth: () => true,
}) };
`;

describe("cached-compaction-probe --live against a compiled Pi", () => {
	let dir;
	let piRoot;
	let marker;

	beforeEach(() => {
		dir = mkdtempSync(join(REPO_ROOT, ".tmp-cc-probe-live-"));
		piRoot = join(dir, "packages/coding-agent");
		marker = join(dir, "request-sent");
		const core = join(piRoot, "dist/core");
		mkdirSync(join(core, "compaction"), { recursive: true });
		writeFileSync(join(piRoot, "package.json"), '{"name":"@earendil-works/pi-coding-agent","version":"9.9.9","type":"module"}');
		for (const name of ["cached-planner", "cached-executor", "cached-route", "cached-telemetry"]) {
			const source = pathToFileURL(join(SRC_CORE, "compaction", `${name}.ts`)).href;
			writeFileSync(join(core, "compaction", `${name}.js`), `export * from ${JSON.stringify(source)};\n`);
		}
		writeFileSync(join(core, "sdk.js"), STUB_SDK);
		writeFileSync(join(core, "model-runtime.js"), STUB_RUNTIME);
		writeFileSync(join(core, "session-manager.js"), "export const SessionManager = { inMemory: () => ({}) };\n");
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	function probe(...extra) {
		return spawnSync(
			process.execPath,
			["--import", RESOLVER, PROBE, "--live", "--route", "stub/route", "--thinking", "off", "--telemetry-dir", join(dir, "telemetry"), ...extra],
			{ encoding: "utf8", timeout: 60_000, env: { ...process.env, REQUEST_SENT: marker, PI_CODING_AGENT_DIR: join(dir, "agent") } },
		);
	}

	function assertRefused(res, reason) {
		assert.notEqual(res.status, 0);
		assert.match(res.stderr, reason);
		assert.equal(existsSync(marker), false, "no request may be sent");
		assert.equal(existsSync(join(dir, "telemetry")), false, "a refused run records no probe");
	}

	it("prints a record that matches the stamped build it exercised and no other build", () => {
		const { buildDigest } = stampRuntimeBuild(dir);
		const res = probe("--pi-root", piRoot, "--json");
		assert.equal(res.status, 0, res.stderr);
		const { approvalSnippet } = JSON.parse(res.stdout);
		assert.equal(approvalSnippet.buildId, buildDigest);

		// approvalSnippet carries every descriptor field except baseUrl and compat.
		const route = { ...approvalSnippet, fingerprint: approvalSnippet.routeFingerprint };
		const { strategyVersion, serializerVersion } = approvalSnippet;
		const runtime = { buildId: buildDigest, strategyVersion, serializerVersion };
		assert.equal(matchRouteApproval([approvalSnippet], route, runtime).matched, true);
		assert.deepEqual(matchRouteApproval([approvalSnippet], route, { ...runtime, buildId: "0".repeat(64) }), {
			matched: false,
			reason: "stale_build_or_serializer",
		});
	});

	it("names the package directory and build id on stderr before the first request", () => {
		const { buildDigest } = stampRuntimeBuild(dir);
		const { stderr } = probe("--pi-root", piRoot, "--json");
		const request = stderr.indexOf("REQUEST");
		assert.ok(request > 0, stderr);
		for (const text of [piRoot, buildDigest]) {
			const at = stderr.indexOf(text);
			assert.ok(at >= 0 && at < request, `${text} must be printed before the first request:\n${stderr}`);
		}
	});

	it("refuses a missing build before any request", () => {
		rmSync(join(piRoot, "dist"), { recursive: true });
		assertRefused(probe("--pi-root", piRoot), /compiled output/i);
	});

	it("refuses a build without a digest instead of falling back to its commit or version", () => {
		writeFileSync(
			join(piRoot, "dist/core/runtime-build.js"),
			'export const runtimeBuildIdentity = { version: "9.9.9", forkCommit: "abc123", buildDigest: null };\n',
		);
		assertRefused(probe("--pi-root", piRoot), /buildDigest/);
	});

	it("refuses a build that will not load", () => {
		writeFileSync(join(piRoot, "dist/core/sdk.js"), 'throw new Error("broken build");\n');
		stampRuntimeBuild(dir);
		assertRefused(probe("--pi-root", piRoot), /broken build/);
	});

	it("needs a value for --pi-root and rejects it with --fake", () => {
		assert.match(probe("--pi-root").stderr, /--pi-root requires/);
		const fake = spawnSync(process.execPath, [PROBE, "--fake", "--pi-root", piRoot], { encoding: "utf8" });
		assert.equal(fake.status, 2);
		assert.match(fake.stderr, /--pi-root .*--live/);
		assert.deepEqual(readdirSync(dir), ["packages"]);
	});
});
```

### Task s2: Teach the picker gates both marker styles

- **Status:** Shipped in `edd0cc4d55` (`test(native-tui): accept inline and boxed picker markers in the gates`).
- **After:** item-design-design-owner-decisions
- **Seat:** build
- **Waits on questions:** none
- **Settled, do not re-open:** `menu-parity.mjs` "must accept the inline markers, or it will report that the picker did not open" ([parity rules](./owner-decisions.md#parity-rules-and-gates)). The modal markers `▸` and `●` stay valid, because `pickerStyle: "modal"` still draws them.
- **Why first:** with inline pickers drawn by the prototype, these are exactly the gates that broke: `menu-parity.mjs` (`/model did not open a recognizable model picker`), `native-tui-qa.mjs` steps `03`, `04`, `09` and `20` (`picker selected row (▸) not found`), and step (d) of the real-RPC suite (it waits for `Select Theme`).
- **Tests first:** add this to `tests/tools/menu-parity.test.mjs` after the existing `/model` test:

  ```js
  test("/model accepts the inline markers and still wants the current model first", () => {
  	const inline = (rows) => ({ ...GOOD_NATIVE, "/model": mkFrame(rows) });
  	const current = "amazon-bedrock/us.anthropic.claude-opus-5-5";
  	const other = "amazon-bedrock/amazon.nova-2-lite-v1:0";
  	assert.deepEqual(checkMenuParity(GOOD_PI, inline([`→ ✓ ${current}`, `    ${other}`])), []);
  	const failures = checkMenuParity(GOOD_PI, inline([`→   ${other}`, `  ✓ ${current}`]));
  	assert.ok(failures.some((f) => f.includes("without active marker")), `got: ${failures}`);
  });
  ```

  and create `tests/tools/native-tui-qa.test.mjs`:

  ```js
  import assert from "node:assert/strict";
  import test from "node:test";
  import { assertPickerSelectionContinuous } from "../../tools/native-tui-qa.mjs";

  const row = (text, bg) => ({ cells: [...text].map((ch) => ({ ch, bg })) });
  const check = (...rows) => {
  	const failures = [];
  	assertPickerSelectionContinuous({ rows }, failures, "step");
  	return failures;
  };

  test("a boxed picker needs an unbroken selection bar", () => {
  	const good = row("│ ▸ one   │", "#111111");
  	assert.deepEqual(check(good), []);
  	const broken = row("│ ▸ one   │", "#111111");
  	broken.cells[5].bg = "#222222";
  	assert.match(check(broken)[0], /discontinuity/);
  });

  test("an inline picker needs exactly one marked row", () => {
  	assert.deepEqual(check(row("→ one"), row("  two")), []);
  	assert.deepEqual(check(row("› one", "#111111"), row("  two")), []);
  	assert.match(check(row("  one"), row("  two"))[0], /not found/);
  	assert.match(check(row("→ one"), row("→ two"))[0], /2 selected rows/);
  });

  test("an inline selection bar must not break", () => {
  	const broken = row("› one", "#111111");
  	broken.cells[3].bg = "#222222";
  	assert.match(check(broken)[0], /discontinuity/);
  });
  ```

  Run `node --test --test-name-pattern "inline markers" tests/tools/menu-parity.test.mjs` and `node --test tests/tools/native-tui-qa.test.mjs`. The first fails with "did not open a recognizable model picker"; the second fails to link because nothing is exported.
- **Change:**
  1. `tools/storybook/menu-parity.mjs` ~470: the first selected row is the first line containing `▸` or starting with `→ `; the current marker is `●` or `✓`.
  2. `tools/native-tui-qa.mjs` ~547: export the function and guard `main()` (~907) with the `import.meta.url` check `menu-parity.mjs` ends with. A `▸` row keeps today's rule. Otherwise count rows whose first cell is `→` or `›` followed by a space: exactly one is right. If its marker has a background, every cell through the last nonblank one must share it. Core gives `→` rows no background, so do not require one.
  3. `tests/tools/native-tui-real-rpc-e2e.test.mjs` ~330–349: wait for the regular expressions `/Select Theme|Select a theme/`, `/(▸|→ {1,3}✓?) ?light/` and `/(▸|→ {1,3}✓?) ?e2e-amber/`. `waitFor` already takes a `RegExp`. Use the same pattern in the "Esc closes the picker" assertion.
- **Gates:** `node --test tests/tools/menu-parity.test.mjs tests/tools/native-tui-qa.test.mjs`, `npm run test:native-tui-e2e`, `npm run test:native-tui-visual`.
- **Fences:** no Go change, and no change to what `/resume`, `/tree`, `/fork` or `/settings` parity checks require.
- **Commit:** `test(native-tui): accept inline and boxed picker markers in the gates`
- **Criteria:**
  - **c1:** Both marker styles pass `/model` parity, and a wrong first row still fails in both.
  - **c2:** The visual check accepts one inline marked row, and rejects none, two, or a broken selection bar.
  - **c3:** The menu-parity and real-RPC suites still pass against today's boxed pickers, and the visual check has no failure that the unchanged tree lacks.

### Task s3: Draw all nine pickers in Core's inline layout

- **Status:** Shipped in `2502b798e5` (`feat(native-tui): render pickers in Pi's inline layout`).
- **After:** item-design-design-owner-decisions
- **Seat:** build
- **Waits on questions:** none
- **Settled, do not re-open** ([inline style](./owner-decisions.md#inline-style-the-default)): each picker copies the line order, rule color and markers of its Core component, and **the component is the authority**, not the table here. Rows shown at most: `/model` 10, `/scoped-models` 8, `/settings` 10, `/theme` 10, `/thinking` all, `/resume` 10, `/tree` half the terminal height and at least 5, `/fork` 10 messages, `/history` 10. `/history` uses the `/thinking` order without the key-cycling hint. On short terminals the row list shrinks first, down to one row, then blank lines go; the selected row stays visible.
- **Contract with s4:** `func (p *pickerOverlay) InlineLines(pal ThemePalette, cols, rows, maxLines int) []string` in new `picker_inline.go`. `rows` is the terminal height (for `/tree`), and `maxLines` is the space available. It returns at most `maxLines` lines, each at most `cols` wide, and changes no picker state.
- **Layouts,** top to bottom, `·` marking a blank line. Rule color is `pal.EditorBorderFg` except in `/resume`, which uses `pal.AccentFg`:

  | Picker | Lines | Row marker / current marker |
  | :--- | :--- | :--- |
  | `/model` | rule · hint · search · rows · keys, rule | `→ ` / `✓ ` |
  | `/scoped-models` | rule · title, "Session-only…" · search · rows · `Model Name:` · keys, rule | `→ ` / `✓ ` when enabled |
  | `/settings` | rule, search · rows · keys, rule | `→ ` / none |
  | `/theme` | rule, title · description · rows · keys, rule | `→ ` / `✓ ` |
  | `/thinking` | rule · title · cycling hint · search · rows · keys, rule | `→ ` / `✓ ` |
  | `/resume` | · rule · header, two key lines · search · rows · rule | `› ` / none |
  | `/tree` | · rule, title, key lines, `Type to search:`, rule · rows, count · rule | `› ` / Core's `• ` for the active path |
  | `/fork` | · title, description · rule · messages (three lines each) · rule | `› ` / none |
  | `/history` | rule · title · search · rows · keys, rule | `→ ` / none |

  A `  (i/n)` line follows the rows when some are hidden, and always in `/tree`. Core centers the selection: the first row shown is `clamp(selected − shown/2, 0, n − shown)`.
- **Decided here, from the design:**
  - **Hint lines use Core's words exactly,** with the keys taken from the user's bindings, because hint lines are picker chrome and lockstep allows no chrome difference. Native does not handle every key they name: `Ctrl+S` in `/model` and `/thinking`, the bulk, reorder and save keys in `/scoped-models`, sort and path in `/resume`, and Space in `/settings`. The design also says keys do not change, so **do not add handlers.** s5 lists these keys in the reference page.
  - **A native-only key** (for example `/tree`'s) is appended to the last hint line after ` · `, and is the first text cut when the line is too long.
  - **`/theme` keeps type-to-filter.** Core's submenu has no search line, so draw one below the description only while the query is not empty.
  - **`/model` always shows the "Only showing models…" hint.** Core's scope line belongs to a Tab switch that Native lacks.
  - **The initially selected row does not change,** including in `/fork`, where Core starts on the newest message.
  - **`/settings` has no description line,** because Native's rows have no descriptions. Lockstep will report that as a text difference.
- **States to cover:** no matches (Core's words); `/resume` rename mode, which replaces the whole body; delete confirmation and notices, which replace the first `/resume` key line; `/tree` label editing, which replaces the list; `/tree` notices, on the hint line; the `/tree` filter mode, in the count line as Core shows it.
- **Tests first:** add the file [below](#s3-test-file). Run `cd yolo-packs/pi-native-tui/src && go test -mod=vendor ./cmd/pi-native-tui -run TestInlinePicker`. It does not compile until `InlineLines` exists; with a stub returning `nil`, all four tests fail. Then add tests in the same file, red first, for the two input modes, the delete confirmation, and an empty list. Read the expected lines from the component before writing the code.
- **Cheap and yours:** one layout function per picker or a table of line specs. Below the size the tests cover (9 lines), drop title and hint lines before the search line; never drop the selected row. The design does not cover that size.
- **Gates:** the command above, and `cd yolo-packs/pi-native-tui/src && go vet -mod=vendor ./cmd/pi-native-tui`.
- **Fences:** do not call `InlineLines` from `app.go`; do not change `pickerOverlay.View`, item builders, or key handling. Convert the item titles' `● `, `[x] `, `[ ] ` and the `current` descriptions to markers inside the renderer, because the box still needs them as they are.
- **Commit:** `feat(native-tui): render pickers in Pi's inline layout`
- **Criteria:**
  - **c1:** All nine pickers match the tested line order, rule width, rule color and markers at 100 by 40.
  - **c2:** Row limits and the `(i/n)` line match Core for lists longer than the limit.
  - **c3:** Output never exceeds `maxLines`; rows go before blank lines; the selected row is always shown.
  - **c4:** Rename, label editing, delete confirmation and empty lists appear where the Core component puts them.

#### s3 test file

`picker_inline_test.go`:

```go
package main

import (
	"fmt"
	"image/color"
	"strings"
	"testing"

	"charm.land/lipgloss/v2"

	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

const (
	wantRule = "─" // a full-width rule
	wantRow  = "*" // a list row: any nonblank text
)

func inlineModels(n int) []rpc.ModelInfo {
	models := make([]rpc.ModelInfo, n)
	for i := range models {
		models[i] = rpc.ModelInfo{Provider: "prov", ID: fmt.Sprintf("model-%02d", i), Name: fmt.Sprintf("Model %02d", i)}
	}
	return models
}

// inlineTestPicker builds each picker the way app.go does, with n rows where the count is free.
func inlineTestPicker(t *testing.T, kind pickerKind, n int) *pickerOverlay {
	t.Helper()
	models := inlineModels(n)
	switch kind {
	case pickerModel:
		return newPickerOverlay(kind, "Select Model", buildModelPickerItems(models, &models[0]), 100, 40, true)
	case pickerScopedModels:
		return newPickerOverlay(kind, "Scoped Models", buildScopedModelPickerItems(models, []string{"prov/model-00"}), 100, 40, true)
	case pickerSettings:
		return newPickerOverlay(kind, "Settings", buildSettingsPickerItems(rpc.SessionState{}, defaultLocalSettings()), 100, 40, true)
	case pickerThinking:
		return newPickerOverlay(kind, "Thinking Level", buildThinkingPickerItems([]string{"off", "low", "high"}, "off"), 100, 40, true)
	case pickerTheme:
		return newPickerOverlay(kind, "Select Theme", []pickerItem{
			{id: "dark", title: "dark", desc: "built-in · current"}, {id: "light", title: "light", desc: "built-in"},
		}, 100, 40, true)
	case pickerResume:
		p := newResumeTestPicker("")
		p.SetSize(100, 40)
		return p
	case pickerTree:
		p := newTreePicker(&sessionTreeState{nodes: []rpc.SessionTreeNode{treeMsg("u1", "user", "only", "2024-05-01T10:00:00Z")}, leafID: "u1"})
		p.SetSize(100, 40)
		return p
	case pickerFork:
		msgs := make([]rpc.ForkMessage, n)
		for i := range msgs {
			msgs[i] = rpc.ForkMessage{EntryID: fmt.Sprintf("e%d", i), Text: fmt.Sprintf("message %02d", i)}
		}
		return newPickerOverlay(kind, "Fork from Message", buildForkPickerItems(msgs), 100, 40, true)
	case pickerHistory:
		hist := make([]string, n)
		for i := range hist {
			hist[i] = fmt.Sprintf("prompt %02d", i)
		}
		return newPickerOverlay(kind, "Prompt History", buildHistoryPickerItems(hist), 100, 40, true)
	}
	t.Fatalf("unknown picker kind %q", kind)
	return nil
}

func plainInline(p *pickerOverlay, cols, rows, maxLines int) []string {
	lines := p.InlineLines(DefaultPalette(true), cols, rows, maxLines)
	for i := range lines {
		lines[i] = strings.TrimRight(stripTestANSI(lines[i]), " ")
	}
	return lines
}

func TestInlinePickersCopyCoreLayout(t *testing.T) {
	rule := strings.Repeat("─", 100)
	cases := []struct {
		kind pickerKind
		want []string
	}{
		{pickerModel, []string{wantRule, "", "Only showing models from configured providers.", "", "> ", "", "→ ✓ ", "    ", "", "  Enter", wantRule}},
		{pickerScopedModels, []string{wantRule, "", "Model Configuration", "Session-only.", "", "> ", "", "→ ✓ ", "    ", "", "  Model Name: Model 00", "", "  Enter", wantRule}},
		{pickerSettings, []string{wantRule, "> ", "", "→ Thinking Level", wantRow, wantRow, wantRow, wantRow, wantRow, wantRow, wantRow, wantRow, wantRow, "", "  Type to search", wantRule}},
		{pickerThinking, []string{wantRule, "", "Thinking Level", "", "Shift+Tab cycles thinking levels in-session", "", "> ", "", "→ ✓ off", "    low", "    high", "", "  Enter", wantRule}},
		{pickerTheme, []string{wantRule, "Theme", "", "Select a theme", "", "→ ✓ dark", "    light", "", "  enter", wantRule}},
		{pickerResume, []string{"", wantRule, "", "Resume Session (Current Folder)", wantRow, wantRow, "", "> ", "", "› Alpha work", wantRow, wantRow, "", wantRule}},
		{pickerTree, []string{"", wantRule, "   Session Tree", "  ", "  Type to search:", wantRule, "", "› ", "  (1/1)", "", wantRule}},
		{pickerFork, []string{"", " Fork from Message", " Select a user message to copy the active path up to that point into a new session", "", wantRule, "", "› message 00", "  Message 1 of 2", "", "  message 01", "  Message 2 of 2", "", "", wantRule}},
		{pickerHistory, []string{wantRule, "", "Prompt History", "", "> ", "", "→ prompt 01", "  prompt 00", "", "  Enter", wantRule}},
	}
	for _, tc := range cases {
		t.Run(string(tc.kind), func(t *testing.T) {
			got := plainInline(inlineTestPicker(t, tc.kind, 2), 100, 40, 38)
			ok := len(got) == len(tc.want)
			for i := 0; ok && i < len(got); i++ {
				switch tc.want[i] {
				case wantRule:
					ok = got[i] == rule
				case "":
					ok = got[i] == ""
				case wantRow:
					ok = got[i] != "" && got[i] != rule
				default:
					ok = strings.HasPrefix(got[i]+" ", tc.want[i])
				}
				if !ok {
					t.Errorf("line %d = %q, want %q", i, got[i], tc.want[i])
				}
			}
			if !ok {
				t.Fatalf("got %d lines, want %d:\n%s", len(got), len(tc.want), strings.Join(got, "\n"))
			}
		})
	}
}

func TestInlinePickerRuleColors(t *testing.T) {
	pal := DefaultPalette(true)
	pal.EditorBorderFg, pal.BorderFg, pal.AccentFg = lipgloss.Color("#010101"), lipgloss.Color("#020202"), lipgloss.Color("#030303")
	for kind, want := range map[pickerKind]color.Color{pickerModel: pal.EditorBorderFg, pickerTree: pal.EditorBorderFg, pickerResume: pal.AccentFg} {
		rule := lipgloss.NewStyle().Foreground(want).Render(strings.Repeat("─", 100))
		if got := inlineTestPicker(t, kind, 2).InlineLines(pal, 100, 40, 38); !strings.Contains(strings.Join(got, "\n"), rule) {
			t.Errorf("%s: no rule in the component's color", kind)
		}
	}
}

func TestInlinePickerRowLimits(t *testing.T) {
	for kind, limit := range map[pickerKind]int{pickerModel: 10, pickerScopedModels: 8, pickerFork: 10, pickerHistory: 10} {
		p := inlineTestPicker(t, kind, 30)
		p.cursor = 15
		joined := strings.Join(plainInline(p, 100, 60, 58), "\n")
		rows := 0
		for i := 0; i < 30; i++ {
			for _, name := range []string{"prov/model-%02d", "message %02d\n", "prompt %02d\n"} {
				if strings.Contains(joined, fmt.Sprintf(name, i)) {
					rows++
				}
			}
		}
		if rows != limit || !strings.Contains(joined, "  (16/30)") {
			t.Errorf("%s: %d rows shown, want %d with a (16/30) line:\n%s", kind, rows, limit, joined)
		}
	}
}

func TestInlinePickersShrinkRowsBeforeBlankLines(t *testing.T) {
	for _, kind := range []pickerKind{pickerModel, pickerScopedModels, pickerSettings, pickerThinking, pickerTheme, pickerResume, pickerTree, pickerFork, pickerHistory} {
		p := inlineTestPicker(t, kind, 30)
		p.cursor = len(p.filtered) - 1
		full := plainInline(p, 100, 40, 38)
		if len(full) < 9 {
			t.Fatalf("%s: only %d lines at full size", kind, len(full))
		}
		blanks := func(lines []string) (n int) {
			for _, l := range lines {
				if l == "" {
					n++
				}
			}
			return n
		}
		for budget := len(full); budget >= 9; budget-- {
			got := plainInline(p, 100, 40, budget)
			joined := strings.Join(got, "\n")
			if len(got) > budget {
				t.Fatalf("%s: %d lines for a budget of %d", kind, len(got), budget)
			}
			if !strings.Contains(joined, "→ ") && !strings.Contains(joined, "› ") {
				t.Fatalf("%s: selected row hidden at budget %d:\n%s", kind, budget, joined)
			}
			// One line below full size, a list with rows to spare gives up a row, not a blank line.
			if kind == pickerModel && budget == len(full)-1 && blanks(got) != blanks(full) {
				t.Fatalf("a blank line went before the row list shrank:\n%s", joined)
			}
		}
	}
}
```

### Task s4: Put inline pickers in the editor's place, with an opt-in box

- **Status:** Shipped in `6ea07d9ce7` (`feat(native-tui): draw pickers inline by default, with an opt-in box`), followed by Task s5 in `81806978cd`. Subsequent Lockstep Wave 3 commit `d5efa217dd` (`feat(native-tui): Lockstep Wave 3 inline picker and autocomplete parity`) intentionally changed `/history` to print `"All transcript history is already visible."` and keep the editor open to match Pi Core (removing `pickerHistory` from `allPickerKinds` in `picker_placement_test.go` and adding `TestHistorySlashCommandPrintsCoreStatus`), and marked the `pickerStyle` row `searchOnly` while `pickerStyle` is `"inline"`. Pending owner ruling on [OQ-SB2](./owner-decisions.md#OQ-SB2) on whether `d5efa217dd` stands as final so `item-owner-decisions-s4` closes as `resolved-elsewhere` (no further code change; do not revert `d5efa217dd`) or reopens for follow-up code.
- **After:** s2, s3
- **Seat:** tricky
- **Waits on questions:** [OQ-SB2](./owner-decisions.md#OQ-SB2)
- **Settled, do not re-open** ([inline](./owner-decisions.md#inline-style-the-default), [modal](./owner-decisions.md#modal-style-opt-in)):
  - Opening replaces the editor and its two borders at full width. Widgets, the notice line and the footer stay. The transcript shrinks, keeps at least one line, and stays readable. Closing restores the draft, cursor and transcript height. Resizing recomputes and keeps the filter text and selection.
  - Keys, mouse wheel, filtering and precedence do not change.
  - Top-level `pickerStyle` in `<agentDir>/settings.json`, read at startup: `"inline"` (default and when absent) or `"modal"`, which draws today's centered box unchanged. Any other value means inline plus one startup notice naming the key and both values; the file is not changed.
  - A "Picker style" row in `/settings` switches the open picker at once and saves like the other native toggles.
- **Tests first:** add the file [below](#s4-test-file). Run `cd yolo-packs/pi-native-tui/src && go test -mod=vendor ./cmd/pi-native-tui -run 'TestPickersReplaceEditor|TestInlinePickerOnShort|TestModalPickerStyle|TestInvalidPickerStyle|TestPickerStyleRow'`. It does not compile until `localSettings.PickerStyle` and `pickerStyleModal` exist. With only those added, `TestModalPickerStyleKeepsCenteredBox` passes, because the box is today's behavior, and the other four fail.
- **Change:**
  1. `settings.go`: `PickerStyle` in `localSettings`, constants for the two values, and a way for `readLocalSettings` to report an unusable value. `null` and non-strings count as unusable. In `NewApp` (~`app.go:421`), show the notice after the theme is applied.
  2. `picker.go`, `buildSettingsPickerItems`: a `pickerStyle` row before `Theme`, whose value is the current style. This makes 11 rows, so the s3 `/settings` layout gains a `  (1/11)` line: update that expectation, and no other, in this commit.
  3. `app.go`, `handleSettingSelectionLocked` (~2633): a `pickerStyle` case that flips the value, calls `persistSettingLocked`, and recomputes the height.
  4. `computeViewportHeightLocked` (~4121): with an inline picker open, replace `editor height + 2` with the number of `InlineLines`. The picker's budget is the terminal height minus everything else minus one transcript line. Compute the budget in one helper that `View` also uses, so the two cannot disagree.
  5. `View` (~1040–1066): draw `InlineLines` where the top border, editor and bottom border go. Skip the centered layer (~1141). Keep the cursor hidden while any picker is open (~1241). The working status lives in the editor's top border, so it is hidden while an inline picker is open, as in Core.
  6. **Recompute the height after every picker change:** one helper, called at the end of `handlePickerKey`, the wheel route (~853), and each place that sets `a.picker` or sets it to nil: `/history` (~1923), and ~2458, 2475, 2504, 2510, 2562, 2569, 2581, 2590 and 2615. Filtering, label editing, rename, notices and `/resume` reloads all change the line count.
  7. `PgUp` and `PgDn` keep moving by the visible rows minus one, so `listHeight()` must report the inline row count when inline is drawn.
- **Existing tests:** the prototype broke none of the Go tests matching `Picker|Theme|Setting|Resume|Tree|Fork|Chaos|Scoped|Model|Thinking|History|Resize|Cursor|View`. The rest of the package was not run. A test that breaks because it expected the box should set `pickerStyle: "modal"` or be rewritten to the inline behavior, never loosened.
- **Gates:** `npm run test:native-tui`, `npm run test:native-tui-e2e`, `npm run test:native-tui-visual`, `node --test tests/tools/menu-parity.test.mjs`. Then run the binary once in a real terminal, open each picker, resize to 14 rows and back, and close it.
- **Fences:** nothing under `forks/pi`; no change to the autocomplete popup, `/session` or `/hotkeys`; no new key handling. The accepted-difference rules and reference pages are s5.
- **Commit:** `feat(native-tui): draw pickers inline by default, with an opt-in box`
- **Criteria:**
  - **c1:** With no `pickerStyle`, all eight active pickers (`model`, `scoped-models`, `settings`, `thinking`, `theme`, `resume`, `tree`, `fork`) replace the editor, and closing restores the same frame, cursor and viewport height; `/history` prints Pi Core's transcript notice and keeps the editor open (`d5efa217dd`). *(Already satisfied on `main` by `6ea07d9ce7` + `d5efa217dd`.)*
  - **c2:** On a 14-row terminal the selection, filter text and at least one transcript line stay visible, and the frame is never taller than the terminal. *(Already satisfied on `main` by `6ea07d9ce7`.)*
  - **c3:** `modal` draws today's box for all eight active pickers and leaves the transcript height alone. *(Already satisfied on `main` by `6ea07d9ce7` + `d5efa217dd`.)*
  - **c4:** An unusable value draws inline, shows exactly one notice, and leaves the file unchanged. *(Already satisfied on `main` by `6ea07d9ce7`.)*
  - **c5:** The `/settings` row (filtered via `picker style`, or always visible when `pickerStyle` is `"modal"` after `d5efa217dd`) switches the open picker at once, keeps the file's other keys, and survives a restart. *(Already satisfied on `main` by `6ea07d9ce7` + `d5efa217dd`.)*

#### s4 test file

`picker_placement_test.go`:

```go
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"

	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

var allPickerKinds = []pickerKind{pickerModel, pickerScopedModels, pickerSettings, pickerThinking, pickerTheme, pickerResume, pickerTree, pickerFork, pickerHistory}

// placementApp has a 60-line transcript, one history entry, and the draft "my draft" with the
// cursor moved two columns left.
func placementApp(t *testing.T, settings string, cols, rows int) *App {
	t.Helper()
	dir := t.TempDir()
	writeSettings(t, dir, settings)
	app := NewApp(AppConfig{AgentDir: dir})
	app.Update(tea.WindowSizeMsg{Width: cols, Height: rows})
	app.mu.Lock()
	for i := 0; i < 60; i++ {
		app.appendTranscriptNoticeLocked(fmt.Sprintf("transcript line %02d", i), "info")
	}
	app.editor.AddToHistory("an earlier prompt")
	app.mu.Unlock()
	typeText(app, "my draft")
	app.Update(keySpecial(tea.KeyLeft))
	app.Update(keySpecial(tea.KeyLeft))
	return app
}

// openPicker opens a picker through the path the app uses. /history opens from the editor, so its
// draft is empty.
func openPicker(app *App, kind pickerKind) {
	if kind == pickerHistory {
		app.mu.Lock()
		app.editor.SetText("")
		app.mu.Unlock()
		typeText(app, "/history")
		app.Update(keySpecial(tea.KeyEnter))
		return
	}
	models := inlineModels(20)
	app.handlePickerLoaded(pickerLoadedMsg{
		kind: kind, models: models, state: rpc.SessionState{Model: &models[0]}, levels: []string{"off", "low", "high"},
		sessions: resumeTestSessions(), treeNodes: actionTree(), treeLeaf: "u2",
		forkMessages: []rpc.ForkMessage{{EntryID: "e1", Text: "first"}, {EntryID: "e2", Text: "second"}},
	})
}

func viewportHeight(app *App) int {
	app.mu.Lock()
	defer app.mu.Unlock()
	return app.vp.ViewportHeight
}

func TestPickersReplaceEditorByDefault(t *testing.T) {
	for _, kind := range allPickerKinds {
		t.Run(string(kind), func(t *testing.T) {
			app := placementApp(t, `{}`, 100, 40)
			if kind == pickerHistory {
				app.editor.SetText("")
			}
			before := app.View()
			height := viewportHeight(app)

			openPicker(app, kind)
			if app.picker == nil {
				t.Fatal("picker did not open")
			}
			open := renderedView(app)
			if strings.ContainsAny(open, "╭╮╰╯═") || strings.Contains(open, "my draft") {
				t.Fatalf("picker must replace the editor and draw no box:\n%s", open)
			}
			if !strings.Contains(open, "\n"+strings.Repeat("─", 100)) || !strings.Contains(open, "transcript line 59") {
				t.Fatalf("want full-width rules below a readable transcript:\n%s", open)
			}
			if n := strings.Count(open, "\n") + 1; n != 40 {
				t.Fatalf("frame has %d lines, want 40", n)
			}
			if h := viewportHeight(app); h >= height {
				t.Fatalf("viewport height %d did not shrink from %d", h, height)
			}

			app.Update(keySpecial(tea.KeyEscape))
			after := app.View()
			if app.picker != nil || stripTestANSI(after.Content) != stripTestANSI(before.Content) {
				t.Fatalf("closing must restore the frame, got:\n%s", stripTestANSI(after.Content))
			}
			if h := viewportHeight(app); h != height {
				t.Fatalf("viewport height %d, want %d back", h, height)
			}
			if before.Cursor == nil || after.Cursor == nil || before.Cursor.Position != after.Cursor.Position {
				t.Fatalf("cursor moved: before %+v, after %+v", before.Cursor, after.Cursor)
			}
		})
	}
}

func TestInlinePickerOnShortTerminalKeepsSelectionAndTranscript(t *testing.T) {
	app := placementApp(t, `{}`, 100, 40)
	openPicker(app, pickerModel)
	typeText(app, "model")
	for i := 0; i < 12; i++ {
		app.Update(keySpecial(tea.KeyDown))
	}
	app.Update(tea.WindowSizeMsg{Width: 100, Height: 14})
	view := renderedView(app)
	for _, want := range []string{"transcript line 59", "> model", "prov/model-12", "(13/20)"} {
		if !strings.Contains(view, want) {
			t.Fatalf("missing %q after shrinking to 14 rows:\n%s", want, view)
		}
	}
	if n := strings.Count(view, "\n") + 1; n != 14 {
		t.Fatalf("frame has %d lines, want 14", n)
	}
}

func TestModalPickerStyleKeepsCenteredBox(t *testing.T) {
	for _, kind := range allPickerKinds {
		app := placementApp(t, `{"pickerStyle":"modal"}`, 100, 40)
		height := viewportHeight(app)
		openPicker(app, kind)
		view := renderedView(app)
		if !strings.Contains(view, "╭") || !strings.Contains(view, "═") || !strings.Contains(view, "▸ ") {
			t.Errorf("%s: want the centered box over the editor:\n%s", kind, view)
		}
		if h := viewportHeight(app); h != height {
			t.Errorf("%s: the box must not change the transcript height (%d, was %d)", kind, h, height)
		}
	}
}

func TestInvalidPickerStyleIsInlineWithOneNotice(t *testing.T) {
	for _, value := range []string{`"popup"`, `true`, `null`} {
		body := `{"pickerStyle":` + value + `}`
		app := placementApp(t, body, 100, 90)
		view := renderedView(app)
		if strings.Count(view, "pickerStyle") != 1 || !strings.Contains(view, `"inline"`) || !strings.Contains(view, `"modal"`) {
			t.Errorf("%s: want one notice naming the key and both values:\n%s", value, view)
		}
		openPicker(app, pickerModel)
		if strings.Contains(renderedView(app), "╭") {
			t.Errorf("%s: want the inline style", value)
		}
		if raw, _ := os.ReadFile(filepath.Join(app.agentDir, "settings.json")); string(raw) != body {
			t.Errorf("settings.json changed to %s", raw)
		}
	}
	for _, body := range []string{`{}`, `{"pickerStyle":"inline"}`, `{"pickerStyle":"modal"}`} {
		if strings.Contains(renderedView(placementApp(t, body, 100, 90)), "pickerStyle") {
			t.Errorf("%s: unexpected notice", body)
		}
	}
}

func TestPickerStyleRowSwitchesOpenPickerAndPersists(t *testing.T) {
	app := placementApp(t, `{"theme":"dark"}`, 100, 40)
	height := viewportHeight(app)
	openPicker(app, pickerSettings)
	typeText(app, "picker style")
	app.Update(keySpecial(tea.KeyEnter))
	if view := renderedView(app); !strings.Contains(view, "╭") || viewportHeight(app) != height {
		t.Fatalf("Enter must switch the open picker to the box at once:\n%s", view)
	}
	raw, err := os.ReadFile(filepath.Join(app.agentDir, "settings.json"))
	var saved map[string]any
	if err != nil || json.Unmarshal(raw, &saved) != nil || saved["pickerStyle"] != "modal" || saved["theme"] != "dark" {
		t.Fatalf("settings.json = %s (%v)", raw, err)
	}
	if got := readLocalSettings(app.agentDir).PickerStyle; got != pickerStyleModal {
		t.Fatalf("after restart PickerStyle = %q", got)
	}
	app.Update(keySpecial(tea.KeyEnter))
	if strings.Contains(renderedView(app), "╭") {
		t.Fatal("a second Enter must switch back to inline")
	}
}
```

### Task s5: Delete the picker exceptions and update the gallery and reference pages

- **Status:** Shipped in `81806978cd` (`docs(native-tui): retire the picker exceptions and document pickerStyle`).
- **After:** s4
- **Seat:** build
- **Waits on questions:** none
- **Settled, do not re-open** ([parity rules](./owner-decisions.md#parity-rules-and-gates)): delete both `component-chrome` rules but keep the rule class; add no picker-chrome rule to the lockstep allow-list; take the picker scenarios out of `overlay-editor-border-double-line`, where C06 keeps it; row-text differences are reported and never excused.
- **Tests first:** add this to `tests/tools/lockstep-parity.test.mjs`, which already imports `readFileSync`. It fails today at the first assertion, listing the two `component-chrome` rules.

  ```js
  test("no accepted-difference rule covers picker chrome", () => {
  	const read = (path) => JSON.parse(readFileSync(new URL(`../../tools/storybook/${path}`, import.meta.url), "utf8"));
  	assert.deepEqual(read("accepted-diffs.json").rules.filter((r) => r.class === "component-chrome"), []);
  	const rules = read("lockstep/accepted-diffs.json").rules;
  	const overlay = rules.find((r) => r.id === "overlay-editor-border-double-line");
  	assert.deepEqual(overlay.scenarios, ["C06-hotkeys-menu"]);
  	const pickers = /^C(0[1-57]|09|10)-/;
  	assert.deepEqual(rules.filter((r) => r.scenarios.some((s) => pickers.test(s))).map((r) => r.id), []);
  });
  ```

- **Change:**
  1. `tools/storybook/accepted-diffs.json`: remove `picker-box-chrome-pty` and `resume-picker-box-chrome-pty`. Leave `diff.mjs` and its `component-chrome` tests alone.
  2. `tools/storybook/lockstep/accepted-diffs.json`: reduce that rule's `scenarios` to `C06-hotkeys-menu`.
  3. `src/cmd/storybook-runner/main.go`, `renderPickerStory` (~166) and its story (~324): keep `go-picker-model-<w>` as the default and draw it inline, and add `go-picker-model-modal-<w>` titled as the opt-in `pickerStyle: "modal"` box. This binary cannot import the app's `main` package, so it draws a stand-in, as it does today; correct its `Note`, which calls the box the real one.
  4. Run `npm run storybook:pty-frames`, then `npm run storybook:build`. No gate reads these captures, so look at the gallery's `/model` and `/resume` screens yourself.
  5. Reference pages: `docs/reference/ui-storybook.md` (~79, and the gate section from ~94); in `docs/reference/native-tui-daily-driver/`, the [index page](../reference/native-tui-daily-driver/README.md), `daily-driver-workflows.md` (~37, 53–56), `power-user-navigation.md` (~37, 48, 66), `activity-and-mouse.md` (~65), `themes.md` (~56) and `e2e-and-chaos-testing.md` (~84). Describe the inline default, `pickerStyle`, its values, and the invalid-value notice. List the keys that Core's hint lines name and Native does not handle.
  6. `docs/research/native-tui-lockstep-baseline.md`, N5: note that the picker part is fixed and give the commit. Autocomplete is still open there.
- **Lockstep run:** `npm run storybook:lockstep -- --only C`. For C01 to C05, C07 and C10, read the report and confirm that nothing listed is a rule, blank line, title, search line, hint, row count or marker. The command may still exit non-zero for row text, for the footer, or for C09, which Core does not have. A chrome difference is an s3 or s4 defect: fix it in `picker_inline.go` or `app.go` with a failing Go test first, and never with a rule.
- **Gates:** `node --test tests/tools/lockstep-parity.test.mjs tests/tools/storybook-diff.test.mjs tests/tools/storybook.test.mjs`, `npm run storybook:check`, and `npm run test:native-tui` if Go code changed.
- **Fences:** no edit under `forks/pi`; no new accepted-difference rule; no change to C06 or C08.
- **Commit:** `docs(native-tui): retire the picker exceptions and document pickerStyle`
- **Report:** for each of the seven scenarios, the difference count and what the remaining differences are.
- **Criteria:**
  - **c1:** Both `component-chrome` rules are gone, the class still validates, and no lockstep rule names a picker scenario.
  - **c2:** C01 to C05, C07 and C10 show no picker-chrome difference, and every remaining difference is listed.
  - **c3:** The gallery shows the inline picker as the default and labels the box as opt-in.
  - **c4:** `npm run storybook:check` passes, and the reference pages describe the default, the setting and the unhandled hint keys.

## Owner steps, not tasks

These start after s1 lands. No task waits for them, and no implementer performs them ([who does what](./owner-decisions.md#what-gets-built-and-who-does-the-rest)):

1. Run the offline backtest, and stop if no route shows eligible compactions.
2. Name one or two routes from its report.
3. Probe each one live, with `--pi-root` pointing at the installed `coding-agent` package.
4. Copy each passing record into `<agentDir>/cached-compaction-routes.json`, and set `compaction.cached.enabled: true` in the owner's own settings.

The commands are in the [design](./owner-decisions.md#cached-compaction-route-rollout).

## Don't

- Don't make the probe print a compiled build's id while still running source. It would approve code it never tested.
- Don't build `forks/pi` inside a test. The fixture needs only the files the probe imports.
- Don't make the inline picker a layer over the editor. The transcript would not shrink, and the editor would show below a short picker.
- Don't change Core's selectors, or teach Core about `pickerStyle`. It already keeps unknown keys.
- Don't graduate or delete the design when s5 lands. The owner's steps are still open.

## Blockers

None.
