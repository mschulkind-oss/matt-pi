/* Bell when Pi is waiting for input or has finished all automatic continuations.
 * `agent_end` is too early: retries, queued messages, and extensions can resume
 * after it. Print mode has no interactive terminal to notify.
 *
 * THE SETTLE RING IS CONDITIONAL, TWICE OVER. A loop that drives the session can wake it without
 * the owner, and the settle that follows an already-queued prod, a live child or a pending call is
 * not the owner's move. So the settle ring defers to that loop's own guard set, read through a
 * `Symbol.for` global the loop publishes: it rings only when the loop says the session will not
 * wake itself. The harness loads each extension into its own module registry, so the answer cannot
 * arrive in a shared import; the global is the handshake. With no such loop loaded the global is
 * absent and the bell rings exactly as it did before. The blocking-prompt ring has no such
 * condition: a confirmation, selection or input is always the owner's move.
 *
 * THE PRODUCER OF THAT ORACLE IS GONE. `work-control.ts` published it and was deleted on
 * 2026-11-11 with the rest of the board cluster, so today the global is always absent and the
 * settle ring is unconditional. The read stays because the contract is the handshake, not the
 * file: a future loop that publishes the same key gets the conditional ring back with no change
 * here.
 *
 * THE ORACLE ANSWERS "WILL IT WAKE AGAIN", NOT "WAS THIS THE OWNER'S TURN". Those differ on the
 * unattended wake: a run started by an extension's `sendMessage(..., { triggerTurn: true })` — the
 * pi-subagents run-completion wake, a whale notice — finishes with nothing left in flight, so the
 * oracle truthfully says the session will not wake itself and the bell rang for a turn no human
 * typed. Sixteen hours after the last turn that is a false alert, and the owner reads it as his
 * own turn. `before_agent_start` names the cause: `messageType: "custom"` is that programmatic
 * wake, while `"user"` is a submitted prompt, an RPC prompt or an extension's `sendUserMessage`.
 * Only `custom` is subtracted here, and a run whose start this extension did not observe is the
 * owner's move — silence is never the default for a case this file cannot see.
 *
 * THE SETTLE RING IS COALESCED, AND CAN BE TURNED OFF. Every condition above is about *whether*
 * a settle is the owner's move; none of them is about *how often* the bell rings, and a session
 * that runs twenty turns while the owner watches got twenty bells, the twentieth carrying no news
 * the first did not. So the first settle of a burst rings and the rest of
 * `DEFAULT_SETTLE_WINDOW_MS` in the same session is the same news, and the `alerts.bell.settle`
 * setting disables the settle ring outright. The setting is read once when the extension
 * registers — one fixed-small file, the same load-time read `or-route.ts` and `footer.ts` make,
 * so a hand edit lands on the next launch rather than mid-session — and neither the window nor
 * the switch touches the blocking-prompt ring, which is always the owner's move. The window is
 * per session because the extension instance outlives a `/new`; a context that names no session
 * cannot be coalesced against and rings, for the same reason a missing oracle rings.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
// The settle-continuation oracle key. Its producer (`work-control.ts`) was deleted on
// 2026-11-11, so nothing publishes it today; it is read through the Symbol.for registry
// rather than an import so a future producer costs this file no import time.
const SETTLE_CONTINUATION_KEY = Symbol.for("pi.work-control.settle-continuation.v1");
type SettleContinuationOracle = (ctx: ExtensionContext) => boolean;

/** The settle window's default: a second settle this soon after a ring is the same news. */
export const DEFAULT_SETTLE_WINDOW_MS = 15_000;

/** The settings key. A literal dotted key, read the same way the settings overlay stores nested
 *  keys. It is deliberately NOT in the pack's `managed` overlay — a managed key outranks the
 *  owner's captured edit, and an off switch the owner cannot throw is not one. */
export const SETTLE_SETTING = "alerts.bell.settle";

/** Milliseconds since the epoch, and the agent's settings. Both are injected so a test can move
 *  the window without waiting and can answer the setting without a file. */
export interface TurnBellDependencies {
  now: () => number;
  readSettings: () => Record<string, unknown>;
}

/** The agent's `settings.json`, read once at load. A missing, unreadable or non-object file is
 *  "no settings", which leaves every default in place rather than failing a silent alert. */
