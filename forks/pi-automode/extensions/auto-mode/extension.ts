import { realpathSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
  classifierReasoningForConfig,
  defaultClassifyAction,
  serializeClassifierAction,
  withDeterministicRetryDirective,
  withInfraRetryDirective,
} from "./classifier.ts";
import { analyzeBash, type BashAnalysis } from "./bash.ts";
import {
  AUTO_MODE_GUIDANCE,
  MANUAL_MODE_GUIDANCE,
  DEFAULT_ALLOW,
  DEFAULT_ENVIRONMENT,
  DEFAULT_HARD_DENY,
  DEFAULT_PROTECTED_PATHS,
  DEFAULT_SOFT_DENY,
  PATH_BEARING_TOOLS,
  READ_ONLY_TOOLS,
  piGlobalSettingsPaths,
} from "./constants.ts";
import {
  type GlobalConfigPreparation,
  loadEffectiveConfigWithDiagnostics,
  prepareGlobalConfig,
  writeGlobalClassifierModel,
} from "./config.ts";
import { deterministicHardDeny } from "./hard-deny.ts";
import {
  createLogger,
  newDecisionId,
  resolveLogPath,
  type Logger,
} from "./log.ts";
import {
  describeConfiguredClassifier,
  formatModelSpec,
  parseModelSpec,
  resolveConfiguredClassifierSpec,
} from "./model.ts";
import { promptForClassifierModel } from "./model-selector.ts";
import {
  matchesAllowedToolPatterns,
  matchesDeniedPath,
  matchesToolPattern,
  matchingBashCommandText,
  recursiveSearchMayReachDeniedPath,
} from "./permissions.ts";
import {
  extractInputPath,
  isInside,
  isProtectedPath,
  resolvePathForPolicy,
  resolveToolInputPath,
} from "./paths.ts";
import {
  actionSummary,
  formatDenials,
  pushDenial,
  restoreState,
  statusLine,
  statusText,
  classifierStatusLines,
} from "./state.ts";
import { loadedContextFromSystemPromptOptions } from "./transcript.ts";
import type {
  AutoModeState,
  ClassifierReasoningLog,
  ClassifyAction,
  ClassifyResult,
  ConfigLoadResult,
  DecisionKind,
  DenialRecord,
  EffectiveConfig,
} from "./types.ts";
import { safeJson, truncateMiddle } from "./utils.ts";
import { approvalText, requestActionApproval, ManualApprovalQueue, MANUAL_TIMEOUT_MS } from "./matt-pi/manual.ts";
import { actionIdentity, ExactSessionConsent, registryIdentity } from "./matt-pi/exact-consent.ts";

import { getChildApprovalBridge, type ChildApprovalRequest, type ChildIdentity, type RootRegistration } from "./matt-pi/child-approval.ts";

const INSPECT_TOOL = "automode_inspect";
const INSPECTION_ACTIONS = ["status", "config", "defaults", "denials"] as const;
type InspectionAction = (typeof INSPECTION_ACTIONS)[number];

