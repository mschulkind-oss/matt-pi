import "./perf-resolver.mjs";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { evaluateTier1Budget, TIER1_BASELINE_CEILINGS } from "./budgets.mjs";
import { withCounterScope } from "./counter-scope.mjs";
import { createHeadlessTuiSession } from "./headless-driver.mjs";

const { Markdown, Text } = await import("@earendil-works/pi-tui");
const { getMarkdownTheme } = await import("@earendil-works/pi-coding-agent");
const { SubagentFleetStatus } = await import("../../forks/pi-subagents/src/tui/fleet-status.ts");
const { resolveModelDisplayName } = await import("../../forks/pi-subagents/src/matt-pi/fleet/model-names.ts");

let sharedSession;

before(async () => {
  sharedSession = await createHeadlessTuiSession({
    turns: [
      {
        chunks: [
          "# Architecture Overview\n\n",
          "```ts\nexport function renderFrame(width: number): string[] {\n  return ['ok'];\n}\n```\n",
          "Turn completed deterministically.",
        ],
      },
    ],
  });
  // Warm initial frame and one-time extension caches (including 1s module preload and npm root)
  // before measured Tier 1 scenarios.
  await sharedSession.renderNow();
  await new Promise((r) => setTimeout(r, 1200));
  await sharedSession.renderNow();
});

after(async () => {
  await sharedSession?.dispose();
});

test("Tier 1 Scenario 1: idle-all-extensions", async (t) => {
  // Enable mocked timers for the 3-second simulated idle window so zero wall-clock time elapses.
  const realSetTimeout = globalThis.setTimeout;
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const idleSession = await createHeadlessTuiSession();
  try {
    await idleSession.renderNow();
    // Flush one-time session_start deferred timers (module preload, artifact cleanup,
    // orphaned-run reconciliation, journal connect, global npm root timeout) and let
    // their async fs/import continuations settle before measuring the idle window.
    for (let elapsed = 0; elapsed < 5000; elapsed += 250) {
      t.mock.timers.tick(250);
      await new Promise((r) => setImmediate(r));
    }
    await new Promise((r) => realSetTimeout(r, 50));
    await idleSession.renderNow();

    const { counters } = await withCounterScope(
      {
        tui: idleSession.tui,
        ContainerClass: idleSession.ContainerClass,
      },
      async (scope) => {
        idleSession.setFrameListener(() => scope.recordFrame());
        scope.markIdle(true);
        for (let elapsed = 0; elapsed < 3000; elapsed += 250) {
          t.mock.timers.tick(250);
          await Promise.resolve();
        }
        scope.markIdle(false);
        await idleSession.renderNow();
      },
    );

    const verdict = evaluateTier1Budget("idle-all-extensions", counters);
    assert.equal(verdict.pass, true, `Budget violations: ${verdict.violations.join("; ")}`);
  } finally {
    idleSession.setFrameListener(undefined);
    t.mock.timers.reset();
    await idleSession.dispose();
  }
});

test("Tier 1 Scenario 2: heavy-real-transcript-typing-and-scroll", async () => {
  const mdTheme = getMarkdownTheme();
  const transcriptChildrenCount = 300;
  for (let i = 0; i < transcriptChildrenCount; i++) {
    if (i % 3 === 0) {
      sharedSession.chatContainer.addChild(
        new Markdown(
          `### Turn ${i}\n\n\`\`\`diff\n- const oldVal = ${i};\n+ const newVal = ${i + 1};\n\`\`\`\n`,
          1,
          0,
          mdTheme,
        ),
      );
    } else {
      sharedSession.chatContainer.addChild(
        new Text(`$ bash step ${i}: exit 0 (output line 1\noutput line 2)`, 1, 0),
      );
    }
  }

  // Prime Container.renderVersion() cache and virtual layout before the measured burst.
  await sharedSession.renderNow();

  const { counters } = await withCounterScope(
    {
      tui: sharedSession.tui,
      trackedContainers: [sharedSession.chatContainer],
      ContainerClass: sharedSession.ContainerClass,
    },
    async (scope) => {
      sharedSession.setFrameListener(() => scope.recordFrame());

      // 200 editor keystrokes + periodic footer invalidations + 100 scroll steps.
      for (let i = 0; i < 200; i++) {
        const ch = String.fromCharCode(97 + (i % 26));
        sharedSession.terminal.sendInput(ch);
        if (i % 20 === 0) {
          sharedSession.footer?.invalidate?.();
          await sharedSession.renderNow();
        }
      }

      for (let i = 0; i < 100; i++) {
        const seq = i < 50 ? "\x1b[5~" : "\x1b[6~"; // PageUp then PageDown
        sharedSession.terminal.sendInput(seq);
        if (i % 25 === 0) {
          await sharedSession.renderNow();
        }
      }

      await sharedSession.renderNow();
    },
  );
  sharedSession.setFrameListener(undefined);

  const verdict = evaluateTier1Budget(
    "heavy-real-transcript-typing-and-scroll",
    counters,
    TIER1_BASELINE_CEILINGS["heavy-real-transcript-typing-and-scroll"],
  );
  assert.equal(verdict.pass, true, `Budget violations: ${verdict.violations.join("; ")}`);
});

