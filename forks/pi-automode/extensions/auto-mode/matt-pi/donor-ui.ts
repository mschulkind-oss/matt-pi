import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text, matchesKey, truncateToWidth, type Component, type KeybindingsManager } from "@earendil-works/pi-tui";

export type ManualDecision = "once" | "session" | "deny";
type DonorDecision = { approved: boolean; state: string };
type Theme = { fg(color: any, text: string): string };
type DisposableComponent = Component & { dispose?: () => void };
const stripAnsi = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, "");
type Terminal = { columns: number; rows: number };
const denied: DonorDecision = { approved: false, state: "denied" };
export const SESSION_LABEL = "Allow this EXACT action for current session";
const ONCE_LABEL = "Allow once (session reuse unavailable)";

/** Reject JSON's silent omissions and coercions before presenting or matching consent. */
export function exactJson(value: unknown): string {
  const seen = new Set<object>();
  function check(v: unknown): void {
    if (v === null || typeof v === "string" || typeof v === "boolean") return;
    if (typeof v === "number" && Number.isFinite(v) && !Object.is(v, -0)) return;
    if (!v || typeof v !== "object" || seen.has(v)) throw new Error("Input is not lossless JSON");
    const prototype = Object.getPrototypeOf(v);
    if (Array.isArray(v) ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) throw new Error("Non-JSON object");
    seen.add(v);
    const descriptors = Object.getOwnPropertyDescriptors(v);
    if (Object.getOwnPropertySymbols(v).length) throw new Error("Symbol input");
    for (const [k, d] of Object.entries(descriptors)) {
      if (Array.isArray(v) && k === "length") continue;
      if (!d.enumerable || !("value" in d)) throw new Error("Hidden or computed input");
      check(d.value);
    }
    if (Array.isArray(v)) {
      if (Object.keys(v).length !== v.length) throw new Error("Sparse or extended array");
      for (let i = 0; i < v.length; i++) if (!Object.hasOwn(v, i)) throw new Error("Sparse or extended array");
    }
    seen.delete(v);
  }
  check(value);
  return JSON.stringify(value);
}

/** Escape every untrusted display string; keep only intended newlines in serialized JSON. */
export function sanitizeApprovalField(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u061c\ufeff\u200b-\u200f\u2028-\u202e\u2060-\u206f]/g,
    c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
