/**
 * bedrock-flex — send the Bedrock models we only buy on the flex tier as flex.
 *
 * WHY. Bedrock bills a request at the service tier the request names
 * (`serviceTier: { type: "default" | "flex" | "priority" | "reserved" }` on
 * Converse/ConverseStream), and an absent tier is the full-price standard one.
 * pi's built-in `amazon-bedrock` provider never sets the field, so without this
 * hook every Kimi K3 turn would bill at the full price.
 *
 * HOW. pi fires `before_provider_request` with the exact Converse input, which
 * carries the `modelId`, and sends whatever a handler returns. For a model in
 * FLEX_ONLY this returns a copy with `serviceTier: { type: "flex" }`; for every
 * other payload it returns `undefined`, which pi reads as "unchanged".
 *
 * CHILD SESSIONS. Subagent children run with host extensions off, so this file
 * also registers itself on pi-subagents's required-child-extensions registry
 * (`Symbol.for("pi-subagents.required-child-extensions.v1")`), and every child
 * loads it for the active session.
 *
 * VERIFIED 2026-10-05 against bedrock-runtime us-east-1 with boto3: Converse on
 * `global.moonshotai.kimi-k3` and `us.moonshotai.kimi-k3` with
 * `serviceTier: { type: "flex" }` answers and echoes `serviceTier.type` flex;
 * `global.openai.gpt-6-luna` refuses the same field ("The provided service tier
 * is not supported for this model"), which is why the list is explicit rather
 * than "flex everywhere".
 */
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Bedrock model ids that must only ever run on the flex tier: any inference profile of Kimi K3
 * or K3.1 (K3.1 accepted `serviceTier: { type: "flex" }` through pi on 2026-11-10, where a
 * model without flex refuses the field, as Luna does).
 */
export const FLEX_ONLY: readonly RegExp[] = [/(^|[.:/])moonshotai\.kimi-k3(?:\.1)?(?![\w.-])/];

/** The shared registry key pi-subagents reads for required host child extensions. */
export const CHILD_REGISTRY_KEY = Symbol.for("pi-subagents.required-child-extensions.v1");

export const REGISTRY_NAME = "bedrock-flex";

export function isFlexOnly(modelId: unknown): boolean {
  return typeof modelId === "string" && FLEX_ONLY.some((pattern) => pattern.test(modelId));
}

/**
 * The payload to send instead, or `undefined` to leave it alone. Only a
 * Converse-shaped payload (a `modelId` plus `messages`) for a FLEX_ONLY model is
 * changed, and any tier it already names is replaced: flex-only means flex-only.
 */
export function withFlexTier(payload: unknown): unknown {
  if (typeof payload !== "object" || payload === null) return undefined;
  const input = payload as { modelId?: unknown; messages?: unknown; serviceTier?: unknown };
  if (!Array.isArray(input.messages) || !isFlexOnly(input.modelId)) return undefined;
  const current = input.serviceTier as { type?: unknown } | undefined;
  if (current && current.type === "flex") return undefined;
  return { ...input, serviceTier: { type: "flex" } };
}

interface RequiredChildRegistry {
  version: 1;
  bySession: Map<string, ReadonlyArray<Readonly<{ id: string; path: string; requireForAllRunners?: true }>>>;
}

/** Add this file to pi-subagents's required-child-extensions registry for `sessionId` and return a disposer. */
export function registerForChildren(
  path: string | undefined,
  sessionId?: string,
  target: Record<symbol, unknown> = globalThis as never,
): (() => void) | undefined {
  if (!path || typeof sessionId !== "string") return undefined;
  const trimmed = sessionId.trim();
  if (!trimmed || trimmed !== sessionId || trimmed.includes("\0")) return undefined;
  try {
    const existing = target[CHILD_REGISTRY_KEY] as Partial<RequiredChildRegistry> | undefined;
    const store: RequiredChildRegistry =
      existing && typeof existing === "object" && existing.version === 1 && existing.bySession instanceof Map
        ? (existing as RequiredChildRegistry)
        : { version: 1, bySession: new Map() };
    if (existing !== store) target[CHILD_REGISTRY_KEY] = store;

    const current = store.bySession.get(sessionId) ?? [];
    if (current.some((entry) => entry.id === REGISTRY_NAME || entry.path === path)) {
      return undefined;
    }
    const added = Object.freeze({ id: REGISTRY_NAME, path });
    const next = Object.freeze([...current, added]);
    store.bySession.set(sessionId, next);
    return () => {
      const latest = store.bySession.get(sessionId);
      if (!latest) return;
      const remaining = latest.filter((entry) => entry !== added);
      if (remaining.length === 0) store.bySession.delete(sessionId);
      else store.bySession.set(sessionId, Object.freeze(remaining));
    };
  } catch {
    // A registry we cannot write leaves children unguarded but must not break the parent.
    return undefined;
  }
}

function ownPath(): string | undefined {
  try {
    return fileURLToPath(import.meta.url);
  } catch {
    return undefined;
  }
}

export default function bedrockFlex(pi: ExtensionAPI): void {
  let disposeRegistration: (() => void) | undefined;
  const release = () => {
    disposeRegistration?.();
    disposeRegistration = undefined;
  };
  pi.on("session_start", (_event, ctx) => {
    release();
    const sessionId = (ctx as { sessionManager?: { getSessionId?: () => unknown } } | undefined)?.sessionManager?.getSessionId?.();
    if (typeof sessionId === "string") {
      disposeRegistration = registerForChildren(ownPath(), sessionId);
    }
  });
  pi.on("session_shutdown", release);
  pi.on("before_provider_request", (event) => withFlexTier((event as { payload?: unknown }).payload));
}
