import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const cli = join(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "cli.js");

test("real RPC selection requires matching response; deny, approve, timeout and invalidation", { timeout: 30_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "automode-rpc-"));
  const child = spawn(process.execPath, [cli, "--offline", "--mode", "rpc", "--no-session", "--no-extensions", "--no-skills", "--no-context-files", "-e", resolve("tests/fixtures/approval-probe.ts")], {
    cwd: home, env: { ...process.env, HOME: home, PI_CODING_AGENT_DIR: join(home, "agent") }, stdio: ["pipe", "pipe", "pipe"],
  });
  const events: any[] = [];
  let buf = "", stderr = "";
  child.stderr.on("data", d => { stderr += d; });
  child.stdout.on("data", d => {
    buf += d;
    let end: number;
    while ((end = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, end); buf = buf.slice(end + 1);
      try { events.push(JSON.parse(line)); } catch { /* non-protocol output is caught by wait timeout */ }
    }
  });
  const send = (message: any) => child.stdin.write(JSON.stringify(message) + "\n");
  const wait = async (predicate: (e: any) => boolean) => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const found = events.find(predicate);
      if (found) return found;
      if (child.exitCode !== null) throw new Error(`Pi exited ${child.exitCode}: ${stderr}`);
      await new Promise(r => setTimeout(r, 10));
    }
    throw new Error(`RPC wait timed out: ${stderr}\n${JSON.stringify(events)}`);
  };
  try {
    send({ type: "get_commands", id: "ready" });
    const ready = await wait(e => e.id === "ready" && e.type === "response");
    assert.ok(ready.data.commands.some((c: any) => c.name === "automode"));
    for (const response of ["Deny", "Approve once", "timeout", "invalidate"]) {
      events.length = 0;
      send({ type: "prompt", message: `/approval-probe ${response === "timeout" ? "timeout" : ""}` });
      const request = await wait(e => e.method === "select");
      assert.deepEqual(request.options, ["Deny", "Approve once"]);
      assert.match(request.title, /harmless-probe/);
      assert.ok(request.timeout > 0 && request.timeout <= 300_000);
      assert.ok(!events.some(e => e.message === "PROBE_EFFECT"));
      send({ type: "extension_ui_response", id: "wrong-id", value: "Approve once" });
      await new Promise(r => setTimeout(r, 20));
      assert.ok(!events.some(e => e.message === "PROBE_EFFECT"));
      if (response === "invalidate") send({ type: "prompt", message: "/automode on" });
      else if (response !== "timeout") send({ type: "extension_ui_response", id: request.id, value: response });
      const result = await wait(e => /^PROBE_/.test(e.message ?? ""));
      assert.equal(result.message, response === "Approve once" ? "PROBE_EFFECT" : "PROBE_BLOCKED");
    }
  } finally {
    child.kill("SIGTERM");
    if (child.exitCode === null) await new Promise<void>(r => child.once("exit", () => r()));
    rmSync(home, { recursive: true, force: true });
  }
});

test("production source entry loads in isolated Pi and OFF reports manual", { timeout: 15_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "automode-source-"));
  const child = spawn(process.execPath, [cli, "--offline", "--mode", "rpc", "--no-session", "--no-extensions", "--no-skills", "--no-context-files", "-e", fileURLToPath(new URL("../extensions/auto-mode.ts", import.meta.url))], {
    cwd: home, env: { ...process.env, HOME: home, PI_CODING_AGENT_DIR: join(home, "agent") }, stdio: ["pipe", "pipe", "pipe"],
  });
  let output = "", stderr = "";
  child.stdout.on("data", d => { output += d; });
  child.stderr.on("data", d => { stderr += d; });
  try {
    child.stdin.write(JSON.stringify({ type: "prompt", message: "/automode off", id: "off" }) + "\n");
    const deadline = Date.now() + 10_000;
    while (!output.includes('"id":"off"') && Date.now() < deadline && child.exitCode === null) {
      await new Promise(r => setTimeout(r, 10));
    }
    const events = output.trim().split("\n").map(l => JSON.parse(l));
    assert.ok(events.some(e => e.id === "off" && e.success), stderr);
    assert.ok(events.some(e => /manual approval for this session/.test(e.message ?? "")));
    assert.ok(events.some(e => /AM ○ manual/.test(e.statusText ?? "")));
    assert.ok(!events.some(e => e.type === "extension_error"));
  } finally {
    child.kill("SIGTERM");
    if (child.exitCode === null) await new Promise<void>(r => child.once("exit", () => r()));
    rmSync(home, { recursive: true, force: true });
  }
});