export function approvalPayload(tool: string, cwd: string, input: unknown) {
  const complete = JSON.stringify(JSON.parse(exactJson(input)), null, 2).replace(
    /[\u007f-\u009f\u061c\ufeff\u200b-\u200f\u2028-\u202e\u2060-\u206f]/g,
    c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  const fields = input as Record<string, unknown>;
  const preview = fields && typeof fields === "object"
    ? ["command", "path", "pattern", "url"].filter(k => typeof fields[k] === "string")
      .map(k => `${k}: ${sanitizeApprovalField(fields[k] as string)}`).join(" · ") : "";
  const name = sanitizeApprovalField(tool);
  return {
    kind: "tool", request: { requester: { agentName: null, forwarded: false, sessionId: null },
      surface: name, toolName: name, invokedToolName: null, value: name,
      matchedPattern: null, commandContext: null, executedUnit: null },
    evidence: [{ label: "cwd", text: sanitizeApprovalField(cwd), detail: null },
      ...(preview ? [{ label: "preview", text: preview, detail: null }] : []),
      { label: "complete input", text: complete, detail: null }], annotations: [],
  };
}

export function validateDonorManifest(manifest: { name?: string; version?: string }): void {
  if (manifest.name !== "@gotgenes/pi-permission-system" || manifest.version !== "36.2.1") {
    throw new Error("Unsupported approval UI dependency");
  }
}
async function loadDonor() {
  const require = createRequire(import.meta.url);
  const root = resolve(dirname(require.resolve("@gotgenes/pi-permission-system")), "..");
  validateDonorManifest(JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")));
  // Pi's own extension loader must process this import (including the donor's #src aliases).
  // Never import its public service or src/index.ts, which registers another gate.
  const donor = await import(resolve(root, "src/authority/permission-prompt-component.ts"));
  if (typeof donor.presentInlinePermissionPrompt !== "function") throw new Error("Missing donor UI");
  return donor.presentInlinePermissionPrompt as (...args: any[]) => Promise<DonorDecision>;
}

/** Version-specific output decoration; selection, reason editor, and rendering remain upstream. */
export function decorateDonorComponent(
  original: DisposableComponent, terminal: Terminal, keys: Pick<KeybindingsManager, "matches">,
  theme: Theme, done: (decision: DonorDecision) => void,
): DisposableComponent {
  let offset = 0, capacity = 1, closed = false, fresh = false;
  let columns = 0, rows = 0;
  const finish = (value: DonorDecision) => { if (!closed) { closed = true; done(value); } };
  // Upstream defaults Enter to Yes. Use its navigation model to select Deny before any render.
  original.handleInput?.("\x1b[B"); original.handleInput?.("\x1b[B");
  return {
    render(width) {
      if (closed) return [];
      try {
        if (width < 30 || terminal.rows < 12) throw new Error("Insufficient viewport");
        const lines = original.render(width);
        const plain = lines.map(stripAnsi);
        let split: number;
        let controls: string[];
        const one = plain.map(line => /^[▶ ] \(1\) Yes$/.test(line)).lastIndexOf(true);
        const two = plain.map(line => /^[▶ ] \(2\) /.test(line)).lastIndexOf(true);
        const three = plain.map(line => /^[▶ ] \(3\) No$/.test(line)).lastIndexOf(true);
        const reasonRow = plain.map(line => /^[▶ ] \(r\) No, provide reason$/.test(line)).lastIndexOf(true);
        const hint = plain.map(line => line.startsWith("↑/↓ move")).lastIndexOf(true);
        const sessionText = plain.slice(two, three).join(" ").replace(/^[▶ ] \(2\) /, "");
        const originalHint = plain.slice(hint).join(" ");
        const baseHint = "↑/↓ move · enter confirm · esc deny · press a letter, then again to confirm";
        const validHint = [baseHint, `${baseHint} · ctrl+o collapse`, `${baseHint} · ctrl+o full request`].includes(originalHint);
        if (one > 0 && two === one + 1 && three > two && reasonRow === three + 1 &&
          plain[one - 1] === "" && plain[reasonRow + 1] === "" && hint === reasonRow + 2 &&
          (sessionText === SESSION_LABEL || sessionText === ONCE_LABEL) &&
          validHint) {
          split = one - 1;
          controls = lines.slice(split, hint);
          controls[one - split] = controls[one - split].replace("Yes", "Allow once");
          controls[three - split] = controls[three - split].replace("No", "Deny");
          controls[reasonRow - split] = controls[reasonRow - split].replace("No, provide reason", "Deny, provide reason");
          controls.push(theme.fg("muted", "1/2/3 choose · Enter select · Esc deny · Ctrl+O details · PgUp/PgDn scroll"));
        } else {
          const reason = plain.lastIndexOf("Reason (required):");
          if (reason < 1 || plain.at(-1) !== "enter submit · esc back") throw new Error("Donor UI structure changed");
          split = reason - 1;
          controls = lines.slice(split);
          controls[controls.length - 1] = theme.fg("muted", "Enter submit · Esc deny · PgUp/PgDn scroll");
        }
        const pinned = controls.flatMap(line => new Text(line, 0, 0).render(width));
        const body = lines.slice(0, split);
        // Inline UI: reserve two terminal rows for the host, one for scroll status.
        capacity = terminal.rows - 3 - pinned.length;
        if (capacity < 1) throw new Error("Controls do not fit");
        if (columns !== terminal.columns || rows !== terminal.rows) offset = 0;
        offset = Math.min(offset, Math.max(0, body.length - capacity));
        columns = terminal.columns; rows = terminal.rows; fresh = true;
        return [...body.slice(offset, offset + capacity),
          truncateToWidth(`Request rows ${offset + 1}-${Math.min(body.length, offset + capacity)}/${body.length}`, width), ...pinned];
      } catch { finish(denied); return []; }
    },
    handleInput(data) {
      if (closed) return;
      if (matchesKey(data, "escape")) { finish(denied); return; }
      if (!fresh || columns !== terminal.columns || rows !== terminal.rows) { fresh = false; return; }
      if (matchesKey(data, "pageDown")) offset += capacity;
      else if (matchesKey(data, "pageUp")) offset = Math.max(0, offset - capacity);
      else { if (keys.matches(data, "app.tools.expand")) offset = 0; original.handleInput?.(data); }
      fresh = false;
    },
    invalidate() { fresh = false; original.invalidate(); },
    dispose() { closed = true; original.dispose?.(); },
  };
}

export async function requestDonorApproval(
  ctx: ExtensionContext, payload: ReturnType<typeof approvalPayload>, signal: AbortSignal,
  reusable: boolean, timeoutMs = 300_000,
): Promise<ManualDecision> {
  type UiCaps = { uiCapabilities?: { components?: boolean; overlays?: boolean } };
  if (!ctx.hasUI || !(ctx.mode === "tui" || Boolean((ctx.ui as UiCaps | undefined)?.uiCapabilities?.overlays) && Boolean((ctx.ui as UiCaps | undefined)?.uiCapabilities?.components)) || signal.aborted || typeof ctx.ui.custom !== "function") return "deny";
  let close: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  const deadline = Date.now() + timeoutMs;
  let cancelled!: (decision: DonorDecision) => void;
  const cancellation = new Promise<DonorDecision>(resolve => { cancelled = resolve; });
  const cancel = () => { expired = true; close?.(); cancelled(denied); };
  signal.addEventListener("abort", cancel, { once: true });
  timer = setTimeout(cancel, timeoutMs);
  try {
    const present = await Promise.race([loadDonor(), cancellation.then(() => undefined)]);
    if (!present) return "deny";
    if (expired || signal.aborted) return "deny";
    let mounted = false, committed = false;
    const ui = {
      ...ctx.ui,
      getToolsExpanded: () => ctx.ui.getToolsExpanded(),
      setToolsExpanded: (value: boolean) => ctx.ui.setToolsExpanded(value),
      custom: (factory: any, options: any) => ctx.ui.custom<DonorDecision>((tui, theme, keys, done) => {
        mounted = true;
        let wrapper: DisposableComponent;
        const complete = (value: DonorDecision) => {
          if (committed) return;
          committed = true;
          wrapper?.dispose?.();
          done(value);
        };
        close = () => complete(denied);
        const original = factory(tui, theme, keys, complete);
        wrapper = decorateDonorComponent(original, tui.terminal, keys, theme, complete);
        if (expired || signal.aborted) close();
        return { ...wrapper, handleInput(data: string) { wrapper.handleInput?.(data); tui.requestRender(); } };
      }, options),
    };
    const dialog = present({ mode: "tui", ui, doublePressToConfirm: false,
      budget: { maxRows: 6, fieldMaxWidth: 100 },
      dialogKeys: { approve: "1", approveSession: "2", approveSessionBoth: "b", deny: "3", denyWithReason: "r" },
      promptNotifications: [], notice: { title: "pi", body: "Manual approval" } },
    "Manual approval (5 min timeout)", payload, { sessionLabel: reusable ? SESSION_LABEL : ONCE_LABEL });
    const decision = await Promise.race([dialog, cancellation]);
    if (!mounted || !committed || expired || signal.aborted || Date.now() >= deadline) return "deny";
    if (decision?.approved === true && decision.state === "approved") return "once";
    if (decision?.approved === true && decision.state === "approved_for_session") return reusable ? "session" : "once";
    return "deny";
  } catch { close?.(); return "deny"; }
  finally { clearTimeout(timer); signal.removeEventListener("abort", cancel); }
}
