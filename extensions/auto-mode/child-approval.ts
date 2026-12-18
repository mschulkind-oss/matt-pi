export const CHILD_APPROVAL_SLOT = Symbol.for("@mschulkind/pi-child-approval");
export type ChildIdentity = Readonly<{ childId: string; sessionId: string; runId: string }>;
export type ChildApprovalRequest = {
  toolName: string;
  toolCallId: string;
  parentToolCallId?: string;
  input: Record<string, unknown>;
  cwd: string;
  signal?: AbortSignal;
};
export type ChildDecision = { decision: "allow" } | { decision: "block"; reason: string };
export type ChildGuard = { evaluate(request: ChildApprovalRequest): Promise<ChildDecision>; close(): void };
export type RootAvailability = { status: "absent" | "available" | "unavailable" };
export type ChildApprovalBridgeV1 = {
  version: 1;
  lookupRoot(root?: object): RootAvailability;
  openChildGuard(root: object, identity: ChildIdentity): ChildGuard;
  reserveRoot(root: object): RootRegistration;
};
type Evaluator = (request: ChildApprovalRequest, identity: ChildIdentity, isCurrent: () => boolean) => Promise<ChildDecision>;
export type RootRegistration = {
  activate(evaluate: Evaluator): void;
  invalidate(): void;
  suspend(): void;
  revoke(): void;
};
const denied = (reason: string): ChildDecision => ({ decision: "block", reason: `[pi-automode] ${reason}` });

/** JSON action identity: reject non-JSON/cyclic inputs rather than truncate evidence. */
export function childActionIdentity(request: ChildApprovalRequest): string {
  return JSON.stringify([request.toolName, request.toolCallId, request.parentToolCallId, request.cwd, request.input], (_key, value) => {
    if (typeof value === "bigint" || typeof value === "function" || typeof value === "symbol" ||
      (typeof value === "number" && !Number.isFinite(value))) throw new Error("Non-JSON action");
    return value;
  });
}

export function getChildApprovalBridge(): ChildApprovalBridgeV1 {
  const globals = globalThis as typeof globalThis & { [CHILD_APPROVAL_SLOT]?: ChildApprovalBridgeV1 };
  const existing = globals[CHILD_APPROVAL_SLOT];
  if (existing) {
    if (existing.version !== 1 || typeof existing.lookupRoot !== "function" ||
      typeof existing.openChildGuard !== "function" || typeof existing.reserveRoot !== "function") {
      throw new Error("Unsupported or broken child approval registry");
    }
    return existing;
  }
  type Authority = { evaluator?: Evaluator; revoked: boolean; controllers: Set<AbortController> };
  const roots = new WeakMap<object, Authority>();
  // Presence remains conservative after shutdown: unidentified callers must not
  // mistake a revoked authority for deliberate absence.
  let everRegistered = false;
  const stop = (authority: Authority) => {
    authority.evaluator = undefined;
    for (const controller of authority.controllers) controller.abort();
  };
  const bridge: ChildApprovalBridgeV1 = {
    version: 1,
    lookupRoot(root) {
      if (!root) return { status: everRegistered ? "unavailable" : "absent" };
      const authority = roots.get(root);
      return { status: !authority ? "absent" : authority.evaluator && !authority.revoked ? "available" : "unavailable" };
    },
    reserveRoot(root) {
      everRegistered = true;
      const old = roots.get(root);
      if (old && !old.revoked) {
        old.revoked = true;
        stop(old);
        throw new Error("Duplicate child approval authority");
      }
      const authority: Authority = { revoked: false, controllers: new Set() };
      roots.set(root, authority);
      return {
        activate(evaluate) {
          if (authority.revoked || roots.get(root) !== authority) throw new Error("Revoked child approval authority");
          for (const controller of authority.controllers) controller.abort();
          authority.evaluator = evaluate;
        },
        invalidate() { for (const controller of authority.controllers) controller.abort(); },
        suspend() { stop(authority); },
        revoke() { authority.revoked = true; stop(authority); },
      };
    },
    openChildGuard(root, identity) {
      const authority = roots.get(root);
      if (!authority?.evaluator || authority.revoked) throw new Error("Child approval authority unavailable");
      if (![identity.childId, identity.sessionId, identity.runId].every(value => typeof value === "string" && value.length > 0)) {
        throw new Error("Child approval identity required");
      }
      const attribution = Object.freeze({ childId: identity.childId, sessionId: identity.sessionId, runId: identity.runId });
      const pending = new Set<AbortController>();
      let closed = false;
      return {
        async evaluate(request) {
          if (closed || authority.revoked || !authority.evaluator) return denied("Child guard unavailable or revoked");
          let fingerprint: string;
          try {
            if (!request.toolName || !request.toolCallId || !request.cwd || !request.input || typeof request.input !== "object") throw new Error("Incomplete action");
            fingerprint = childActionIdentity(request);
          } catch { return denied("Invalid child action"); }
          const controller = new AbortController();
          const isCurrent = () => {
            try { return !closed && !authority.revoked && !controller.signal.aborted && childActionIdentity(request) === fingerprint; }
            catch { return false; }
          };
          const abort = () => controller.abort();
          request.signal?.addEventListener("abort", abort, { once: true });
          if (request.signal?.aborted) abort();
          pending.add(controller);
          authority.controllers.add(controller);
          let onAbort!: () => void;
          const cancelled = new Promise<ChildDecision>(resolve => {
            onAbort = () => resolve(denied("Child approval cancelled or invalidated"));
            controller.signal.addEventListener("abort", onAbort, { once: true });
            if (controller.signal.aborted) onAbort();
          });
          try {
            const decision = await Promise.race([
              Promise.resolve().then(() => controller.signal.aborted ? denied("Cancelled") : authority.evaluator!({ ...request, signal: controller.signal }, attribution, isCurrent)),
              cancelled,
            ]);
            if (!isCurrent()) return denied("Child approval invalidated");
            if (decision?.decision === "allow") return { decision: "allow" };
            if (decision?.decision === "block" && typeof decision.reason === "string") return decision;
            return denied("Malformed child approval decision");
          } catch { return denied("Child approval failed closed"); }
          finally {
            controller.signal.removeEventListener("abort", onAbort);
            request.signal?.removeEventListener("abort", abort);
            pending.delete(controller);
            authority.controllers.delete(controller);
          }
        },
        close() { closed = true; for (const controller of pending) controller.abort(); pending.clear(); },
      };
    },
  };
  globals[CHILD_APPROVAL_SLOT] = bridge;
  return bridge;
}
