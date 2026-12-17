// Shared deterministic Tier 1 budget thresholds and pure verdict evaluator.
// Referenced by Tier 1 perf tests (and shared with Tier 2) so limits never drift.

export const TIER1_BUDGETS = Object.freeze({
  "idle-all-extensions": Object.freeze({
    maxIdleRequestRenderCalls: 0,
    maxFsSyncCalls: 0,
    maxFsReaddirCalls: 0,
    maxSpawnCalls: 0,
    minFramesRendered: 1,
  }),
  "heavy-real-transcript-typing-and-scroll": Object.freeze({
    maxChildRenderVersionCalls: 0,
    maxFsSyncCalls: 0,
    maxSpawnCalls: 0,
    minFramesRendered: 1,
  }),
  "subagent-fleet-and-supervisor": Object.freeze({
    maxFsSyncCalls: 0,
    maxFsReaddirCalls: 0,
    maxSpawnCalls: 0,
    minFramesRendered: 1,
  }),
  "streaming-and-turn-boundaries": Object.freeze({
    maxBuildSessionProjectionCallsPerBoundary: 1,
    maxFsSyncCalls: 0,
    maxSpawnCalls: 0,
    minFramesRendered: 1,
  }),
});

// Temporary baseline ratchet ceilings for pre-existing hotspots on main.
// Each override must be ratcheted down to TIER1_BUDGETS (0 / 1) as the underlying hotspot is fixed.
export const TIER1_BASELINE_CEILINGS = Object.freeze({
  "idle-all-extensions": Object.freeze({
    maxFsSyncCalls: 700, // measured 622 on main; ratchet down to 0
    maxFsReaddirCalls: 5, // measured 3 on main; ratchet down to 0
  }),
  "heavy-real-transcript-typing-and-scroll": Object.freeze({
    maxChildRenderVersionCalls: 3000, // measured 3000 on main (10 renders * 300 children); ratchet down to 0
  }),
  "subagent-fleet-and-supervisor": Object.freeze({
    maxFsSyncCalls: 8000, // measured 8000 on main (200 frames * 20 runs * 2 statSync); ratchet down to 0
  }),
  "streaming-and-turn-boundaries": Object.freeze({
    maxBuildSessionProjectionCallsPerBoundary: 5, // measured 5 on main; ratchet down to 1
    maxFsSyncCalls: 100, // measured 68 on main; ratchet down to 0
  }),
});

/**
 * Pure evaluator for Tier 1 structural and resource counters.
 * @param {string} scenarioName
 * @param {Record<string, number>} counters
 * @param {Record<string, number>} [overrides]
 * @returns {{ pass: boolean, violations: string[] }}
 */
export function evaluateTier1Budget(scenarioName, counters, overrides = {}) {
  const baseBudget = TIER1_BUDGETS[scenarioName];
  if (!baseBudget) {
    return {
      pass: false,
      violations: [`Unknown Tier 1 scenario budget: ${scenarioName}`],
    };
  }
  const budget = { ...baseBudget, ...overrides };
  const violations = [];

  if (budget.minFramesRendered !== undefined && (counters.framesRendered ?? 0) < budget.minFramesRendered) {
    violations.push(`framesRendered=${counters.framesRendered ?? 0} < min ${budget.minFramesRendered}`);
  }
  if (budget.maxIdleRequestRenderCalls !== undefined && (counters.idleRequestRenderCalls ?? 0) > budget.maxIdleRequestRenderCalls) {
    violations.push(`idleRequestRenderCalls=${counters.idleRequestRenderCalls} > max ${budget.maxIdleRequestRenderCalls}`);
  }
  if (budget.maxChildRenderVersionCalls !== undefined && (counters.childRenderVersionCalls ?? 0) > budget.maxChildRenderVersionCalls) {
    violations.push(`childRenderVersionCalls=${counters.childRenderVersionCalls} > max ${budget.maxChildRenderVersionCalls}`);
  }
  if (budget.maxFsSyncCalls !== undefined && (counters.fsSyncCalls ?? 0) > budget.maxFsSyncCalls) {
    violations.push(`fsSyncCalls=${counters.fsSyncCalls} > max ${budget.maxFsSyncCalls}`);
  }
  if (budget.maxFsReaddirCalls !== undefined && (counters.fsReaddirCalls ?? 0) > budget.maxFsReaddirCalls) {
    violations.push(`fsReaddirCalls=${counters.fsReaddirCalls} > max ${budget.maxFsReaddirCalls}`);
  }
  if (budget.maxSpawnCalls !== undefined && (counters.spawnCalls ?? 0) > budget.maxSpawnCalls) {
    violations.push(`spawnCalls=${counters.spawnCalls} > max ${budget.maxSpawnCalls}`);
  }
  if (
    budget.maxBuildSessionProjectionCallsPerBoundary !== undefined &&
    (counters.buildSessionProjectionCalls ?? 0) > budget.maxBuildSessionProjectionCallsPerBoundary * Math.max(1, counters.turnBoundaries ?? 1)
  ) {
    const limit = budget.maxBuildSessionProjectionCallsPerBoundary * Math.max(1, counters.turnBoundaries ?? 1);
    violations.push(`buildSessionProjectionCalls=${counters.buildSessionProjectionCalls} > max ${limit}`);
  }

  return {
    pass: violations.length === 0,
    violations,
  };
}

