import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import "../helpers/pi-sdk-resolver.mjs";

const {
  default: usageCapture,
  appendUsageAuditRecord,
  attachProviderResponse,
  buildUsageAuditRecord,
  DEFAULT_HEADER_ALLOWLIST,
  isStorableHeader,
  pickCapturedHeaders,
} = await import("../../extensions/usage-capture.ts");

test("usage-capture allowlists cross-provider request-id headers and redacts secrets", () => {
  const picked = pickCapturedHeaders({
    "X-Request-Id": "00000-copilot-req",
    "Request-Id": "req-anthropic",
    "X-Amzn-RequestId": "amzn-req-1",
    "X-Goog-Request-Id": "goog-req-1",
    "X-OpenRouter-Request-Id": "or-req-1",
    "X-Ratelimit-Remaining-Tokens": "9000",
    "Authorization": "Bearer secret",
    "X-Api-Key": "secret-key",
  });
  assert.deepEqual(picked, {
    "x-request-id": "00000-copilot-req",
    "request-id": "req-anthropic",
    "x-amzn-requestid": "amzn-req-1",
    "x-goog-request-id": "goog-req-1",
    "x-openrouter-request-id": "or-req-1",
    "x-ratelimit-remaining-tokens": "9000",
  });
  assert.ok(DEFAULT_HEADER_ALLOWLIST.includes("x-request-id"));
  assert.ok(DEFAULT_HEADER_ALLOWLIST.includes("request-id"));
  assert.ok(DEFAULT_HEADER_ALLOWLIST.includes("x-amzn-requestid"));
  assert.ok(DEFAULT_HEADER_ALLOWLIST.includes("x-goog-request-id"));
  assert.ok(DEFAULT_HEADER_ALLOWLIST.includes("x-openrouter-request-id"));
});

test("attachProviderResponse preserves an already-captured core providerResponse when pending is null", () => {
  const message = {
    role: "assistant",
    providerResponse: {
      captured: true,
      status: 200,
      headers: { "x-request-id": "00000-core-req" },
    },
  };
  attachProviderResponse(message, null);
  assert.deepEqual(message.providerResponse, {
    captured: true,
    status: 200,
    headers: { "x-request-id": "00000-core-req" },
  });
});

test("attachProviderResponse writes captured: false when neither core nor extension captured a response", () => {
  const message = { role: "assistant" };
  attachProviderResponse(message, null);
  assert.deepEqual(message.providerResponse, { captured: false, headers: {} });
});

