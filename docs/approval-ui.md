# Original permission UI integration

## Dependency and coupling

The [original permission-system package](https://github.com/gotgenes/pi-packages/tree/main/packages/pi-permission-system)
provides the renderer, selection model and reason editor. This fork calls its original
`presentInlinePermissionPrompt` function from the private TypeScript module below,
through Pi's extension loader. There are **zero copied donor renderer lines**.

```text
@gotgenes/pi-permission-system@36.2.1
src/authority/permission-prompt-component.ts
```

The adapter resolves the permitted public entry without executing it, locates the
package root, checks its name/version, and dynamically imports only that component.
Pi resolves the donor's internal package aliases and supplies its host TUI modules.
Native Node TypeScript imports under node_modules are not supported; do not replace
this with Node imports, a separate TypeScript loader, a bundle, or the donor's main
extension entry. The donor is an npm dependency, **not another configured Pi package**.
The automode manifest still declares exactly one extension. Shared pack lists are unchanged.

The adapter supplies a complete request payload, numeric keys, no double-press
confirmation, no notifications, no broader session direction/scope options, and an
honest session label. It decorates version-tested output: relabeling Yes/No, replacing
the inaccurate double-press hint, bounding and scrolling the body, and pinning the
original controls. It selects Deny using the donor's navigation model before the
first render. Escape closes even the reason editor. Unknown output structures deny.

Cancellation and timeout call the real custom-UI completion callback, not merely a
promise race. A cancellation race also bounds broken UIs that ignore completion.
The queue belongs to the root instance; waiting consumes the five-minute deadline.
All untrusted strings are escaped. Inputs with properties JSON would silently omit
or coerce are rejected rather than presented incompletely.

## Exact consent and limits

**Exact consent** (the meaning used here) is an in-memory approval of one complete
tool/input/cwd combination under the current root runtime and policy. It is not a
permission pattern or permission-system session grant. JSON field order is significant:
reordered inputs may require another approval rather than widening a grant. It is never persisted or
published through the shared child registry.

Only native built-in provenance can qualify. Pi exposes description, parameter
schema, annotations, namespace, exposure and source metadata, but **not execution
function identity**. Unknown, duplicate, SDK and extension definitions therefore
receive approval once only. Unrepresentable tool metadata fails closed; snapshots
include non-enumerable schema fields as well as ordinary JSON fields. Even native provenance is metadata from a trusted Pi
runtime, not proof against malicious extensions that replace private runtime objects
while preserving every exposed field. This gate is not a security boundary against
trusted executable extensions. Reload always constructs fresh consent storage.

Consent lookup happens only in the root OFF branch, after deterministic denials and
path checks. Protected writes never reuse consent. Policy, model/session identity,
registry metadata and active-tool changes invalidate consent when observed; explicit
lifecycle and configuration events clear it immediately. Ordinary next-turn approval
invalidation does not clear consent. Before accepting a dialog, the gate rechecks
complete action identity, policy, registry, cancellation, paths and deterministic
denials. The existing shared delegated V1 registry is unchanged. A parent's approved
launch never approves child calls.

## Verification

```bash
npm run check
npm run typecheck
npm run build
npm test
npm pack --dry-run
uvx vantage-check README.md docs/approval-ui.md docs/permission-ui-license.md
```

The native UI suite loads the published dependency through Pi **0.99.1**, not only
mock imports. It checks fresh numeric selection, safe Enter, Escape, original reason
editing, complete details, scrolling, resize, narrow viewports, control-character
escaping, abort/timeout teardown, mutation, exact consent, revocation, concurrency,
root/child isolation, and native SDK metadata. The SDK fixture emits preflight events
without executing tools or sending model prompts; it forbids classifier streaming.

The package test installs the packed artifact outside the checkout with runtime
dependencies and no automatically installed peers. It verifies adapter discovery,
one production gate, and no donor registrations, and tests missing dependency,
wrong version and missing private entry failures. npm registry downloads may occur;
no model services are called. The automated package suite uses
`--ignore-scripts --legacy-peer-deps`. A separate clean packed consumer also passed
normal installation with scripts enabled and default peer resolution, then all 41
native checks against those installed dependencies. Parser installation is verified
in the jail fixture; ordinary host deployment is still **not verified**.

In the implementation environment, snapshots use the host's `dark-readable` theme
from its configured light/dark pair. Portable test environments fall back to Pi's
built-in dark theme. These are actual themed component renders, not a physical
terminal capture. Bundled Pi loading and a live host-terminal interaction remain
unverified. The private interface is deliberately pinned; upgrading it requires
rerunning these tests and reviewing output-structure assumptions.

The pinned Pi 0.99.1 development fixture ships an npm shrinkwrap containing
brace-expansion 5.0.9, for which npm audit reports a high-severity advisory. npm update
and npm audit fix do not replace that upstream shrinkwrap pin. This is a development
fixture dependency, not a new automode runtime dependency; it is retained to test the
requested native version rather than silently change the host under test.
