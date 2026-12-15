# Live child approval integration

**ChildApprovalBridgeV1** *(coined in the integration design)* is an in-process
interface connecting a root session's Auto Mode authority to cooperating SDK
children. It is not a sandbox or protection against executable extensions in the
same process. Auto Mode owns policy; the integrating runtime owns mandatory hook
attachment, parent identity propagation, and child cleanup.

This package alone does **not** protect workflow children. The workflow owner must
attach the guard to every child tool pipeline, including custom loaders and nested
calls. There is no configuration opt-in or second Auto Mode factory to load.

## Exact API

The registry is published at:

```typescript
Symbol.for("@mschulkind/pi-child-approval")
```

The exported types and helper live in
[child-approval.ts](../extensions/auto-mode/child-approval.ts) and are re-exported
from [auto-mode.ts](../extensions/auto-mode.ts). Separate package module roots must
not be assumed to share imports. A consumer can read the symbol directly and
validate its version and operations; it need not import this package at runtime.

```typescript
type ChildIdentity = Readonly<{
  childId: string;
  sessionId: string;
  runId: string;
}>;
type ChildApprovalRequest = {
  toolName: string;
  toolCallId: string;
  parentToolCallId?: string;
  input: Record<string, unknown>;
  cwd: string;
  signal?: AbortSignal;
};
type ChildDecision =
  | { decision: "allow" }
  | { decision: "block"; reason: string };
type ChildGuard = {
  evaluate(request: ChildApprovalRequest): Promise<ChildDecision>;
  close(): void;
};
type ChildApprovalBridgeV1 = {
  version: 1;
  lookupRoot(root?: object): {
    status: "absent" | "available" | "unavailable";
  };
  openChildGuard(root: object, identity: ChildIdentity): ChildGuard;
  reserveRoot(root: object): RootRegistration;
};
type RootRegistration = {
  activate(evaluate: (
    request: ChildApprovalRequest,
    identity: ChildIdentity,
    isCurrent: () => boolean,
  ) => Promise<ChildDecision>): void;
  invalidate(): void;
  suspend(): void;
  revoke(): void;
};
```

The root key is the actual root `ctx.sessionManager` object. Never select a root
using cwd, session-file strings, child prompts, or the most recent registration.
All three child identity strings must be nonempty. Pass full, JSON-serializable
input, the actual child cwd, real tool-call identifiers, and the operation signal.
There is no child transcript, UI, configuration, or exemption field.

`reserveRoot` is for trusted policy owners, not workflow scripts or model-facing
parameters. It reserves an unavailable authority before initialization, and rejects
duplicate live owners while revoking the conflicting authority. `activate` installs
the evaluator and cancels earlier pending calls. `invalidate` cancels pending calls
without withdrawing availability; `suspend` withdraws availability until activation;
`revoke` permanently revokes that registration and its existing guards. A later
registration may replace a revoked owner but never revives old guards.

## Consumer obligations

1. If the slot is missing, a positively identified root has no registered gate.
   If it exists, validate version 1 and callable operations. Unsupported, broken,
   or throwing registry operations are admission failures, not absence.
2. Call `lookupRoot(rootSessionManager)`. `absent` means that exact object has
   never been registered. OFF still returns `available`. Initialization failure,
   suspension, duplication, and shutdown return `unavailable`.
3. Call `openChildGuard` only for an available root. It throws on missing or
   unavailable authority rather than returning an ungated guard.
4. Attach a session-local, hook-only extension **last** in the final resource
   loader, before binding extensions and before prompting. Translate `block` to
   `{ block: true, reason }`; translate only explicit `allow` to hook continuation.
   Exceptions and malformed decisions must block. Do not wrap only built-in tool
   implementations: custom tools and nested SDK calls also need the hook.
5. Do not share a session-bound extension runtime across guarded children. Check
   attachment success even with an injected loader or empty middleware settings.
6. Close the guard in every setup-failure, completion, cancellation, and disposal
   path. `close` is idempotent and cancels pending calls. Closed guards always deny.
7. After root replacement/reload, reacquire the destination authority only after
   its initialization. Old guards deny; they do not follow a newer registration.