function matchedCommandSummary(command: string | undefined): string | undefined {
  return command ? truncateMiddle(command, 500) : undefined;
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

const EXTENSION_PATH = canonicalPath(fileURLToPath(import.meta.url));
const EXTENSION_ENTRY_PATH = canonicalPath(
  resolve(dirname(EXTENSION_PATH), "../auto-mode.ts"),
);

export function modelVisibleConfigDiagnostics(
  diagnostics: string[],
): string[] {
  return diagnostics.map((diagnostic) =>
    diagnostic.replace(
      /invalid JSON \([\s\S]*\)$/,
      "invalid JSON (parser details omitted from model-visible output)",
    )
  );
}

function projectIsTrusted(
  ctx: { isProjectTrusted?: () => boolean },
): boolean {
  return typeof ctx.isProjectTrusted === "function"
    ? ctx.isProjectTrusted()
    : false;
}

export type PiAutomodeOptions = {
  /** Override config loading in tests. Runtime code uses Pi-owned disk settings. */
  loadConfig?: (cwd: string, projectTrusted: boolean) => EffectiveConfig;
  /** Override classifier calls in tests so unit tests never need a real LLM/API key. */
  classifyAction?: ClassifyAction;
  /** Override classifier-model persistence in tests. Runtime code writes the active global config. */
  saveClassifierModel?: (classifierModel: string) => void;
  /** Override global config migration and path selection in tests. */
  prepareGlobalConfig?: () => GlobalConfigPreparation;
  /** Override the application-owned observability log root in tests. */
  logRoot?: string;
  /** Override the observability log clock in tests. */
  now?: () => Date;
  /** Override Bash analysis in tests. Runtime code uses unbash. */
  analyzeBash?: typeof analyzeBash;
};

type LogCtx = {
  logger: Logger;
  decisionId: string;
  classifierModel?: string;
  reasoning: ClassifierReasoningLog;
  classifier?: ClassifyResult["classifier"];
  delegated?: ChildIdentity & { toolCallId: string; parentToolCallId?: string; cwd: string };
};

/** Append ccusage-compatible usage and optional classifier I/O entries. */
function logClassifierIo(decision: ClassifyResult, log: LogCtx): void {
  if (decision.reasoning) log.reasoning = decision.reasoning;
  else if (decision.io) log.reasoning = decision.io.reasoning;
  log.classifier = decision.classifier;
  if (!log.logger.enabled || !decision.io) return;

  const fallbackProvider = parseModelSpec(decision.io.model)?.provider;
  for (const attempt of decision.io.attempts) {
    const response = attempt.response;
    if (!response) continue;
    const provider = response.provider || fallbackProvider;
    log.logger.append({
      type: "message",
      timestamp: new Date(response.timestamp).toISOString(),
      message: {
        role: "assistant",
        ...(provider ? { provider } : {}),
        ...(response.api ? { api: response.api } : {}),
        model: response.model,
        ...(response.responseId ? { responseId: response.responseId } : {}),
        ...(response.providerResponse ? { providerResponse: response.providerResponse } : {}),
        usage: response.usage,
      },
    });
  }

  if (!log.logger.classifierIo) return;
  log.logger.append({
    type: "classifier",
    ts: new Date().toISOString(),
    decisionId: log.decisionId,
    model: decision.io.model,
    reasoning: decision.io.reasoning,
    prompt: decision.io.prompt,
    attempts: decision.io.attempts,
    durationMs: decision.io.durationMs,
    parsed: {
      decision: decision.decision,
      tier: decision.tier,
      reason: decision.reason,
    },
  });
}

/** Create a Pi extension instance. Default export uses production dependencies. */
export function createPiAutomode(options: PiAutomodeOptions = {}) {
  const classify = options.classifyAction ?? defaultClassifyAction;
  const now = options.now ?? (() => new Date());

  return function piAutomode(pi: ExtensionAPI) {
    const globalConfig = options.prepareGlobalConfig?.() ??
      (options.loadConfig
        ? { status: "current" as const, activePath: piGlobalSettingsPaths()[0] }
        : prepareGlobalConfig());
    const loadConfigWithDiagnostics = (
      cwd: string,
      projectTrusted: boolean,
    ): ConfigLoadResult => {
      const result = options.loadConfig
        ? {
          config: options.loadConfig(cwd, projectTrusted),
          diagnostics: [],
        }
        : loadEffectiveConfigWithDiagnostics(
          cwd,
          projectTrusted,
          globalConfig.activePath,
        );
      return globalConfig.diagnostic
        ? {
          ...result,
          diagnostics: [...result.diagnostics, globalConfig.diagnostic],
        }
        : result;
    };
    const persistClassifierModel = options.saveClassifierModel ??
      ((classifierModel: string) =>
        writeGlobalClassifierModel(classifierModel, globalConfig.activePath));
    const saveClassifierModel = globalConfig.writeBlockedReason
      ? (_classifierModel: string) => {
        throw new Error(globalConfig.writeBlockedReason);
      }
      : persistClassifierModel;
    let loadResult = loadConfigWithDiagnostics(process.cwd(), false);
    let config: EffectiveConfig = loadResult.config;
    let configDiagnostics: string[] = loadResult.diagnostics;
    let state: AutoModeState = {
      checkedActions: 0,
      blockedActions: 0,
      classifierAllowed: 0,
      classifierDenied: 0,
      recentDenials: [],
    };
    // Only a destination-owned before_agent_start supplies instruction evidence.
    // An empty contextFiles array is valid; missing options are not a snapshot.
    let instructionSnapshot: { root: object; cwd: string; text: string } | undefined;
    function clearInstructions(): void {
      instructionSnapshot = undefined;
    }
    let globalConfigNoticeShown = false;
    const sessionConsent = new ExactSessionConsent();
    const manualQueue = new ManualApprovalQueue();
    let toolRevision: string | undefined;
    let consentContext: string | undefined;
    let generation = 0;
    let runtimeActive = true;
    let rootContext: ExtensionContext | undefined;
    let registration: RootRegistration | undefined;
    function activateRoot(): void {
      registration?.activate(async (request, identity, isCurrent) => {
        const ctx = rootContext;
        if (!ctx || !runtimeActive) return { decision: "block", reason: "Root approval unavailable" };
        const result = await evaluateAction(request, ctx, { request, identity, isCurrent });
        return result?.block ? { decision: "block", reason: result.reason } : { decision: "allow" };
      });
    }
    const pendingApprovals = new Set<AbortController>();
    function invalidate(clearConsent = true): void {
      if (clearConsent) sessionConsent.clear();
      generation++;
      registration?.invalidate();
      for (const controller of pendingApprovals) controller.abort();
    }
    function staleBlock(): { block: true; reason: string } {
      // Never touch captured session-bound APIs after runtime replacement.
      return { block: true, reason: blockedToolReason("Approval invalidated by a mode, config, model, or session change") };
    }

    function effectiveConfig(): EffectiveConfig {
      return {
        ...config,
        enabled: state.enabledOverride ?? config.enabled,
      };
    }

    function ownsInspectionTool(): boolean {
      const tool = pi.getAllTools().find(({ name }) => name === INSPECT_TOOL);
      if (!tool) return false;
      const sourcePath = canonicalPath(tool.sourceInfo.path);
      return sourcePath === EXTENSION_PATH || sourcePath === EXTENSION_ENTRY_PATH;
    }

    function persist(): void {
      pi.appendEntry("pi-automode-state", state);
    }

    function updateUi(ctx: ExtensionContext): void {
      if (!ctx.hasUI) return;
      const cfg = effectiveConfig();
      const text = statusLine(cfg, state);
      ctx.ui.setStatus(
        "pi-automode",
        cfg.enabled
          ? ctx.ui.theme.fg("accent", text)
          : ctx.ui.theme.fg("dim", text),
      );
    }

    function inspectAutomode(
      action: InspectionAction,
      ctx: ExtensionContext,
    ): unknown {
      const cfg = effectiveConfig();
      if (action === "status") {
        const status = [
          `enabled: ${cfg.enabled ? "yes" : "no"}`,
          `approval mode: ${cfg.enabled ? "automatic review" : "manual approval"}`,
          ...classifierStatusLines(cfg, state, ctx.model),
          `classifier reasoning: ${cfg.classifierReasoningLevel ?? "server default"}`,
          `checked actions: ${state.checkedActions}`,
          `blocked actions: ${state.blockedActions}`,
          `classifier allowed: ${state.classifierAllowed}`,
          `classifier denied: ${state.classifierDenied}`,
          `permissions.deny rules: ${cfg.permissionDeny.length}`,
          `permissions.ask rules: ${cfg.permissionAsk.length}`,
          `permissions.allow rules: ${cfg.permissionAllow.length}`,
          `environment entries: ${cfg.environment.length}`,
          `allow entries: ${cfg.allow.length}`,
          `soft_deny entries: ${cfg.softDeny.length}`,
          `hard_deny entries: ${cfg.hardDeny.length}`,
          `last decision: ${state.lastDecision ?? "none"}`,
          "last reason: omitted from model-visible inspection",
        ].join("\n");
        return {
          status,
          state: {
            enabledOverride: state.enabledOverride,
            lastDecision: state.lastDecision,
            lastClassifier: state.lastClassifier && {
              model: state.lastClassifier.model,
              failures: state.lastClassifier.failures.map(({ model, kind }) => ({ model, kind })),
            },
            checkedActions: state.checkedActions,
            blockedActions: state.blockedActions,
            classifierAllowed: state.classifierAllowed,
            classifierDenied: state.classifierDenied,
          },
        };
      }
      if (action === "config") {
        return {
          approvalMode: cfg.enabled ? "automatic review" : "manual approval",
          config: cfg,
          logFile: resolveLogPath(
            ctx.sessionManager.getSessionFile?.(),
            ctx.sessionManager.getSessionDir?.() ?? "",
            ctx.sessionManager.getSessionId?.() ?? "unknown",
            ctx.cwd,
            options.logRoot,
            now(),
          ),
          diagnostics: modelVisibleConfigDiagnostics(configDiagnostics),
        };
      }
      if (action === "defaults") {
        return {
          environment: DEFAULT_ENVIRONMENT,
          allow: DEFAULT_ALLOW,
          protectedPaths: DEFAULT_PROTECTED_PATHS,
          soft_deny: DEFAULT_SOFT_DENY,
          hard_deny: DEFAULT_HARD_DENY,
        };
      }
      const denials = state.recentDenials.slice().reverse().map((denial) => ({
        timestamp: denial.timestamp,
        kind: denial.kind,
        toolName: denial.toolName,
      }));
      return {
        summary: denials.length === 0
          ? "No recent auto-mode denials."
          : `${denials.length} recent auto-mode denial(s). Reasons and action payloads are omitted.`,
        denials,
      };
    }

    function blockedToolReason(reason: string): string {
      return `[pi-automode] Action blocked; the tool did not run. ${reason} Do not claim success, rely on effects from this call, or attempt an equivalent workaround. Report the block to the user before continuing with dependent work. Independent work can continue.`;
    }

    function block(
      ctx: ExtensionContext,
      denial: DenialRecord,
      logCtx: LogCtx,
    ): { block: true; reason: string } {
      state.blockedActions += 1;
      state.lastDecision = "block";
      state.lastReason = denial.reason;
      pushDenial(state, denial);
      persist();
      updateUi(ctx);
      if (logCtx.logger.enabled) {
        logCtx.logger.append({
          type: "decision",
          ts: new Date().toISOString(),
          decisionId: logCtx.decisionId,
          delegated: logCtx.delegated,
          sessionId: ctx.sessionManager.getSessionId?.(),
          cwd: ctx.cwd,
          tool: denial.toolName,
          summary: denial.action,
          kind: denial.kind,
          outcome: "block",
          reason: denial.reason,
          classifierModel: logCtx.classifierModel,
          classifier: logCtx.classifier,
          reasoning: logCtx.reasoning,
        });
      }
      if (ctx.hasUI) {
        ctx.ui.notify(
          `Auto mode blocked ${denial.toolName}: ${denial.reason}`,
          "warning",
        );
      }
      return {
        block: true,
        reason: blockedToolReason(denial.reason),
      };
    }

    function allow(
      ctx: ExtensionContext,
      kind: DecisionKind,
      reason: string,
      toolName: string,
      summary: string,
      logCtx: LogCtx,
    ): undefined {
      state.lastDecision = "allow";
      state.lastReason = reason;
      persist();
      updateUi(ctx);
      if (logCtx.logger.enabled) {
        logCtx.logger.append({
          type: "decision",
          ts: new Date().toISOString(),
          decisionId: logCtx.decisionId,
          delegated: logCtx.delegated,
          sessionId: ctx.sessionManager.getSessionId?.(),
          cwd: ctx.cwd,
          tool: toolName,
          summary,
          kind,
          outcome: "allow",
          reason,
          classifierModel: logCtx.classifierModel,
          classifier: logCtx.classifier,
          reasoning: logCtx.reasoning,
        });
      }
      return undefined;
    }

    pi.on("session_start", (_event, ctx) => {
      clearInstructions();
      invalidate();
      registration?.revoke();
      rootContext = ctx;
      runtimeActive = false;
      registration = getChildApprovalBridge().reserveRoot(ctx.sessionManager);
      loadResult = loadConfigWithDiagnostics(
        ctx.cwd,
        projectIsTrusted(ctx),
      );
      config = loadResult.config;
      configDiagnostics = loadResult.diagnostics;
      state = restoreState(ctx);
      runtimeActive = true;
      activateRoot();
      if (
        ctx.hasUI &&
        globalConfig.notification &&
        !globalConfigNoticeShown
      ) {
        ctx.ui.notify(
          globalConfig.notification,
          globalConfig.status === "migrated" ? "info" : "warning",
        );
        globalConfigNoticeShown = true;
      }
      updateUi(ctx);
    });

    pi.on("session_shutdown", () => { clearInstructions(); runtimeActive = false; invalidate(); registration?.revoke(); rootContext = undefined; });
    pi.on("session_before_switch", () => { clearInstructions(); invalidate(); registration?.revoke(); rootContext = undefined; });
    pi.on("session_before_fork", () => { clearInstructions(); invalidate(); registration?.revoke(); rootContext = undefined; });
    pi.on("session_before_tree", () => { clearInstructions(); invalidate(); registration?.suspend(); });
    pi.on("model_select", (_event, ctx) => { invalidate(); rootContext = ctx; });
    pi.on("session_tree", (_event, ctx) => {
      clearInstructions();
      invalidate();
      state = restoreState(ctx);
      rootContext = ctx;
      activateRoot();
      updateUi(ctx);
    });

    pi.on("before_agent_start", (event, ctx) => {
      if (runtimeActive && rootContext?.sessionManager === ctx.sessionManager &&
        rootContext.cwd === ctx.cwd) {
        invalidate(false);
        clearInstructions();
        if (Array.isArray(event.systemPromptOptions?.contextFiles)) {
          instructionSnapshot = {
            root: ctx.sessionManager,
            cwd: ctx.cwd,
            text: loadedContextFromSystemPromptOptions(event.systemPromptOptions),
          };
        }
        rootContext = ctx;
      }
      return { systemPrompt: `${event.systemPrompt}\n\n${effectiveConfig().enabled ? AUTO_MODE_GUIDANCE : MANUAL_MODE_GUIDANCE}` };
    });

    async function evaluateAction(
      event: { toolName: string; input: unknown },
      ctx: ExtensionContext,
      delegated?: { request: ChildApprovalRequest; identity: ChildIdentity; isCurrent: () => boolean },
    ) {
      const actionCwd = delegated?.request.cwd ?? ctx.cwd;
      const actionSignal = delegated?.request.signal ?? ctx.signal;
      const hasApprovalUI = !delegated && ctx.hasUI;
      const actionChanged = () => delegated && !delegated.isCurrent();
      // ON enforcement order (preserved):
      // 1. permission deny/ask rules,
      // 2. deterministic hard-deny checks that never consult the model,
      // 3. extension-owned read-only inspection tool,
      // 4. deterministic path denials,
      // 5. accepted ask rules force classifier review and skip all allow tiers,
      // 6. inside-CWD, permissions.allow, and read-only allow tiers,
      // 7. classifier for every remaining action, fail-closed on setup/parse errors.
      // OFF skips ask/classifier/allow tiers, sharing denials before manual approval.
      const cfg = effectiveConfig();
      let currentToolRevision: string | undefined;
      if (!delegated && !cfg.enabled) {
        try { currentToolRevision = registryIdentity([pi.getAllTools(), pi.getActiveTools?.()]); } catch { /* unavailable identity: no reusable consent */ }
        if (currentToolRevision !== toolRevision) { invalidate(); toolRevision = currentToolRevision; }
      }
      const contextIdentity = () => JSON.stringify([ctx.cwd, ctx.sessionManager.getSessionId?.(), ctx.model?.provider, ctx.model?.id, effectiveConfig()]);
      if (!delegated && !cfg.enabled) {
        const nextContext = contextIdentity();
        if (nextContext !== consentContext) { invalidate(); consentContext = nextContext; }
      }
      const callGeneration = generation;
      const callState = state;

      const input = event.input as Record<string, unknown>;
      const summary = actionSummary(event.toolName, input);
      const logCtx: LogCtx = {
        logger: createLogger({
          enabled: cfg.log.enabled,
          classifierIo: cfg.log.classifierIo,
          sessionFile: ctx.sessionManager.getSessionFile?.(),
          sessionDir: ctx.sessionManager.getSessionDir?.() ?? "",
          sessionCwd: ctx.cwd,
          sessionId: ctx.sessionManager.getSessionId?.() ?? "unknown",
          logRoot: options.logRoot,
          now: now(),
        }),
        delegated: delegated ? { ...delegated.identity, toolCallId: delegated.request.toolCallId,
          parentToolCallId: delegated.request.parentToolCallId, cwd: actionCwd } : undefined,
        decisionId: newDecisionId(),
        classifierModel: resolveConfiguredClassifierSpec(cfg, ctx.model),
        reasoning: classifierReasoningForConfig(cfg.classifierReasoningLevel),
      };

      function rejectStale(): { block: true; reason: string } {
        if (!runtimeActive || state !== callState || (delegated && rootContext !== ctx)) return staleBlock();
        return block(ctx, {
          timestamp: Date.now(), toolName: event.toolName, action: summary,
          kind: cfg.enabled ? "setup" : "manual-denied", reason: "Approval invalidated by a mode, config, model, or session change",
        }, logCtx);
      }

      if (actionChanged()) return rejectStale();

      if (actionSignal?.aborted) {
        state.checkedActions += 1;
        return block(ctx, {
          timestamp: Date.now(),
          toolName: event.toolName,
          reason: "Cancelled",
          action: summary,
          kind: "setup",
        }, logCtx);
      }

      const isOwnedInspection = !delegated && event.toolName === INSPECT_TOOL &&
        ownsInspectionTool();
      let bashAnalysis: BashAnalysis | undefined;
      if (event.toolName === "bash") {
        const source = typeof input.command === "string" ? input.command : "";
        try {
          bashAnalysis = (options.analyzeBash ?? analyzeBash)(source);
        } catch (error) {
          bashAnalysis = {
            source,
            commands: [],
            redirects: [],
            redirectTargets: [],
            structure: [],
            allowStructureSafe: false,
            errors: [{
              message: `Bash analysis failed: ${
                error instanceof Error ? error.message : String(error)
              }`,
            }],
          };
        }
      }
      if (!isOwnedInspection) state.checkedActions += 1;

      for (const pattern of cfg.permissionDeny) {
        if (
          matchesToolPattern(
            pattern,
            event.toolName,
            input,
            actionCwd,
            "match",
            bashAnalysis,
          )
        ) {
          const matchedCommand = matchedCommandSummary(
            matchingBashCommandText(pattern, bashAnalysis),
          );
          if (isOwnedInspection) state.checkedActions += 1;
          return block(ctx, {
            timestamp: Date.now(),
            toolName: event.toolName,
            reason: `Blocked by permissions.deny: ${pattern.raw}${
              matchedCommand ? `; matched command: ${matchedCommand}` : ""
            }`,
            action: summary,
            kind: "permissions.deny",
          }, logCtx);
        }
      }

      let askRequiresClassifier = false;
      for (const pattern of cfg.enabled ? cfg.permissionAsk : []) {
        if (
          !matchesToolPattern(
            pattern,
            event.toolName,
            input,
            actionCwd,
            "match",
            bashAnalysis,
          )
        ) {
          continue;
        }
        if (!hasApprovalUI) {
          const matchedCommand = matchedCommandSummary(
            matchingBashCommandText(pattern, bashAnalysis),
          );
          if (isOwnedInspection) state.checkedActions += 1;
          return block(ctx, {
            timestamp: Date.now(),
            toolName: event.toolName,
            reason:
              `Matched permissions.ask (${pattern.raw})${
                matchedCommand ? ` for command: ${matchedCommand}` : ""
              } but no UI is available`,
            action: summary,
            kind: "permissions.ask",
          }, logCtx);
        }
        const allowed = await ctx.ui.confirm(
          "Auto mode permission ask",
          `Rule: ${pattern.raw}\n\nAction:\n${summary}\n\nAllow this action to continue to auto-mode classification?`,
          { signal: actionSignal },
        );
        if (generation !== callGeneration || actionSignal?.aborted || actionChanged()) return rejectStale();
        if (!allowed) {
          const matchedCommand = matchedCommandSummary(
            matchingBashCommandText(pattern, bashAnalysis),
          );
          if (isOwnedInspection) state.checkedActions += 1;
          return block(ctx, {
            timestamp: Date.now(),
            toolName: event.toolName,
            reason: `Declined permissions.ask: ${pattern.raw}${
              matchedCommand ? `; matched command: ${matchedCommand}` : ""
            }`,
            action: summary,
            kind: "permissions.ask",
          }, logCtx);
        }
        askRequiresClassifier = true;
      }

      const deterministicReason = deterministicHardDeny(
        event.toolName,
        input,
        actionCwd,
        bashAnalysis,
      );
      if (deterministicReason) {
        if (isOwnedInspection) state.checkedActions += 1;
        return block(ctx, {
          timestamp: Date.now(),
          toolName: event.toolName,
          reason: deterministicReason,
          action: summary,
          kind: "deterministic-hard-deny",
        }, logCtx);
      }

      if (isOwnedInspection && !askRequiresClassifier) return undefined;
      if (isOwnedInspection) state.checkedActions += 1;

      // Deterministic path gate for file tools.
      //
      // `deniedPaths` always applies: a matching path is hard-denied before any
      // classifier or fast path, so secrets and system dirs never reach the
      // model. `allowInsideWorkingDirectory` adds a deterministic silent-allow
      // tier for file tools whose resolved path is inside the working
      // directory, and routes outside-CWD file access to the classifier
      // (bypassing the read-only fast path so reads outside the tree are
      // reviewed too).
      //
      // The gate is skipped entirely when both features are off, so the
      // default configuration costs no extra filesystem calls.
      // The bridge supplies no verified execution implementation. A delegated
      // tool name (or caller-provided hint) cannot justify an implicit allow.
      // Keep name-based denials and explicit permissions, never implicit allows.
      let readOnlyFastPath =
        !delegated &&
        !askRequiresClassifier &&
        !cfg.classifyReadOnlyTools &&
        READ_ONLY_TOOLS.has(event.toolName);
      if (
        (cfg.deniedPaths.length > 0 || cfg.allowInsideWorkingDirectory) &&
        PATH_BEARING_TOOLS.has(event.toolName)
      ) {
        const inputPath = extractInputPath(event.toolName, input);
        if (inputPath !== undefined) {
          const resolved =
            resolveToolInputPath(event.toolName, actionCwd, inputPath) ??
            inputPath;
          const policyPath = resolvePathForPolicy(resolved) ?? resolved;
          const denied =
            cfg.deniedPaths.length > 0 &&
            (matchesDeniedPath(resolved, cfg.deniedPaths) ||
              matchesDeniedPath(policyPath, cfg.deniedPaths));
          if (denied) {
            return block(ctx, {
              timestamp: Date.now(),
              toolName: event.toolName,
              reason: `Path denied by policy: ${policyPath}`,
              action: summary,
              kind: "deterministic-path-deny",
            }, logCtx);
          }
          let recursiveSearch =
            event.toolName === "grep" || event.toolName === "find";
          if (recursiveSearch) {
            try {
              recursiveSearch = statSync(policyPath).isDirectory();
            } catch {
              // A missing search root will fail in the tool. Treat it as a
              // directory here so a denied scope cannot fail open in a race.
            }
          }
          const deniedSearchScope =
            recursiveSearch &&
            cfg.deniedPaths.length > 0 &&
            (recursiveSearchMayReachDeniedPath(resolved, cfg.deniedPaths) ||
              recursiveSearchMayReachDeniedPath(
                policyPath,
                cfg.deniedPaths,
              ));
          if (deniedSearchScope) {
            return block(ctx, {
              timestamp: Date.now(),
              toolName: event.toolName,
              reason: `Search scope can contain a path denied by policy: ${policyPath}`,
              action: summary,
              kind: "deterministic-path-deny",
            }, logCtx);
          }
          if (!delegated && cfg.enabled && cfg.allowInsideWorkingDirectory) {
            const policyCwd = resolvePathForPolicy(actionCwd) ?? actionCwd;
            if (isInside(policyPath, policyCwd)) {
              // Protected in-tree writes and accepted ask rules must still
              // reach the classifier. They cannot use the inside-CWD tier.
              const protectedWrite =
                (event.toolName === "write" || event.toolName === "edit") &&
                isProtectedPath(policyPath, policyCwd, cfg.protectedPaths);
              if (!askRequiresClassifier && !protectedWrite) {
                return allow(
                  ctx,
                  "inside-working-directory",
                  `Path inside working directory: ${policyPath}`,
                  event.toolName,
                  summary,
                  logCtx,
                );
              }
            }
            // Outside the working directory, protected writes, and accepted
            // ask rules must not use the read-only fast path.
            readOnlyFastPath = false;
          }
        }
      }

      if (!cfg.enabled) {
        // Complete input and current policy/registry are captured before any await.
        let actionSnapshot: string;
        let policySnapshot: string;
        const contextSnapshot = contextIdentity();
        let consentIdentity: string | undefined;
        const protectedWriteNow = () => {
          if (event.toolName !== "write" && event.toolName !== "edit") return false;
          const path = extractInputPath(event.toolName, event.input as Record<string, unknown>);
          if (path === undefined) return true;
          const resolved = resolveToolInputPath(event.toolName, ctx.cwd, path);
          if (!resolved) return true;
          return isProtectedPath(resolvePathForPolicy(resolved) ?? resolved,
            resolvePathForPolicy(ctx.cwd) ?? ctx.cwd, effectiveConfig().protectedPaths);
        };
        const pathsStillAllowed = () => {
          if (!PATH_BEARING_TOOLS.has(event.toolName)) return true;
          const path = extractInputPath(event.toolName, event.input as Record<string, unknown>);
          if (path === undefined) return true;
          const resolved = resolveToolInputPath(event.toolName, ctx.cwd, path) ?? path;
          const policyPath = resolvePathForPolicy(resolved) ?? resolved;
          return !matchesDeniedPath(resolved, cfg.deniedPaths) && !matchesDeniedPath(policyPath, cfg.deniedPaths) &&
            !((event.toolName === "grep" || event.toolName === "find") &&
              (recursiveSearchMayReachDeniedPath(resolved, cfg.deniedPaths) || recursiveSearchMayReachDeniedPath(policyPath, cfg.deniedPaths)));
        };
        try {
          actionSnapshot = approvalText(event.toolName, actionCwd, event.input);
          policySnapshot = JSON.stringify(cfg);
          if (!delegated && runtimeActive && rootContext?.sessionManager === ctx.sessionManager &&
            currentToolRevision && !protectedWriteNow()) {
            consentIdentity = actionIdentity(event, actionCwd, cfg, pi.getAllTools());
          }
        } catch { return rejectStale(); }
        if (!delegated && consentIdentity && sessionConsent.has(consentIdentity)) {
          return allow(ctx, "manual-approved", "Exact action previously approved for this session", event.toolName, summary, logCtx);
        }
        if (!hasApprovalUI || !runtimeActive) {
          return block(ctx, {
            timestamp: Date.now(), toolName: event.toolName, action: summary,
            kind: "manual-denied", reason: "Manual approval unavailable: no UI",
          }, logCtx);
        }
        const controller = new AbortController();
        const abort = () => controller.abort();
        actionSignal?.addEventListener("abort", abort, { once: true });
        if (actionSignal?.aborted) controller.abort();
        pendingApprovals.add(controller);
        // Include queue waiting in the five-minute bound.
        const timer = setTimeout(abort, MANUAL_TIMEOUT_MS);
        let decision: "once" | "session" | "deny" = "deny";
        try {
          decision = await manualQueue.run(controller.signal, () => requestActionApproval(
            ctx, event, actionCwd, controller.signal, !!consentIdentity,
          ));
        } catch { /* Serialization or unavailable approval must never unlock the call. */ }
        finally {
          clearTimeout(timer);
          pendingApprovals.delete(controller);
          actionSignal?.removeEventListener("abort", abort);
        }
        try {
          if (generation !== callGeneration || !runtimeActive || state !== callState ||
            actionSnapshot !== approvalText(event.toolName, ctx.cwd, event.input) ||
            policySnapshot !== JSON.stringify(effectiveConfig()) || contextSnapshot !== contextIdentity() ||
            currentToolRevision !== registryIdentity([pi.getAllTools(), pi.getActiveTools?.()]) ||
            !pathsStillAllowed() || deterministicHardDeny(event.toolName, event.input as Record<string, unknown>, ctx.cwd, bashAnalysis) ||
            (consentIdentity && protectedWriteNow())) return rejectStale();
        } catch { return rejectStale(); }
        if (decision !== "deny" && !controller.signal.aborted && !actionSignal?.aborted) {
          if (decision === "session" && consentIdentity && !protectedWriteNow()) sessionConsent.add(consentIdentity);
          return allow(ctx, "manual-approved", decision === "session" && consentIdentity && !protectedWriteNow()
            ? "Exact action approved for this session" : "Approved once by user", event.toolName, summary, logCtx);
        }
        return block(ctx, {
          timestamp: Date.now(), toolName: event.toolName, action: summary,
          kind: "manual-denied", reason: "Manual approval denied, cancelled, timed out, or unavailable",
        }, logCtx);
      }

      // Deterministic allow tier. It runs after every deterministic denial.
      // Accepted ask rules skip this tier and always reach the classifier.
      if (!askRequiresClassifier) {
        if (
          matchesAllowedToolPatterns(
            cfg.permissionAllow,
            event.toolName,
            input,
            actionCwd,
            bashAnalysis,
          )
        ) {
          // A protected-path write/edit is never covered by permissions.allow;
          // it stays on the classifier path (same rule as the inside-CWD tier).
          let protectedWrite = false;
          if (event.toolName === "write" || event.toolName === "edit") {
            const inputPath = extractInputPath(event.toolName, input);
            const resolved = inputPath === undefined
              ? undefined
              : resolveToolInputPath(event.toolName, actionCwd, inputPath) ??
                inputPath;
            if (
              resolved !== undefined &&
              isProtectedPath(resolved, actionCwd, cfg.protectedPaths)
            ) {
              protectedWrite = true;
            }
          }
          if (!protectedWrite) {
            return allow(
              ctx,
              "permissions.allow",
              "Allowed by permissions.allow",
              event.toolName,
              summary,
              logCtx,
            );
          }
        }
      }

      if (readOnlyFastPath) {
        return allow(
          ctx,
          "read-only",
          `Read-only built-in tool: ${event.toolName}`,
          event.toolName,
          summary,
          logCtx,
        );
      }

      const snapshot = instructionSnapshot;
      const hasCurrentInstructions = snapshot?.root === ctx.sessionManager && snapshot.cwd === ctx.cwd;
      if (delegated && !hasCurrentInstructions) {
        return block(ctx, {
          timestamp: Date.now(), toolName: event.toolName, action: summary,
          kind: "setup", reason: "Root instruction snapshot unavailable; wait for destination before_agent_start",
        }, logCtx);
      }

      let decision: ClassifyResult;
      try {
        decision = await classify(
          // Only the classifier gets a context projection. Persistence/UI stay
          // root-owned; the root transcript is the sole user-intent evidence.
          delegated ? { ...ctx, cwd: actionCwd, signal: actionSignal, hasUI: false } : ctx,
          cfg,
          delegated ? JSON.stringify({ toolName: event.toolName, input, cwd: actionCwd,
            child: logCtx.delegated }) : serializeClassifierAction(event.toolName, input),
          hasCurrentInstructions ? snapshot.text : "",
        );
      } catch {
        decision = { decision: "block", tier: "none", reason: withInfraRetryDirective("Classifier failed; auto mode fails closed.") };
      }
      if (generation !== callGeneration || actionSignal?.aborted || actionChanged()) return rejectStale();
      if (!decision || !["allow", "block"].includes(decision.decision) ||
        typeof decision.reason !== "string" || !decision.reason.trim()) {
        decision = { decision: "block", tier: "none", reason: withDeterministicRetryDirective("Malformed classifier decision; auto mode fails closed.") };
      }
      state.lastClassifier = decision.classifier;
      logClassifierIo(decision, logCtx);
      if (decision.decision === "allow") {
        state.classifierAllowed += 1;
        return allow(
          ctx,
          "classifier",
          decision.reason,
          event.toolName,
          summary,
          logCtx,
        );
      }

      state.classifierDenied += 1;
      return block(ctx, {
        timestamp: Date.now(),
        toolName: event.toolName,
        reason: decision.reason,
        action: summary,
        kind: "classifier",
      }, logCtx);
    }

    pi.on("tool_call", (event, ctx) => evaluateAction(event, ctx));

    pi.registerTool({
      name: INSPECT_TOOL,
      label: "Inspect Auto Mode",
      description:
        "Inspect the active pi-automode status, effective config, built-in defaults, or recent denial metadata. This tool is read-only and cannot switch approval modes, reload, reset, or reconfigure auto mode. Its output is sent to the current model; denial reasons and action payloads are omitted.",
      promptSnippet:
        "Inspect active pi-automode state and diagnostic information without changing it",
      parameters: Type.Object({
        action: StringEnum(INSPECTION_ACTIONS, {
          description: "The read-only auto-mode view to return",
        }),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        if (signal?.aborted) throw new Error("Auto-mode inspection cancelled");
        const result = inspectAutomode(params.action, ctx);
        return {
          content: [{ type: "text", text: safeJson(result, 16000) }],
          details: result,
        };
      },
    });

    async function handleAutomodeCommand(
      args: string,
      ctx: ExtensionCommandContext,
    ): Promise<void> {
      const [command = "status", ...rest] = args
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      const remainder = rest.join(" ").trim();

      if (command === "status") {
        ctx.ui.notify(statusText(effectiveConfig(), state, ctx.model), "info");
        return;
      }
      if (command === "on") {
        invalidate();
        state.enabledOverride = true;
        persist();
        updateUi(ctx);
        ctx.ui.notify("pi-automode enabled for this session", "info");
        return;
      }
      if (command === "off") {
        invalidate();
        state.enabledOverride = false;
        persist();
        updateUi(ctx);
        ctx.ui.notify("pi-automode manual approval for this session (OFF); every tool call needs approval", "warning");
        return;
      }
      if (command === "reload") {
        invalidate();
        loadResult = loadConfigWithDiagnostics(
          ctx.cwd,
          projectIsTrusted(ctx),
        );
        config = loadResult.config;
        configDiagnostics = loadResult.diagnostics;
        persist();
        updateUi(ctx);
        ctx.ui.notify(
          "pi-automode config reloaded",
          configDiagnostics.length > 0 ? "warning" : "info",
        );
        return;
      }
      if (command === "reset") {
        invalidate();
        state = {
          checkedActions: 0,
          blockedActions: 0,
          classifierAllowed: 0,
          classifierDenied: 0,
          recentDenials: [],
          enabledOverride: state.enabledOverride,
        };
        persist();
        updateUi(ctx);
        ctx.ui.notify("pi-automode counters reset", "info");
        return;
      }
      if (command === "defaults") {
        ctx.ui.notify(
          safeJson(
            {
              environment: DEFAULT_ENVIRONMENT,
              allow: DEFAULT_ALLOW,
              protectedPaths: DEFAULT_PROTECTED_PATHS,
              soft_deny: DEFAULT_SOFT_DENY,
              hard_deny: DEFAULT_HARD_DENY,
            },
            12000,
          ),
          "info",
        );
        return;
      }
      if (command === "config") {
        const logFile = resolveLogPath(
          ctx.sessionManager.getSessionFile?.(),
          ctx.sessionManager.getSessionDir?.() ?? "",
          ctx.sessionManager.getSessionId?.() ?? "unknown",
          ctx.cwd,
          options.logRoot,
          now(),
        );
        ctx.ui.notify(
          safeJson(
            {
              approvalMode: effectiveConfig().enabled ? "automatic review" : "manual approval",
              config: effectiveConfig(),
              logFile,
              diagnostics: configDiagnostics,
            },
            16000,
          ),
          configDiagnostics.length > 0 ? "warning" : "info",
        );
        return;
      }
      if (command === "denials") {
        ctx.ui.notify(
          formatDenials(state),
          state.recentDenials.length > 0 ? "warning" : "info",
        );
        return;
      }
      if (command === "model") {
        const selected = remainder || await promptForClassifierModel(
          ctx,
          effectiveConfig().classifierModel,
        );
        if (!selected) {
          ctx.ui.notify("Classifier model unchanged", "info");
          return;
        }
        const parsed = parseModelSpec(selected);
        const model = parsed
          ? ctx.modelRegistry.find(parsed.provider, parsed.id)
          : undefined;
        if (!model) {
          ctx.ui.notify(`Model not found: ${selected}`, "error");
          return;
        }
        const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
        if (!auth.ok) {
          ctx.ui.notify(auth.error, "error");
          return;
        }
        invalidate();
        const modelSpec = formatModelSpec(model);
        try {
          saveClassifierModel(modelSpec);
        } catch (error) {
          ctx.ui.notify(
            `Failed to save classifier model: ${
              error instanceof Error ? error.message : String(error)
            }`,
            "error",
          );
          return;
        }
        loadResult = loadConfigWithDiagnostics(
          ctx.cwd,
          projectIsTrusted(ctx),
        );
        config = loadResult.config;
        configDiagnostics = loadResult.diagnostics;
        persist();
        updateUi(ctx);
        const active = effectiveConfig().classifierModel ??
          "current session model";
        ctx.ui.notify(
          active === modelSpec
            ? `pi-automode classifier saved globally: ${modelSpec}`
            : `pi-automode classifier saved globally: ${modelSpec}; current config uses ${active}`,
          "info",
        );
        return;
      }

      ctx.ui.notify(
        "Usage: /automode [status|on|off|reload|reset|defaults|config|denials|model [provider/id]]",
        "error",
      );
    }

    pi.registerCommand("automode", {
      description:
        "Control pi-automode: status, on (automatic review), off (manual approval), reload, reset, defaults, config, denials, model",
      handler: handleAutomodeCommand,
    });

    pi.registerCommand("auto-mode", {
      description: "Alias for /automode",
      handler: handleAutomodeCommand,
    });
  };
}
