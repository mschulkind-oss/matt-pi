// Verifies that or-route detects OpenRouter 429 overload/shared-pool refusals
// with a provider_name, tracks per-model+upstream TTL cooldowns, and injects
// cooled-down upstreams into payload.provider.ignore on before_provider_request.
//
// Run: node --test tests/extensions/or-route-overload-cooldown.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const extensionPath = join(root, "extensions/or-route.ts");

function resolvePiSdk() {
  const candidates = [
    process.env.PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT,
    process.env.PI_CODING_AGENT_PACKAGE_ROOT,
    join(homedir(), ".local/share/pi-fork/node_modules/@earendil-works/pi-coding-agent"),
  ].filter((candidate) => typeof candidate === "string" && candidate.length > 0);
  const withDist = candidates.find((candidate) => existsSync(join(candidate, "dist/index.js")));
  if (withDist) return pathToFileURL(join(withDist, "dist/index.js")).href;
  return pathToFileURL(
    join(execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim(), "@earendil-works/pi-coding-agent/dist/index.js"),
  ).href;
}

const stripped = stripTypeScriptTypes(readFileSync(extensionPath, "utf8"), { mode: "strip" })
  .replaceAll('"@earendil-works/pi-coding-agent"', JSON.stringify(resolvePiSdk()));
const mod = await import(`data:text/javascript;base64,${Buffer.from(stripped).toString("base64")}`);

const MODEL_A = "deepseek/deepseek-v4.1-flash-1214:floor";
const MODEL_B = "qwen/qwen3-coder:floor";

const OVERLOAD_429_CODE =
  '429: {"error":{"message":"Provider returned error","code":429,"metadata":{"provider_name":"Morph","provider_error_code":"service_overloaded","limit_source":"upstream_provider_shared_pool"}}}';

const OVERLOAD_429_POOL_ONLY =
  '429: {"error":{"message":"Provider returned error","code":429,"metadata":{"provider_name":"Particle AI","limit_source":"upstream_provider_shared_pool","retry_after_seconds":2}}}';

const NON_OVERLOAD_429 =
  '429: {"error":{"message":"Rate limit exceeded","code":429,"metadata":{"provider_name":"Morph","limit_source":"openrouter_credits"}}}';

const NO_PROVIDER_429 =
  '429: {"error":{"message":"Provider returned error","code":429,"metadata":{"provider_error_code":"service_overloaded"}}}';

test("overloadedUpstreamFromError detects 429 service_overloaded and upstream_provider_shared_pool with provider_name", () => {
  assert.equal(mod.overloadedUpstreamFromError(OVERLOAD_429_CODE), "Morph");
  assert.equal(mod.overloadedUpstreamFromError(OVERLOAD_429_POOL_ONLY), "Particle AI");
  assert.equal(mod.overloadedUpstreamFromError(NON_OVERLOAD_429), undefined);
  assert.equal(mod.overloadedUpstreamFromError(NO_PROVIDER_429), undefined);
  assert.equal(mod.overloadedUpstreamFromError("500: {\"error\":{\"code\":500,\"metadata\":{\"provider_name\":\"Morph\",\"provider_error_code\":\"service_overloaded\"}}}"), undefined);
});

test("cooldowns track per model+upstream and expire after TTL", () => {
  let now = 1_000_000;
  const cooldowns = mod.createOverloadCooldowns({ ttlMs: 180_000, now: () => now });

  cooldowns.record(MODEL_A, "Morph");
  assert.deepEqual(cooldowns.active(MODEL_A), ["Morph"]);
  assert.deepEqual(cooldowns.active(MODEL_B), []);

  now += 179_999;
  assert.deepEqual(cooldowns.active(MODEL_A), ["Morph"]);

  now += 1;
  assert.deepEqual(cooldowns.active(MODEL_A), []);
});

