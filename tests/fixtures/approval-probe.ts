// Transport fixture: real Pi UI and gate, synthetic model-tool preflight.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createPiAutomode } from "../../extensions/auto-mode/extension.ts";
import { baseConfig } from "../test-helpers.ts";
export default function (pi: ExtensionAPI) {
  let gate: any;
  const wrapped = new Proxy(pi, { get(target, key) {
    if (key === "on") return (event: string, handler: any) => {
      if (event === "tool_call") gate = handler;
      return (target.on as any)(event, handler);
    };
    return Reflect.get(target, key);
  } });
  createPiAutomode({ loadConfig: () => baseConfig({ enabled: false }) })(wrapped);
  pi.registerCommand("approval-probe", { handler: async (args, ctx) => {
    const probeCtx = args === "timeout" ? { ...ctx, ui: { ...ctx.ui,
      select: (title: string, choices: string[], options: any) => ctx.ui.select(title, choices, { ...options, timeout: 100 }),
    } } : ctx;
    const result = await gate({ toolName: "read", input: { path: "harmless-probe" } }, probeCtx);
    ctx.ui.notify(result?.block ? "PROBE_BLOCKED" : "PROBE_EFFECT", "info");
  } });
}
