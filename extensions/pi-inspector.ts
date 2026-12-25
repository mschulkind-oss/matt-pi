/**
 * pi-inspector — the profiler's attachable inspector, opened by the pi process itself.
 *
 * WHY. The profiler ([`yolo-packs/pi-profiler/src/`](../../../../yolo-packs/pi-profiler/src/)) samples a live
 * pi over the Node inspector. Board item 163 opened one for every node process in the jail
 * by putting `NODE_OPTIONS=--inspect=127.0.0.1:0 --inspect-publish-uid=http` in the jail's
 * `env_sources`; that also stopped Claude Code from starting, because `[env]` is inherited
 * by every program the owner runs and a program that inspects its environment can refuse to
 * start over one. `d1d53bace` removed it. The requirement is both halves at once: the
 * profiler works, and nothing else in the jail is affected.
 *
 * WHAT THIS IS. An extension runs inside the pi process, so `inspector.open(0,
 * "127.0.0.1")` gives the profiler an ephemeral loopback port with no environment variable
 * at all. It is scoped to pi by construction: no other program in the jail sees it, and
 * `claude --help` is untouched. The port is discoverable by pid — the profiler reads the
 * target's own listening sockets from `/proc` — so an attach needs no `SIGUSR1` and no
 * `--consent`.
 *
 * WHY THE FACTORY, NOT `session_start`. Node prints "Debugger listening on ws://…" to
 * stderr when the inspector starts, and there is no runtime switch to suppress it
 * (`--inspect-publish-uid=http` is a bootstrap flag; `inspector.open()` ignores it). The
 * factory runs before the TUI takes the screen, so the banner lands in ordinary scrollback
 * beside pi's other startup lines. At `session_start` the TUI is already drawing, and the
 * banner corrupts the frame until the next full redraw. The cost of the factory is that
 * extensions also load for `--help` and `--list-models`, so those two are skipped by name:
 * they print metadata and exit, and a debugger banner on their stderr is noise nobody asked
 * for.
 *
 * WHERE IT OPENS. Inside a jail only, detected by `YOLO_JAIL=1`, and only for interactive
 * sessions (TTY stdout without `-p`/`--print`/`--mode json`/`--mode rpc`). A jail's loopback
 * is its own network namespace, so its inspector is unreachable from the host and from every
 * other jail — which is what bounds downside (d) in the profiler reference.
 * Headless/non-interactive runs stay closed by default so long drains do not retain inspector
 * protocol state or emit debugger banners on stderr.
 * On the host there is no such bound: a `127.0.0.1` inspector there is a standing
 * arbitrary-code-execution surface for any local process, so the extension stays closed
 * and `PI_INSPECTOR=1` is the explicit opt-in.
 *
 * THE SWITCH. `PI_INSPECTOR` overrides the default in either direction: `0` (also `off`,
 * `false`, `no`) makes the extension inert anywhere, and `1` (also `on`, `true`, `yes`)
 * opens it anywhere (including headless runs or outside a jail). Unset means on for
 * interactive sessions inside a jail and off otherwise. It is an ordinary environment
 * variable, not `NODE_OPTIONS`: it reaches only pi, and only this extension reads it.
 *
 * RELOAD. The inspector is process-scoped, not session-scoped: `/reload` re-runs the
 * factory, which sees `inspector.url()` already set and does not reopen (a second
 * `inspector.open()` throws "Inspector is already activated"). Nothing is registered on
 * `session_shutdown`, because closing the inspector there would take the profiler's port
 * away from the session that is still running.
 */
import { open as openInspector, url as inspectorURL } from "node:inspector";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** The environment variable that turns the inspector off, or forces it on outside a jail. */
export const INSPECTOR_SWITCH = "PI_INSPECTOR";

/** The environment variable yolo sets in every process it runs inside a jail. */
export const JAIL_SWITCH = "YOLO_JAIL";

const OFF = new Set(["0", "off", "false", "no"]);
const ON = new Set(["1", "on", "true", "yes"]);
const HEADLESS_MODES = new Set(["json", "rpc"]);

export interface InspectorWantedOptions {
  argv?: readonly string[];
  stdoutIsTTY?: boolean;
}

/**
 * True for non-interactive/headless invocations (`-p`, `--print`, `--mode json`,
 * `--mode rpc`, or non-TTY stdout). Arguments after `--` are files or prompts, not
 * flags, so scanning stops there.
 */
export function headlessInvocation(
  argv: readonly string[] = process.argv.slice(2),
  stdoutIsTTY: boolean = Boolean(process.stdout.isTTY),
): boolean {
  if (!stdoutIsTTY) return true;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") return false;
    if (arg === "-p" || arg === "--print") return true;
    if (arg === "--mode") {
      const mode = argv[i + 1];
      if (mode !== undefined && HEADLESS_MODES.has(mode)) return true;
      if (mode !== undefined && !mode.startsWith("-")) i++;
      continue;
    }
    if (arg.startsWith("--mode=")) {
      const mode = arg.slice("--mode=".length);
      if (HEADLESS_MODES.has(mode)) return true;
    }
  }
  return false;
}

/**
 * Whether this process should open an inspector. The switch wins; unset means on for
 * interactive sessions inside a jail (whose loopback is its own netns) and off for
 * headless/non-TTY runs or on the host.
 */
export function inspectorWanted(
  env: NodeJS.ProcessEnv = process.env,
  options?: InspectorWantedOptions,
): boolean {
  const value = (env[INSPECTOR_SWITCH] ?? "").trim().toLowerCase();
  if (OFF.has(value)) return false;
  if (ON.has(value)) return true;
  if (env[JAIL_SWITCH] !== "1") return false;
  return !headlessInvocation(options?.argv, options?.stdoutIsTTY);
}

/**
 * True for the invocations that print metadata and exit without a session. This mirrors
 * pi's own `isPlainRuntimeMetadataCommand` (help or `--list-models`); `--version` never
 * loads extensions, so it needs no entry. Arguments after `--` are files or a message, not
 * flags, so scanning stops there.
 */
export function metadataOnly(argv: readonly string[]): boolean {
  for (const arg of argv) {
    if (arg === "--") return false;
    if (arg === "--help" || arg === "-h" || arg === "--list-models") return true;
  }
  return false;
}

export default function (pi: ExtensionAPI): void {
  if (!inspectorWanted()) return;
  if (metadataOnly(process.argv.slice(2))) return;
  // `--inspect` (or another extension) may already have opened one; reopening throws.
  if (inspectorURL()) return;
  openInspector(0, "127.0.0.1");
}
