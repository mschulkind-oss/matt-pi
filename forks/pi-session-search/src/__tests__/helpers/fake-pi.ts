/**
 * Minimal pi host for driving the extension's lifecycle in tests: a temp
 * project whose .pi/settings.json points pi-session-search at a temp base
 * (config + index), with session dirs inside the same tree.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Test processes launched from a pi-subagents child shell inherit subagent
// markers that would otherwise suppress interactive startup in unrelated tests.
for (const key of [
  "PI_SUBAGENT_CHILD",
  "PI_SUBAGENT_DEPTH",
  "PI_SUBAGENT_PARENT_SESSION",
  "PI_SUBAGENT_RUNNER_PID",
  "PI_ASYNC_NATIVE_RUNNER",
]) {
  delete process.env[key];
}

/**
 * How long a wait for the index worker's first sync may go before the test calls
 * it stuck.
 *
 * A CEILING FOR A HUNG WORKER, NEVER AN EXPECTATION. Every caller waits on the
 * real state the worker publishes, so a loaded machine makes the wait longer and
 * the verdict does not change. It is shared rather than repeated because the
 * short per-call values this replaces (5 s, 20 s) were guesses about load, and a
 * guess is what reddens beside a busy drain with nothing wrong.
 */
export const SYNC_COMPLETE_BUDGET_MS = 180_000;

export interface FakeHost {
  root: string;
  sessionsDir: string;
  indexDir: string;
  sent: { message: any; options: any }[];
  notes: string[];
  start(): Promise<void>;
  shutdown(): Promise<void>;
  tool(name: string, params: Record<string, unknown>): Promise<string>;
  cleanup(): void;
}

export function writeSession(dir: string, id: string, userMsg: string, extraLines: string[] = []): void {
  mkdirSync(dir, { recursive: true });
  const lines = [
    JSON.stringify({ type: "session", version: 1, id, timestamp: "2026-01-15T10:00:00Z", cwd: "/tmp/proj" }),
    JSON.stringify({
      type: "message",
      id: "m1",
      parentId: null,
      timestamp: "2026-01-15T10:00:01Z",
      message: { role: "user", content: [{ type: "text", text: userMsg }] },
    }),
    ...extraLines,
  ];
  writeFileSync(join(dir, `${id}.jsonl`), lines.join("\n"), "utf8");
}

export function createFakeHost(
  root: string,
  extension: (pi: any) => void,
  config: Record<string, unknown> = {},
  ctxOverrides: Record<string, unknown> = {},
): FakeHost {
  rmSync(root, { recursive: true, force: true });
  const base = join(root, "base");
  const sessionsDir = join(root, "sessions", "--tmp-proj--");
  mkdirSync(join(root, ".pi"), { recursive: true });
  mkdirSync(base, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(
    join(root, ".pi", "settings.json"),
    JSON.stringify({ "pi-session-search": { localPath: base } }),
  );
  writeFileSync(
    join(base, "config.json"),
    JSON.stringify({
      sessionDir: join(root, "sessions"),
      archiveDir: join(root, "archive"),
      claudeSessionDir: false,
      agySessionDirs: false,
      sync: { interval: -1 },
      ...config,
    }),
  );

  const handlers = new Map<string, (event: any, ctx: any) => Promise<void> | void>();
  const tools = new Map<string, any>();
  const sent: { message: any; options: any }[] = [];
  const notes: string[] = [];
  extension({
    on: (event: string, fn: any) => handlers.set(event, fn),
    registerTool: (t: any) => tools.set(t.name, t),
    registerCommand: () => {},
    sendMessage: (message: any, options: any) => sent.push({ message, options }),
  });
  const ctx = {
    cwd: root,
    hasUI: true,
    ui: { notify: (m: string) => notes.push(m), setStatus: () => {} },
    sessionManager: { getEntries: () => [] },
    ...ctxOverrides,
  };

  return {
    root,
    sessionsDir,
    indexDir: join(base, "index"),
    sent,
    notes,
    start: async () => handlers.get("session_start")!({ type: "session_start", reason: "startup" }, ctx),
    shutdown: async () => handlers.get("session_shutdown")!({ type: "session_shutdown" }, ctx),
    tool: async (name, params) => (await tools.get(name).execute("call", params)).content[0].text,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

/**
 * Poll until the saved index is loaded (the state after `index.load()`, before the
 * initial sync finishes). session_start no longer waits for the load, so a test that
 * asserts index-backed answers waits for the state it needs rather than assuming it.
 */
export async function untilLoaded(host: FakeHost, budgetMs = SYNC_COMPLETE_BUDGET_MS): Promise<void> {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    const text = await host.tool("session_list", { limit: 50 });
    if (!/loading the saved index/.test(text)) return;
    if (Date.now() > deadline) {
      throw new Error(`saved index still loading after ${budgetMs}ms (stuck-worker ceiling): ${text}`);
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

/**
 * Poll a tool until its text no longer carries the warming note. `budgetMs` is a
 * ceiling for a sync that never finishes, not the pass condition: a caller waits
 * on the real state, so a loaded machine moves the clock and not the verdict.
 */
export async function untilWarm(host: FakeHost, budgetMs: number): Promise<string> {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    const text = await host.tool("session_list", { limit: 50 });
    if (!/index warming/.test(text)) return text;
    if (Date.now() > deadline) {
      throw new Error(`index still warming after ${budgetMs}ms (stuck-worker ceiling): ${text}`);
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}
