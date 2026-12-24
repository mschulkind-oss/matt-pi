import { existsSync } from "node:fs";
import type { ExtensionAPI, SessionStartEvent } from "@earendil-works/pi-coding-agent";

export const SESSION_LIFECYCLE_ENTRY = "session-lifecycle-v1";
type Action = "started" | "resumed" | "forked";
type Facts = { version: 1; action: Action; at: number };
type Dependencies = { now: () => number; persisted: (file: string | undefined) => boolean };

function decodeFacts(data: unknown): Facts | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  if (!("version" in data) || data.version !== 1 || !("action" in data) ||
      (data.action !== "started" && data.action !== "resumed" && data.action !== "forked") ||
      !("at" in data) || typeof data.at !== "number" || !Number.isSafeInteger(data.at) ||
      data.at < 0 || data.at > 8_640_000_000_000_000) return undefined;
  return { version: 1, action: data.action, at: data.at };
}
function describe(facts: Facts): string {
  const time = new Intl.DateTimeFormat("en-US", {
    year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
    second: "2-digit", timeZoneName: "short",
  }).format(facts.at);
  const label = { started: "Started", resumed: "Resumed", forked: "Forked" }[facts.action];
  return `${label} at ${time}`;
}

/** A visible session boundary, persisted as a raw entry rather than model context. */
export function registerSessionLifecycle(pi: ExtensionAPI, dependencies: Dependencies = {
  now: () => Date.now(), persisted: file => file !== undefined && existsSync(file),
}): void {
  pi.registerEntryRenderer(SESSION_LIFECYCLE_ENTRY, entry => {
    const facts = decodeFacts(entry.data);
    if (!facts) return undefined;
    const text = describe(facts);
    return { render: width => width > 0 ? [text.slice(0, width)] : [], invalidate() {} };
  });
  if (typeof pi.registerEntryHints === "function") {
    pi.registerEntryHints(SESSION_LIFECYCLE_ENTRY, entry => {
      const facts = decodeFacts(entry.data);
      return facts ? { label: describe(facts), status: "info" } : undefined;
    });
  }
  // This infrastructure notice must not disappear into tool counts on supporting SDKs.
  if (typeof pi.registerEntryActivity === "function") {
    pi.registerEntryActivity(SESSION_LIFECYCLE_ENTRY, entry => decodeFacts(entry.data)
      ? { disposition: "communication", origin: "extension", reason: "infrastructure" } : undefined);
  }

  let lastBoundary: string | undefined;
  pi.on("session_start", (event: SessionStartEvent, ctx) => {
    if ((ctx.mode !== "tui" && !ctx.hasUI) || event.reason === "reload") return;
    const boundary = `${event.reason}:${ctx.sessionManager.getSessionId()}`;
    if (boundary === lastBoundary) return;
    let action: Action;
    switch (event.reason) {
      case "startup": action = dependencies.persisted(ctx.sessionManager.getSessionFile()) ? "resumed" : "started"; break;
      case "new": action = "started"; break;
      case "resume": action = "resumed"; break;
      case "fork": action = "forked"; break;
      default: throw new Error("Unsupported session_start reason for the session lifecycle marker.");
    }
    const facts: Facts = { version: 1, action, at: dependencies.now() };
    if (!decodeFacts(facts)) throw new Error("Invalid observed session opening timestamp.");
    pi.appendEntry(SESSION_LIFECYCLE_ENTRY, facts);
    lastBoundary = boundary;
  });
}
export default function sessionLifecycle(pi: ExtensionAPI): void { registerSessionLifecycle(pi); }