export const FRAME_BUDGETS = Object.freeze({
  target60FpsP95Ms: 16.6,
  target60FpsP99Ms: 33.3,
  target60FpsComponentMs: 4.0,
  floor30FpsP95Ms: 33.3,
  floor30FpsP99Ms: 50.0,
  floor30FpsComponentMs: 8.0,
  jankThresholdMs: 50.0,
  stallThresholdMs: 150.0,
  maxJankCount: 0,
  maxStallCount: 0,
});

function percentile(sortedValues, p) {
  const idx = Math.min(sortedValues.length - 1, Math.max(0, Math.ceil(p * sortedValues.length) - 1));
  return sortedValues[idx];
}

/**
 * Pure 60/30 FPS frame-budget verdict classifier.
 * Missing frame timings fail closed with status "incomplete".
 * @param {number[]} frameTimingsMs
 * @param {{ recorderJankCount?: number, recorderStallCount?: number, maxComponentRenderMs?: number }} [options]
 * @returns {{
 *   status: "60fps-pass" | "30fps-floor" | "fail" | "incomplete",
 *   pass60Fps: boolean,
 *   pass30Fps: boolean,
 *   frameCount: number,
 *   p95Ms: number | null,
 *   p99Ms: number | null,
 *   maxMs: number | null,
 *   jankCount: number,
 *   stallCount: number,
 *   violations: string[],
 * }}
 */
export function evaluateFrameBudget(frameTimingsMs, options = {}) {
  if (!Array.isArray(frameTimingsMs) || frameTimingsMs.length === 0) {
    return {
      status: "incomplete",
      pass60Fps: false,
      pass30Fps: false,
      frameCount: 0,
      p95Ms: null,
      p99Ms: null,
      maxMs: null,
      jankCount: 0,
      stallCount: 0,
      violations: ["No frame timings recorded (status: incomplete)"],
    };
  }

  const valid = frameTimingsMs.filter((v) => typeof v === "number" && Number.isFinite(v) && v >= 0);
  if (valid.length !== frameTimingsMs.length) {
    return {
      status: "incomplete",
      pass60Fps: false,
      pass30Fps: false,
      frameCount: valid.length,
      p95Ms: null,
      p99Ms: null,
      maxMs: null,
      jankCount: 0,
      stallCount: 0,
      violations: ["Invalid frame timing samples recorded (status: incomplete)"],
    };
  }

  const sorted = [...valid].sort((a, b) => a - b);
  const p95Ms = Number(percentile(sorted, 0.95).toFixed(2));
  const p99Ms = Number(percentile(sorted, 0.99).toFixed(2));
  const maxMs = Number(sorted[sorted.length - 1].toFixed(2));

  let frameJank = 0;
  let frameStalls = 0;
  for (const ms of sorted) {
    if (ms >= FRAME_BUDGETS.jankThresholdMs) frameJank++;
    if (ms >= FRAME_BUDGETS.stallThresholdMs) frameStalls++;
  }
  const jankCount = frameJank + (options.recorderJankCount ?? 0);
  const stallCount = frameStalls + (options.recorderStallCount ?? 0);
  const maxComp = options.maxComponentRenderMs;

  const violations = [];
  if (p95Ms > FRAME_BUDGETS.target60FpsP95Ms) {
    violations.push(`p95=${p95Ms}ms > 60fps target ${FRAME_BUDGETS.target60FpsP95Ms}ms`);
  }
  if (p99Ms > FRAME_BUDGETS.target60FpsP99Ms) {
    violations.push(`p99=${p99Ms}ms > 60fps target ${FRAME_BUDGETS.target60FpsP99Ms}ms`);
  }
  if (maxComp !== undefined && maxComp > FRAME_BUDGETS.target60FpsComponentMs) {
    violations.push(`component=${maxComp}ms > 60fps target ${FRAME_BUDGETS.target60FpsComponentMs}ms`);
  }
  if (jankCount > FRAME_BUDGETS.maxJankCount) {
    violations.push(`jank=${jankCount} (>=${FRAME_BUDGETS.jankThresholdMs}ms) > ${FRAME_BUDGETS.maxJankCount}`);
  }
  if (stallCount > FRAME_BUDGETS.maxStallCount) {
    violations.push(`stalls=${stallCount} (>=${FRAME_BUDGETS.stallThresholdMs}ms) > ${FRAME_BUDGETS.maxStallCount}`);
  }

  const pass60Fps = violations.length === 0;
  const pass30Fps =
    p95Ms <= FRAME_BUDGETS.floor30FpsP95Ms &&
    p99Ms <= FRAME_BUDGETS.floor30FpsP99Ms &&
    jankCount <= FRAME_BUDGETS.maxJankCount &&
    stallCount <= FRAME_BUDGETS.maxStallCount &&
    (maxComp === undefined || maxComp <= FRAME_BUDGETS.floor30FpsComponentMs);

  const status = pass60Fps ? "60fps-pass" : pass30Fps ? "30fps-floor" : "fail";

  return {
    status,
    pass60Fps,
    pass30Fps,
    frameCount: sorted.length,
    p95Ms,
    p99Ms,
    maxMs,
    jankCount,
    stallCount,
    violations,
  };
}
