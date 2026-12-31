import { exactJson } from "./donor-ui.ts";

/** Instance-local, ephemeral; never persisted or exported through the child registry. */
export class ExactSessionConsent {
  private readonly grants = new Set<string>();
  has(identity: string): boolean { return this.grants.has(identity); }
  add(identity: string): void { this.grants.add(identity); }
  clear(): void { this.grants.clear(); }
}

/** All metadata exposed by Pi, including schema, annotations, namespace and provenance. */
export function registryIdentity(tools: readonly unknown[]): string {
  const seen = new Set<object>();
  function snapshot(value: unknown): unknown {
    if (value === undefined) return ["undefined"];
    if (value === null || typeof value === "string" || typeof value === "boolean") return [typeof value, value];
    if (typeof value === "number" && Number.isFinite(value)) return ["number", Object.is(value, -0) ? "-0" : value];
    if (!value || typeof value !== "object" || seen.has(value) || Object.getOwnPropertySymbols(value).length) {
      throw new Error("Unrepresentable tool metadata");
    }
    const prototype = Object.getPrototypeOf(value);
    if (Array.isArray(value) ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) throw new Error("Opaque tool metadata");
    seen.add(value);
    const entries = Object.entries(Object.getOwnPropertyDescriptors(value)).map(([name, descriptor]) => {
      if (!("value" in descriptor)) throw new Error("Computed tool metadata");
      return [name, descriptor.enumerable, snapshot(descriptor.value)];
    });
    seen.delete(value);
    return [Array.isArray(value) ? "array" : "object", entries];
  }
  // Include TypeBox's non-enumerable schema fields; JSON.stringify alone loses them.
  return JSON.stringify(snapshot(tools));
}

/** Only native built-in provenance supports reuse. SDK/extension implementations are opaque. */
export function actionIdentity(
  event: { toolName: string; input: unknown }, cwd: string, policy: unknown,
  tools: readonly any[],
): string | undefined {
  const matches = tools.filter(tool => tool.name === event.toolName);
  if (matches.length !== 1) return undefined;
  const tool = matches[0];
  if (tool.sourceInfo?.source !== "builtin" || tool.sourceInfo.path !== `builtin:${event.toolName}` ||
    typeof tool.description !== "string" || !tool.parameters) return undefined;
  return JSON.stringify([event.toolName, exactJson(event.input), cwd, policy, registryIdentity(tools)]);
}
