# Lower Fleet roster: accepted display contract

Scope: standalone task19, pi-subagents source only. [Verified facts](research.md) are separate from the normative decisions below. No Core activity API dependency; no scopes12/16/18 producer work.

## Decisions

| Decision | Accepted contract |
| --- | --- |
| DEC-ACT19 | No automatic upper async summary/tree in supported normal TUI, even a compact topline. One canonical Fleet surface; explicit placement is honored. |
| Roster default | Absent `fleetViewDetailMode` selects distinct `roster`. Explicit aggregate-only `compact` and bounded passive `detailed` retain their Fleet semantics, not an automatic second tree. |
| Inventory vs coverage | Newer/current work cannot disappear behind older matching-looking labels. All known current rows feed windowing; successful old history stays in full inspection. Clipping/windowing never claims complete visible coverage. |
| Stable geometry | Fixed terminal-cell slots for assignment/task, role, state/severity, elapsed, observed tool/model and available counters. Missing facts stay blank; values ellipsize, never wrap cards. Width, membership, view and physical budget fixed implies height/anchors fixed through ordinary progress/attention updates. |
| Public cap | `fleetViewMaxRows`: absent20, positive safe integers (including high), null removes configured ceiling. Main/header/tree/work rows count; navigation is extra. Invalid declarations fail closed. |
| Existing-API physical budget | Supervisor approved a conservative estimate, not exact allocation: reserve max(3, estimated cell-wrapped editor text rows+2), plus4 footer/spacer/transcript rows. Roster navigation also uses physical space. No hidden six-row/half-screen ceiling. |
| Fallback | Supervisor approved reuse of existing bounded adaptive async renderer below only when canonical Fleet is unavailable/unmounted/disabled. Its own adaptive limits are separate from Fleet's public count cap; ordinary updates preserve its adaptive session. No second fallback roster implementation. |

## Interaction and truthfulness

The passive roster fills width with stable slots. Attention is immediate and retained in both narrow severity markers and inventory summary. Field priority at narrow widths is deterministic; full facts remain in inspection, not inferred from truncated text. Default rows keep assignment and role separate. Own tool observations remain child-owned; aggregate activity does not bleed to siblings.

Arrow activation at an empty focused editor retains existing semantics. Every roster/workflow/nested row is selectable through the window. Navigation gives exact known remainder, and worker/overflow click or Enter opens authoritative full inspection. Modifier clicks are unhandled. Explicit global expansion remains explicit; local navigation does not mutate global intent. Existing full inspector, plugin inspection, raw log paths, model/context information, assignment/provenance, supervisor dialogue and lifecycle notices remain unchanged.

Unknown/malformed/unrepresented records stay disclosed below with inspection/raw-status access. Missing values are not zero, duration, hanging, ready or complete. True structural starts/finishes, resize, explicit view/inspection and changed estimated physical space may reflow; ordinary timing/counters/tool/context/state updates do not debounce attention or freeze factual contents.

## Semantic-review repairs

Attached workflow/materialized descendants are recursively enumerated before the final window. Recorded run IDs take precedence over repeated task aliases; missing run IDs use the owning step coordinate, never a display label. Entry/nested identity deduplication and parent-ID cycle protection do not stop descendant traversal. A cycle with no root is visited once rather than silently discarded.

Completed/failed/stopped wrappers remain truthfully terminal when their actual loaded, nested or materialized descendants are live or need attention. Current materialized children retain their recorded ancestor context; once all descendants stop and attention clears, successful historical-only inventory leaves the passive view. No wrapper status is rewritten to make a descendant visible.

Every Fleet view uses the same complete identity-keyed tree for navigation, windowing, rendered row markers, click targets and inspection routing. Explicit full expansion includes successful history/phases; passive filtering does not discard descendants of a hidden successful parent. Local per-owner fake overflow limits are replaced by the configured final window and exact known remainder.

The unavailable-Fleet fallback retains adaptive full/progressive/single-line tiers. Full-detail sessions reserve their existing bounded line budget (blank padding, not invented facts) so late task/tool/model/output/attention arrival and clearing cannot add/remove physical rows. Width/view/membership changes can relock; ordinary invalidation does not reset geometry. Progressive root-removal shrink behavior remains intact. Its physical bounds are still estimates, not a Core allocation grant.

## Supported-mode visibility follow-up

