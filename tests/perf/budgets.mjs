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
