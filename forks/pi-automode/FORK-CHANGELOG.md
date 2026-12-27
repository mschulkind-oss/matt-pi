# Fork Changelog

Changes carried in our `pi-automode` fork on top of upstream (`czottmann/pi-automode`).

## Classifier reliability and reasoning

- **Fail-closed retry directives** — Every fail-closed block reason now ends with a retry directive so a blocked agent stops re-looping the identical action. Infra failures (spent timeout retry, provider error, abort) say the internal retry is already spent and the action must change or stop; deterministic failures (malformed output, non-0/1 digit, truncation, oversized action, missing model/key) say the identical action will be blocked again.
- **Fast-stage minimum reasoning** — When `classifierReasoningLevel` is absent, the fast stage now requests the classifier model's minimum supported reasoning level (`off` where supported, otherwise the lowest level, usually `minimal`) instead of server-default reasoning. The fast verdict is one digit, so server-default reasoning is pure latency and token overhead, and on reasoning endpoints it can exhaust the fast token budget before the digit is emitted. The detailed stage still defaults to the server level. `classifierReasoningLevel` now also accepts `off` and `minimal` explicitly (clamped per model as before).
- **Timeout retry before fail-closed** — A classifier request that hits `classifierTimeoutMs` is retried once per stage before auto mode fails closed. A fired deadline is transient provider slowness, not a verdict; other thrown errors (auth, abort, network configuration) still block immediately, as does a second consecutive timeout.
- **Per-provider classifier model mapping** — `classifierModelsByProvider` selects the classifier model by active session provider when `classifierModel` is unset.

## Upstream roll-forward

- **Merged onto upstream `cc087e92187d`** — Accepts upstream's revert of PR #83 (`classifierFallbackModels`), while keeping all fork features (semantic dialog `requestSemanticDialog` model selector, manual approval UI, child-approval, `classifierModelsByProvider`, timeout retry, fast-stage minimum reasoning, fail-closed retry directives, captured provider response metadata, and stale-call guards).

## Manual approval when auto mode is off

- OFF requires explicit per-call approval; deterministic denials apply in both modes.
- TUI uses viewport-bounded, cell-aware review pages, with restart on resize; RPC retains standard selection dialogs. Both deny unavailable approval.
- Branch restoration and pending-decision invalidation preserve the active posture.
- Manual decisions have distinct log kinds and honest status/guidance labels.