Single, parallel, chain and workflow ownership all examine job-level and step-attached nested observations before terminal/history filtering. The production event projector can put the same recorded child in both arrays; its identity is emitted once, but every distinct alias subtree is visited. Direct child arrays and every nested step's child arrays are traversed, including single/workflow summaries. Object-reference cycle guards bound traversal without using task/agent labels as identities. Signal summaries also visit descendants of already-materialized identities rather than discarding their subtree.

A terminal non-workflow step remains truthful context while its actual descendants are nonterminal or flagged. Recorded owner state is shown separately when it differs from the step state; neither is rewritten to running. Unaddressed job-level descendants retain an owning run context instead of disappearing. Foreground materialized descendants also retain known terminal workflow ancestry. Successful intermediate history remains filtered in passive views, but its descendants are not filtered with it. Fully terminal, unflagged historical inventory can leave the current view.

Typed attention is independent of observed tools. Roster, compact, detailed, explicit full expansion and tiny overviews disclose inventory-wide flags even outside the current window. Text views reserve a leading severity field; ordinary flag arrival/clear does not move the role anchor or change physical height for unchanged membership/view/width. Worker attention text retains its reserved space; monitor stale/blocked facts retain their prior priority. Canonical roster fields remain fixed-cell slots. Legacy views retain their existing aggregate/text semantics rather than becoming a second roster implementation.

Run/controller flags belong to their recorded owning context, not every sibling. A sole worker can carry its own run/controller flag; multi-worker contexts disclose it separately. Attention counts are flagged records/owning contexts, not an inferred number of dialogue requests. Aggregate contexts are not counted as active primary agents and do not invent per-worker spend. Foreground owning identity is explicitly distinct from an async inspector address, preserving standalone foreground inspection references. Display fields remain sanitized; raw provenance/references remain available through inspection.

The existing refresh timer checks that same current identity graph, not just primary rows. A running nested worker under an otherwise terminal owner can refresh its observed clock without an unrelated running job. Nested cache facts include every displayed observation (including assignment/thinking and elapsed derived only from recorded timestamps). Compact nested assignment space is width-defined and blank when unobserved, so late task arrival/clear cannot shift the role anchor. No additional timer is introduced; repeated same-UI registration keeps one interval, terminal/unflagged graphs stop repainting, and disposal clears the existing interval and prevents repaint/restart. Unknown starts and terminal owners do not receive invented elapsed values.

## Recorded grouped-controller attention context

A nested parallel/chain/workflow run is also a recorded owning context, not just its worker steps. The current identity tree includes a distinct controller row with actual run ID, mode, terminal/nonterminal state, independent typed flag and own observed tool. It carries no invented worker task, effort/model, spend/counters or elapsed. Its flag/tool are not copied to `read`/`write` sibling rows. Repeated job/step aliases emit one controller identity; reference/recorded-parent cycles share one bounded current-ancestor closure.

Grouped contexts exist even when no worker steps have been recorded. The controller remains current while its actual run/steps/descendants are nonterminal or any actual flag is present. That closure is computed before successful-history filtering, so a completed flagged controller cannot vanish with completed worker history. Live cohorts already contain their context before owner flag arrival: flags update severity immediately without changing membership/height. An entirely terminal, unflagged run can become historical; an actual flag can legitimately restore it. Explicit full view can show historical contexts, without inventing another active worker.

Controller contexts count as real known **rows** for the existing public20/high/null cap, final window, exact remainder and navigation. They use the same identities for rendering/selection and the existing authoritative owning-job/raw inspection route. Primary active-worker counts do not include these contexts. At width1/2 the inventory header preserves severity instead of letting ellipsis erase it, including when the controller is outside the visible window. There is still one automatic lower surface; fallback remains below-only with its independent stable bounds.

## Limitations and non-goals

The runtime does not expose other widgets' exact space, attachments, or custom-editor viewport height. Cell-wrapped whole editor text may overestimate a scrolled viewport; other extensions may consume more than the reserved slack. High/null is not an infinite terminal or guaranteed prompt-safe composition. Zero estimated passive space yields no widget; `/subagents-fleet` remains available. Fresh human TTY verification is required; a future exact Core allocation contract is separate work, not invented here.

No producer classification, session/history rewriting, new execution inference, paid telemetry, backend CLI, platform credential, watchdog/cancellation change, Pi/Root write, branch/push/export or deployment is included. This source commit is not deployment. Parent review and serial patch-series integration follow separately.