Without a root object, `lookupRoot()` returns `absent` only if this registry has
never seen an authority. After any registration it conservatively returns
`unavailable`, even after all owners shut down. This avoids ambiguous ownership
and deliberately does not implement a global “latest parent.” Standalone SDK
callers with no ambient slot retain ordinary no-gate behavior.

## Policy and authorization

Parent hooks and delegated calls share one evaluator. Every call reads the live
root configuration and restored session override. Children cannot replace root
policy with worktree-local settings. Configuration follows existing startup,
reload, and model-command semantics; there is no filesystem watcher.

Path matching, hard-deny checks, protected writes, and explicit permission rules
use the child cwd, including existing symlink resolution. Delegated tools never
inherit implicit read-only, inside-working-directory, or parent-owned inspection
exemptions. Names such as `read`, `grep`, `find`, `ls`, `write`, `edit`, and
`automode_inspect` do not establish which implementation will execute. All such
calls reach classification unless an explicit permission allows them after the
deterministic denials and protected-write checks. The bridge has no verified
implementation evidence and accepts no child-supplied exemption or boolean proof.
Root tools follow [the root manual-approval policy](../README.md#personal-fork-off-is-manual-approval).

Delegated manual approvals are intentionally unsupported. OFF denies all child
calls, including reads, after deterministic denials. ON ask rules also deny without
a usable child approval transport. Parent UI presence does not constitute such a
transport. No dummy UI or automatic approval is supplied. Root exact session
consent is never consulted for child calls.

Only the root transcript supplies user-intent evidence to classification. Child
synthetic `user` task messages and child instructions/history are **not accepted**
by this API, even as supplemental evidence. This conservative choice prevents a
model-authored workflow task from becoming unnoticed human authorization. The
classifier receives root model access, root transcript and loaded instructions,
and an action containing full input, child cwd, and child/run/call attribution.
Action data remains untrusted, not additional human consent.

Instruction evidence is bound to the root session manager, cwd, and lifecycle.
Session initialization (including resume or extension reload), shutdown,
switch/fork, and tree navigation clear the snapshot. Delegated classification
blocks until the destination root emits `before_agent_start` with structured
`systemPromptOptions.contextFiles`. An explicit empty array is a fresh snapshot;
missing options are not, and clear any previous snapshot. Refreshing instructions
also invalidates pending approvals. Background children before the destination's
first prompt therefore cannot classify with source-session instructions.
Deterministic denials, live OFF/ask handling, and explicit permission allows still
run without instruction evidence. Root classification never receives a stale
snapshot; without a current one it receives empty instruction evidence.

The context projection
is used only for classification; root persistence and UI never receive a fabricated
child hook context.

Pending calls are cancelled on policy changes, model changes, branch navigation,
shutdown, replacement, and guard closure. Generation checks reject old results,
including ON→OFF→ON. Complete action identity is checked before evaluation, after
asynchronous classification, and again before a guard returns. Input mutation,
malformed decisions, callback errors, and cancellation block without retry.
No grant covers mutations **after** the hook returns; the consumer must place it
last and preserve the evaluated action through execution.

Before switch/fork the authority is revoked conservatively, including when a later
handler cancels navigation. A new session initialization is required to register
again. Before tree navigation the authority is suspended and the tree event
reactivates it after branch state restoration.

## Logging and verification

Decisions use the root log file and root state counters. Opt-in decision records
add `delegated` with child, run, session, tool-call, optional nested-parent-call,
and child cwd fields. Top-level cwd/session identify the root; classifier records
join through `decisionId`. Logging failures never change enforcement. Results
arriving after root shutdown/replacement or branch-state replacement do not persist
into the replacement runtime.

[child-approval.test.ts](../tests/child-approval.test.ts) uses deterministic local
classifier callbacks and an execution counter: no model or network calls. It
covers the harmless OFF probe, live mode/reload changes, invalidation, unavailable
registration, duplicate owners, malformed callbacks, parallel owners, provenance,
child paths/symlinks, protected writes, every implicit tool-name collision,
instruction snapshot revisions, early destination children (including same-manager
branch/resume/reload), live root evidence, and logging failure.
The existing manual-approval suite remains the parent-behavior regression gate.
Actual SDK hook attachment and workflow execution are the next owner's integration
tests, not verified by these gate-owner tests.
