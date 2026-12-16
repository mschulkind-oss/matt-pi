import assert from "node:assert/strict";
import test from "node:test";
import "../helpers/pi-sdk-resolver.mjs";

const {
  attachProviderResponse,
  DEFAULT_HEADER_ALLOWLIST,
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
