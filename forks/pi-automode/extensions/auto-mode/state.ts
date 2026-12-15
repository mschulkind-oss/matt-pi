import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DENIAL_HISTORY_LIMIT } from "./constants.ts";
import { describeConfiguredClassifier } from "./model.ts";
import type { AutoModeState, DenialRecord, EffectiveConfig } from "./types.ts";
import { safeJson, truncateMiddle } from "./utils.ts";

export function pushDenial(state: AutoModeState, denial: DenialRecord): void {
  state.recentDenials = [
    ...state.recentDenials.slice(-(DENIAL_HISTORY_LIMIT - 1)),
    denial,
  ];
}

export function statusLine(
  config: EffectiveConfig,
  state: AutoModeState,
): string {
  const enabled = state.enabledOverride ?? config.enabled;
  const circle = enabled ? "●" : "○";
  const allowed = state.checkedActions - state.blockedActions;
  const classifier = state.classifierAllowed > 0 || state.classifierDenied > 0
    ? ` ca:${state.classifierAllowed} cd:${state.classifierDenied}`
    : "";
  return `AM ${circle}${enabled ? "" : " manual"} a:${allowed} d:${state.blockedActions}${classifier}`;
}

/** Raw provider errors stay in user-visible status and local logs, not inspection. */
export function classifierStatusLines(
  config: EffectiveConfig,
  state: AutoModeState,
  sessionModel?: { provider: string },
  includeFailureReasons = false,
): string[] {
  const failures = state.lastClassifier?.failures ?? [];
  return [
    `classifier: ${describeConfiguredClassifier(config, sessionModel)}`,
    `classifier fallbacks: ${config.classifierFallbackModels.join(" → ") || "none"}`,
    `last classifier model: ${state.lastClassifier?.model ?? "none"}`,
    `last classifier failures: ${failures.length === 0 ? "none" : failures.map(
      (failure) => `${failure.model} (${includeFailureReasons ? failure.reason : failure.kind})`,
    ).join(" → ")}`,
  ];
}

export function statusText(
  config: EffectiveConfig,
  state: AutoModeState,
  sessionModel?: { provider: string },
): string {
  return [
    `enabled: ${(state.enabledOverride ?? config.enabled) ? "yes" : "no"}`,
    `approval mode: ${(state.enabledOverride ?? config.enabled) ? "automatic review" : "manual approval"}`,
    ...classifierStatusLines(config, state, sessionModel, true),
    `classifier reasoning: ${config.classifierReasoningLevel ?? "server default"}`,
    `checked actions: ${state.checkedActions}`,
    `blocked actions: ${state.blockedActions}`,
    `classifier allowed: ${state.classifierAllowed}`,
    `classifier denied: ${state.classifierDenied}`,
    `permissions.deny rules: ${config.permissionDeny.length}`,
    `permissions.ask rules: ${config.permissionAsk.length}`,
    `permissions.allow rules: ${config.permissionAllow.length}`,
    `environment entries: ${config.environment.length}`,
    `allow entries: ${config.allow.length}`,
    `soft_deny entries: ${config.softDeny.length}`,
    `hard_deny entries: ${config.hardDeny.length}`,
    `last decision: ${state.lastDecision ?? "none"}`,
    `last reason: ${state.lastReason ?? "none"}`,
  ].join("\n");
}

export function formatDenials(state: AutoModeState): string {
  if (state.recentDenials.length === 0) return "No recent auto-mode denials.";
  return state.recentDenials
    .slice()
    .reverse()
    .map(
      (denial) =>
        `${
          new Date(denial.timestamp).toLocaleTimeString()
        } ${denial.kind} ${denial.toolName}: ${denial.reason}\n  ${
          truncateMiddle(denial.action, 300)
        }`,
    )
    .join("\n\n");
}

export function actionSummary(
  toolName: string,
  input: Record<string, unknown>,
): string {
  return `${toolName} ${safeJson(input, 6000)}`;
}

export function restoreState(ctx: ExtensionContext): AutoModeState {
  const entries = ctx.sessionManager.getBranch();
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i] as {
      type?: string;
      customType?: string;
      data?: Partial<AutoModeState>;
    };
    if (
      entry.type !== "custom" ||
      entry.customType !== "pi-automode-state"
    ) {
      continue;
    }
    const data = entry.data;
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return { checkedActions: 0, blockedActions: 0, classifierAllowed: 0,
        classifierDenied: 0, recentDenials: [], enabledOverride: false };
    }
    const enabledOverride = data.enabledOverride === undefined
      ? undefined : typeof data.enabledOverride === "boolean" ? data.enabledOverride : false;
    return {
      enabledOverride,
      lastDecision: data.lastDecision,
      lastReason: data.lastReason,
      lastClassifier: data.lastClassifier,
      checkedActions: data.checkedActions ?? 0,
      blockedActions: data.blockedActions ?? 0,
      classifierAllowed: data.classifierAllowed ?? 0,
      classifierDenied: data.classifierDenied ?? 0,
      recentDenials: Array.isArray(data.recentDenials)
        ? data.recentDenials.slice(-DENIAL_HISTORY_LIMIT)
        : [],
    };
  }
  return { checkedActions: 0, blockedActions: 0, classifierAllowed: 0, classifierDenied: 0, recentDenials: [] };
}
