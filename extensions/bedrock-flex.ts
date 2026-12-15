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
 * CHILD SESSIONS. Workflow children run with host extensions off, so this file
 * also registers itself on the optional-child-extension registry that
 * pi-dynamic-workflows and pi-subagents both read
 * (`Symbol.for("pi.optional-child-extensions.v1")`), and every child loads it.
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

/** The shared registry key both pi-dynamic-workflows and pi-subagents read for child sessions. */
export const CHILD_REGISTRY_KEY = Symbol.for("pi.optional-child-extensions.v1");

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

/** Add this file to the child-extension registry so workflow and subagent children load it too. */
export function registerForChildren(path: string | undefined, target: Record<symbol, unknown> = globalThis as never): void {
  if (!path) return;
  try {
    const existing = target[CHILD_REGISTRY_KEY];
    const registry = existing instanceof Map ? existing : new Map<string, unknown>();
    if (!(existing instanceof Map)) target[CHILD_REGISTRY_KEY] = registry;
    if (!registry.has(REGISTRY_NAME)) registry.set(REGISTRY_NAME, { path });
  } catch {
    // A registry we cannot write leaves children unguarded but must not break the parent.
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
  registerForChildren(ownPath());
  pi.on("before_provider_request", (event) => withFlexTier((event as { payload?: unknown }).payload));
}