test("Tier 1 Scenario 3: subagent-fleet-and-supervisor", async () => {
  const models = [
    "anthropic/claude-sonnet-4-6:high",
    "openai-codex/gpt-5.3-codex:medium",
    "google/gemini-2.5-pro:low",
    "deepseek/deepseek-r1:high",
  ];

  // Warm one-time model-names cache before the 200-frame render burst.
  for (const m of models) {
    resolveModelDisplayName(m);
  }

  const runs = Array.from({ length: 20 }, (_, i) => ({
    runId: `run-${i}`,
    agent: `worker-${i % 4}`,
    model: models[i % models.length],
    status: i % 5 === 0 ? "completed" : "running",
    startedAt: 1_700_000_000_000 - i * 1000,
    task: `Inspect module ${i}`,
  }));

  const fakeState = {
    asyncRuns: new Map(runs.map((r) => [r.runId, r])),
    workflows: new Map(),
    getAsyncRuns: () => runs,
    getWorkflows: () => [],
    listActiveRuns: () => runs.filter((r) => r.status === "running"),
  };

  const fleetWidget = new SubagentFleetStatus(fakeState, () => {}, {
    maxRows: 20,
    widgetEnabled: true,
  });

  const { counters } = await withCounterScope(
    {
      tui: sharedSession.tui,
      ContainerClass: sharedSession.ContainerClass,
    },
    async (scope) => {
      for (let frame = 0; frame < 200; frame++) {
        for (const run of runs) {
          resolveModelDisplayName(run.model);
        }
        fleetWidget.invalidate?.();
        scope.recordFrame();
      }
      sharedSession.setFrameListener(() => scope.recordFrame());
      await sharedSession.renderNow();
    },
  );
  sharedSession.setFrameListener(undefined);

  const verdict = evaluateTier1Budget(
    "subagent-fleet-and-supervisor",
    counters,
    TIER1_BASELINE_CEILINGS["subagent-fleet-and-supervisor"],
  );
  assert.equal(verdict.pass, true, `Budget violations: ${verdict.violations.join("; ")}`);
});

test("Tier 1 Scenario 4: streaming-and-turn-boundaries", async () => {
  const { counters } = await withCounterScope(
    {
      tui: sharedSession.tui,
      ContainerClass: sharedSession.ContainerClass,
      SessionManagerClass: sharedSession.SessionManagerClass,
    },
    async (scope) => {
      sharedSession.setFrameListener(() => scope.recordFrame());
      await sharedSession.session.prompt("Summarize the TUI architecture.");
      scope.recordTurnBoundary(1);
      await sharedSession.renderNow();
    },
  );
  sharedSession.setFrameListener(undefined);

  const verdict = evaluateTier1Budget(
    "streaming-and-turn-boundaries",
    counters,
    TIER1_BASELINE_CEILINGS["streaming-and-turn-boundaries"],
  );
  assert.equal(verdict.pass, true, `Budget violations: ${verdict.violations.join("; ")}`);
});