test("MATT-PI-9: --no-session emits durable strictly content-free llm-usage-v1 JSONL records on ok/error/aborted turns", async () => {
  const auditDir = mkdtempSync(join(tmpdir(), "usage-audit-test-"));
  const prevEnv = process.env.PI_USAGE_AUDIT_DIR;
  process.env.PI_USAGE_AUDIT_DIR = auditDir;
  try {
    const handlers = new Map();
    const fakePi = {
      on(event, fn) {
        handlers.set(event, fn);
      },
    };
    usageCapture(fakePi);

    const noSessionCtx = {
      cwd: "/workspace/demo",
      isIdle: () => false,
      modelRegistry: { getProviderAuth: async () => ({ auth: { apiKey: "sk-super-secret-key" }, source: "env" }) },
      sessionManager: {
        getSessionFile: () => undefined,
        getSessionId: () => "ephemeral-sess-1",
        getHeader: () => ({ parentSession: "parent-sess-0" }),
      },
    };

    // 1. Completed turn with response headers and secret prompt/content that MUST NOT appear on disk
    handlers.get("turn_start")();
    handlers.get("after_provider_response")(
      { status: 200, headers: { "X-Request-Id": "req-no-session-1", Authorization: "Bearer TOP_SECRET" } },
      noSessionCtx,
    );
    await handlers.get("message_end")(
      {
        message: {
          role: "assistant",
          provider: "github-copilot",
          model: "gemini-4-neon",
          api: "openai-completions",
          timestamp: Date.UTC(2026, 11, 22, 2, 0, 0),
          responseId: "resp-1",
          stopReason: "stop",
          content: [{ type: "text", text: "SENSITIVE_ASSISTANT_BODY_DO_NOT_LEAK" }],
          usage: { input: 100, output: 50, cacheRead: 25, cacheWrite: 0, totalTokens: 175, cost: { total: 0.0042 } },
        },
      },
      noSessionCtx,
    );

    // 2. Errored billable turn with no response headers
    handlers.get("turn_start")();
    await handlers.get("message_end")(
      {
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-sonnet-4",
          api: "anthropic-messages",
          timestamp: Date.UTC(2026, 11, 22, 2, 1, 0),
          stopReason: "error",
          errorMessage: "SENSITIVE_ERROR_PROMPT_CONTEXT",
          usage: { input: 40, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 40 },
        },
      },
      noSessionCtx,
    );

    const files = readdirSync(auditDir);
    assert.deepEqual(files, ["2026-12-22.jsonl"]);
    const raw = readFileSync(join(auditDir, "2026-12-22.jsonl"), "utf8");
    assert.ok(!raw.includes("SENSITIVE_ASSISTANT_BODY_DO_NOT_LEAK"));
    assert.ok(!raw.includes("SENSITIVE_ERROR_PROMPT_CONTEXT"));
    assert.ok(!raw.includes("TOP_SECRET"));
    assert.ok(!raw.includes("sk-super-secret-key"));

    const records = raw.trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(records.length, 2);
    assert.equal(records[0].schema, "llm-usage-v1");
    assert.equal(records[0].producer, "matt-pi");
    assert.equal(records[0].session_id, "ephemeral-sess-1");
    assert.equal(records[0].parent_session_id, "parent-sess-0");
    assert.equal(records[0].provider, "github-copilot");
    assert.equal(records[0].model, "gemini-4-neon");
    assert.equal(records[0].request_id, "req-no-session-1");
    assert.equal(records[0].http_status, 200);
    assert.equal(records[0].outcome, "ok");
    assert.deepEqual(records[0].usage, {
      input: 100,
      output: 50,
      cache_read: 25,
      cache_write: 0,
      total_tokens: 175,
      cost_total: 0.0042,
    });
    assert.equal(records[1].outcome, "error");
    assert.equal(records[1].usage.total_tokens, 40);

    // 3. Persisted session does not write duplicate records under default auditSink="no-session"
    const persistedCtx = {
      ...noSessionCtx,
      sessionManager: {
        ...noSessionCtx.sessionManager,
        getSessionFile: () => "/home/agent/.pi/agent/sessions/persisted.jsonl",
      },
    };
    handlers.get("turn_start")();
    await handlers.get("message_end")(
      {
        message: {
          role: "assistant",
          provider: "github-copilot",
          model: "gemini-4-neon",
          timestamp: Date.UTC(2026, 11, 22, 2, 2, 0),
          stopReason: "stop",
          usage: { input: 10, output: 5, totalTokens: 15 },
        },
      },
      persistedCtx,
    );
    const linesAfterPersisted = readFileSync(join(auditDir, "2026-12-22.jsonl"), "utf8").trim().split("\n");
    assert.equal(linesAfterPersisted.length, 2);

    // Direct helper check for aborted outcome
    const abortedRec = buildUsageAuditRecord(
      { role: "assistant", stopReason: "aborted", timestamp: Date.UTC(2026, 11, 22, 2, 3, 0), usage: { input: 5, output: 2, totalTokens: 7 } },
      noSessionCtx,
      42,
    );
    assert.equal(abortedRec.outcome, "aborted");
    assert.equal(abortedRec.duration_ms, 42);
    assert.ok(await appendUsageAuditRecord(abortedRec, auditDir));
  } finally {
    if (prevEnv === undefined) delete process.env.PI_USAGE_AUDIT_DIR;
    else process.env.PI_USAGE_AUDIT_DIR = prevEnv;
    rmSync(auditDir, { recursive: true, force: true });
  }
});

test("mixed-case headerAllowlist entries are normalized case-insensitively", () => {
  const allowlist = ["X-RateLimit-Remaining", "X-Request-Id"];
  assert.equal(isStorableHeader("x-ratelimit-remaining", allowlist), true);
  assert.deepEqual(
    pickCapturedHeaders({ "X-RateLimit-Remaining": "42", "X-Request-Id": "req-1", Authorization: "secret" }, allowlist),
    { "x-ratelimit-remaining": "42", "x-request-id": "req-1" },
  );
});