function readSettingsFile(): Record<string, unknown> {
  try {
    const path = join(getAgentDir(), "settings.json");
    if (!existsSync(path)) return {};
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function registerTurnBell(
  pi: ExtensionAPI,
  dependencies: TurnBellDependencies = { now: () => Date.now(), readSettings: readSettingsFile },
): void {
  // Read once, at registration: the extension surface allows no sync call on an event path, and
  // a preference is read at load everywhere else. A throw or a non-object is "no settings".
  let settings: Record<string, unknown> = {};
  try {
    const read = dependencies.readSettings();
    if (read !== null && typeof read === "object" && !Array.isArray(read)) settings = read;
  } catch {
    // A settings read failure must not cost the bell.
  }

  /** Ring the bell. Returns whether it landed, which is what the window is measured from:
   *  a settle in print mode rang nothing, so it must not start a window. */
  const ring = (ctx: Pick<ExtensionContext, "mode" | "hasUI"> & { ui?: Pick<ExtensionContext["ui"], "ringBell"> }): boolean => {
    if (ctx.mode !== "tui" && !ctx.hasUI) return false;
    try {
      if (typeof ctx.ui?.ringBell === "function") {
        ctx.ui.ringBell();
        return true;
      }
      if (ctx.mode !== "rpc") {
        process.stdout.write("\x07");
        return true;
      }
      return false;
    } catch {
      // A bell failure must not affect an agent run or user prompt.
      return false;
    }
  };

  /** The settle window in milliseconds, or `false` when the setting turns the bell off. `false`
   *  is the off switch, a number is a custom window (`0` disables coalescing), and anything else
   *  — absent, `true`, a typo — is the default. A setting must never cost more than itself. */
  const settleWindow = (): number | false => {
    const value = settings[SETTLE_SETTING];
    if (value === false) return false;
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
    return DEFAULT_SETTLE_WINDOW_MS;
  };

  /** Which session's window this ring belongs to, or `undefined` when the context names none. */
  const sessionId = (ctx: ExtensionContext): string | undefined => {
    try {
      const id = ctx.sessionManager?.getSessionId?.();
      return typeof id === "string" && id.length > 0 ? id : undefined;
    } catch {
      return undefined;
    }
  };

  let lastRingSession: string | undefined;
  let lastRingAt = Number.NEGATIVE_INFINITY;

  /** The coalesced settle ring. */
  const settleRing = (ctx: ExtensionContext): void => {
    if (ctx.mode !== "tui" && !ctx.hasUI) return;
    const window = settleWindow();
    if (window === false) return;
    const session = sessionId(ctx);
    const now = dependencies.now();
    if (session !== undefined && session === lastRingSession && now - lastRingAt < window) return;
    if (!ring(ctx)) return;
    lastRingSession = session;
    lastRingAt = now;
  };

  /** Ask the whale whether the session will wake itself. No oracle, a broken one, or a refusal
   *  is "no": a bell that cannot be told to stay quiet must still ring rather than go missing. */
  const willContinue = (ctx: ExtensionContext): boolean => {
    const oracle = (globalThis as Record<symbol, unknown>)[SETTLE_CONTINUATION_KEY];
    if (typeof oracle !== "function") return false;
    try {
      return (oracle as SettleContinuationOracle)(ctx) === true;
    } catch {
      return false;
    }
  };

  /** Whether the run now settling was started by the owner. `before_agent_start` is the only
   *  place pi names the cause, so the answer is carried across the run: it is set when a run
   *  starts and put back to "the owner's move" once a settle has consumed it, which keeps an
   *  unobserved start ringing rather than silent. */
  let ownerStarted = true;

  pi.on("session_start", () => {
    ownerStarted = true;
  });

  pi.on("session_shutdown", () => {
    ownerStarted = true;
  });

  pi.on("input", (event) => {
    if ((event as { source?: unknown })?.source !== "extension") {
      ownerStarted = true;
    }
  });

  pi.on("before_agent_start", (event) => {
    ownerStarted = event.messageType !== "custom";
  });

  pi.on("agent_settled", (_event, ctx) => {
    const ownerMove = ownerStarted;
    ownerStarted = true;
    // A programmatic wake is not the owner's turn even when nothing is left in flight: he did not
    // start it, and the alert would land on a session he is not waiting on.
    if (!ownerMove) return;
    if (willContinue(ctx)) return;
    settleRing(ctx);
  });
  // Blocking extension prompts include confirmations, selections, and input.
  // Pi does not expose a general hook for prompts owned by its core UI.
  pi.on("ui_prompt_start", (_event, ctx) => {
    ring(ctx);
  });
}

export default function turnBell(pi: ExtensionAPI): void {
  registerTurnBell(pi);
}