test("withOverloadIgnores merges existing ignore entries and respects single-upstream provider.only", () => {
  let now = 1_000_000;
  const cooldowns = mod.createOverloadCooldowns({ ttlMs: 180_000, now: () => now });
  cooldowns.record(MODEL_A, "Morph");
  cooldowns.record(MODEL_A, "Particle AI");

  const merged = mod.withOverloadIgnores(
    { model: MODEL_A, provider: { ignore: ["Together", "Morph"], allow_fallbacks: true } },
    MODEL_A,
    cooldowns,
  );
  assert.deepEqual(merged, {
    model: MODEL_A,
    provider: { ignore: ["Together", "Morph", "Particle AI"], allow_fallbacks: true },
  });

  const pinnedSingle = mod.withOverloadIgnores(
    { model: MODEL_A, provider: { only: ["Morph"] } },
    MODEL_A,
    cooldowns,
  );
  assert.deepEqual(pinnedSingle, {
    model: MODEL_A,
    provider: { only: ["Morph"], ignore: ["Particle AI"] },
  });

  const pinnedOnlyMorph = mod.createOverloadCooldowns({ ttlMs: 180_000, now: () => now });
  pinnedOnlyMorph.record(MODEL_A, "Morph");
  assert.equal(
    mod.withOverloadIgnores({ model: MODEL_A, provider: { only: ["Morph"] } }, MODEL_A, pinnedOnlyMorph),
    undefined,
    "single-upstream provider.only skips exclusion and leaves payload unchanged",
  );

  const pinnedMulti = mod.withOverloadIgnores(
    { model: MODEL_A, provider: { only: ["Morph", "DeepInfra"] } },
    MODEL_A,
    pinnedOnlyMorph,
  );
  assert.deepEqual(pinnedMulti, {
    model: MODEL_A,
    provider: { only: ["Morph", "DeepInfra"], ignore: ["Morph"] },
  });
});

test("orRoute wires 429 overload detection in message_end to before_provider_request ignore injection", () => {
  const parent = process.env.YOLO_DURABLE_DIR
    ? join(process.env.YOLO_DURABLE_DIR, "tests", "or-route-overload")
    : tmpdir();
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, "or-route-overload-"));
  writeFileSync(join(dir, "settings.json"), '{"orRoute":{"enabled":true}}');

  const handlers = new Map();
  const pi = {
    on: (name, fn) => {
      const list = handlers.get(name) ?? [];
      list.push(fn);
      handlers.set(name, list);
      return () => {};
    },
    registerCommand: () => {},
  };
  const emit = (name, event, eventCtx) => {
    let result;
    for (const handler of handlers.get(name) ?? []) {
      const out = handler(event, eventCtx);
      if (out !== undefined) result = out;
    }
    return result;
  };

  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    mod.clearStreamCaptures();
    mod.clearCacheMemo();
    mod.default(pi);

    const orCtx = { mode: "tui", cwd: dir, ui: {}, sessionManager: {}, model: { provider: "openrouter", id: MODEL_A, wireId: MODEL_A } };
    const initial = emit("before_provider_request", { type: "before_provider_request", payload: { model: MODEL_A } }, orCtx);
    assert.equal(initial, undefined);

    emit("message_end", {
      message: {
        role: "assistant",
        provider: "openrouter",
        model: MODEL_A,
        timestamp: Date.now(),
        stopReason: "error",
        errorMessage: OVERLOAD_429_CODE,
      },
    }, orCtx);

    const retried = emit(
      "before_provider_request",
      { type: "before_provider_request", payload: { model: MODEL_A, provider: { ignore: ["Together"] } } },
      orCtx,
    );
    assert.deepEqual(retried, {
      model: MODEL_A,
      provider: { ignore: ["Together", "Morph"] },
    });

    const otherModel = emit(
      "before_provider_request",
      { type: "before_provider_request", payload: { model: MODEL_B } },
      { ...orCtx, model: { provider: "openrouter", id: MODEL_B, wireId: MODEL_B } },
    );
    assert.equal(otherModel, undefined);

    const nonOpenRouter = emit(
      "before_provider_request",
      { type: "before_provider_request", payload: { model: MODEL_A } },
      { ...orCtx, model: { provider: "anthropic", id: MODEL_A } },
    );
    assert.equal(nonOpenRouter, undefined);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(dir, { recursive: true, force: true });
  }
});
