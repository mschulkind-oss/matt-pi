import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { approvalPayload, exactJson, requestDonorApproval, type ManualDecision } from "./donor-ui.ts";

export const MANUAL_TIMEOUT_MS = 300_000;
export const APPROVE_ONCE = "Approve once";

/** JSON notation makes control/bidirectional characters visible, not executable. */
export function approvalText(tool: string, cwd: string, input: unknown): string {
  exactJson(input);
  return JSON.stringify({ tool, cwd, input }, null, 2).replace(
    /[\u007f-\u009f\u061c\ufeff\u200b-\u200f\u2028-\u202e\u2060-\u206f]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/** RPC clients receive lossless pages; their own UI owns viewport layout. */
export function approvalPages(text: string): string[] {
  const lines = text.split("\n").flatMap((line) => line.match(/.{1,60}/gu) ?? [""]);
  const pages: string[] = [];
  for (let i = 0; i < lines.length; i += 10) pages.push(lines.slice(i, i + 10).join("\n"));
  return pages;
}

/** Serialize root dialogs without granting queued or cancelled requests. */
export class ManualApprovalQueue {
  private tail: Promise<unknown> = Promise.resolve();
  async run(signal: AbortSignal, task: () => Promise<ManualDecision>): Promise<ManualDecision> {
    let cancel: (() => void) | undefined;
    const dialog = this.tail.then(() => signal.aborted ? "deny" as const : task());
    this.tail = dialog.catch(() => "deny");
    try {
      return await Promise.race([dialog, new Promise<ManualDecision>(resolve => {
        cancel = () => resolve("deny");
        signal.addEventListener("abort", cancel, { once: true });
        if (signal.aborted) cancel();
      })]);
    } catch { return "deny"; }
    finally { if (cancel) signal.removeEventListener("abort", cancel); }
  }
}

type UiCaps = { uiCapabilities?: { components?: boolean; overlays?: boolean } };

function canUseDonorApproval(ctx: ExtensionContext): boolean {
  return ctx.mode === "tui" || Boolean((ctx.ui as UiCaps | undefined)?.uiCapabilities?.overlays) && Boolean((ctx.ui as UiCaps | undefined)?.uiCapabilities?.components);
}

export async function requestActionApproval(
  ctx: ExtensionContext, event: { toolName: string; input: unknown }, cwd: string,
  signal: AbortSignal, reusable: boolean,
): Promise<ManualDecision> {
  if (canUseDonorApproval(ctx)) return requestDonorApproval(ctx, approvalPayload(event.toolName, cwd, event.input), signal, reusable);
  return await requestManualApproval(ctx, approvalText(event.toolName, cwd, event.input), signal) ? "once" : "deny";
}

/** Navigation is not approval. Only the last page offers a one-call grant. */
export async function requestManualApproval(
  ctx: ExtensionContext,
  text: string,
  signal: AbortSignal,
): Promise<boolean> {
  if (!ctx.hasUI || signal.aborted) return false;
  if (canUseDonorApproval(ctx)) {
    // Compatibility helper used by existing callers; the gate passes structured input directly.
    try {
      const { tool, cwd, input } = JSON.parse(text);
      return (await requestDonorApproval(ctx, approvalPayload(tool, cwd, input), signal, false)) === "once";
    } catch { return false; }
  }
  if (typeof ctx.ui.select !== "function") return false;
  const pages = approvalPages(text);
  const deadline = Date.now() + MANUAL_TIMEOUT_MS;
  let page = 0;
  while (!signal.aborted && Date.now() < deadline) {
    const choices = ["Deny"];
    if (page > 0) choices.push("Previous input page");
    if (page < pages.length - 1) choices.push("Next input page");
    else choices.push(APPROVE_ONCE);
    // Also bound the wait if a UI implementation fails to honor timeout/signal.
    const remaining = deadline - Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancel: (() => void) | undefined;
    try {
      const choice = await Promise.race([
        ctx.ui.select(
          `Manual approval — input ${page + 1}/${pages.length}\n${pages[page]}`,
          choices,
          { signal, timeout: remaining },
        ),
        new Promise<undefined>((resolve) => {
          cancel = () => resolve(undefined);
          signal.addEventListener("abort", cancel, { once: true });
          timer = setTimeout(cancel, remaining);
        }),
      ]);
      if (signal.aborted || Date.now() >= deadline) return false;
      if (choice === APPROVE_ONCE && page === pages.length - 1) return true;
      if (choice === "Next input page" && page < pages.length - 1) page++;
      else if (choice === "Previous input page" && page > 0) page--;
      else return false;
    } catch {
      return false;
    } finally {
      if (timer) clearTimeout(timer);
      if (cancel) signal.removeEventListener("abort", cancel);
    }
  }
  return false;
}
