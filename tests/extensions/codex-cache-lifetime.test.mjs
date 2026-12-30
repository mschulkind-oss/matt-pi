import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const source = join(root, "extensions/codex-cache-lifetime.ts");
const js = stripTypeScriptTypes(readFileSync(source, "utf8"), { mode: "strip" });
const mod = await import(`data:text/javascript;base64,${Buffer.from(js).toString("base64")}`);
const LIFETIME = mod.CODEX_PROMPT_CACHE;

const codexModel = (id, extra = {}) => ({ id, name: id, api: "openai-codex-responses", input: ["text"],
  cost: { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 1 }, contextWindow: 400000, maxTokens: 128000,
  reasoning: true, ...extra });

function configFixture() {
  return {
    name: "OpenAI Codex",
    baseUrl: "https://chatgpt.com/backend-api/codex",
    api: "openai-codex-responses",
    apiKey: "$CODEX_TOKEN",
    headers: { "x-client": "pi" },
    oauth: { name: "Sign in with ChatGPT", isSubscription: true, login: () => ({}), refreshToken: () => ({}), getApiKey: () => "k" },
    refreshModels: () => [],
    streamSimple: () => {},
    models: [codexModel("gpt-5.6-codex"), codexModel("gpt-5.6-codex-mini", { reasoning: false })],
  };
}

function snapshot(config) {
  return { ...config, models: config.models.map(model => ({ ...model })) };
}

function makePi({ throwsOnRegister = false, restoreTo } = {}) {
  const handlers = new Map();
  // `pi.registerProvider` is what session_shutdown calls to hand the provider back; a test that
  // never restores never reaches it. `restoreTo` is how a test makes that call land in the same
  // registry `ctx.modelRegistry` answers from, as the real runtime's one ModelRuntime does.
  const restored = [];
  const pi = {
    on: (name, fn) => handlers.set(name, fn),
    registerProvider: (name, next) => {
      if (throwsOnRegister) throw new Error("runtime unavailable");
      restored.push([name, next]);
      restoreTo?.(name, next);
    },
  };
  return { handlers, pi, restored };
}

function makeRegistry(initial, { throwsOnGet = false, throwsOnRegister = false } = {}) {
  let config = initial;
  const registrations = [];
  const registry = {
    getRegisteredProviderConfig(name) {
      if (throwsOnGet) throw new Error("registry unavailable");
      return name === mod.PROVIDER ? config : undefined;
    },
    registerProvider(name, next) {
      if (throwsOnRegister) throw new Error("registration refused");
      registrations.push([name, next]);
      config = next;
    },
  };
  return { registrations, registry };
}

test("the lifetime is the declared short/long pair, pinned as a literal", () => {
  // Every other case stamps with LIFETIME and then asserts the stamped value equals LIFETIME, so
  // they compare the declaration to the constant that emitted it and pass whatever the pair is.
  // The lifetime IS this extension: pin the wire values here, where a change fails.
  assert.deepEqual(mod.CODEX_PROMPT_CACHE, { short: 300, long: 1800 });
});

test("the registered Codex models each gain the cache lifetime and keep every other field", () => {
  const config = configFixture();
  const before = snapshot(config);
  const out = mod.withPromptCache(config, LIFETIME);
  assert.deepEqual(out.models.map(model => model.promptCache), [LIFETIME, LIFETIME]);
  for (const key of Object.keys(config)) {
    if (key === "models") continue;
    assert.deepEqual(out[key], config[key], key);
  }
  for (let i = 0; i < config.models.length; i++) {
    const { promptCache, ...rest } = out.models[i];
    assert.deepEqual(rest, config.models[i], "model " + i + " keeps every field but promptCache");
  }
  assert.notEqual(out.models[0], config.models[0], "models are copied, not mutated");
  assert.deepEqual(config, before, "the registered config is never mutated");
});

test("applying the lifetime a second time is a no-op", () => {
  const once = mod.withPromptCache(configFixture(), LIFETIME);
  assert.strictEqual(mod.withPromptCache(once, LIFETIME), once);
});

test("a config with no models, an empty model list, or no config at all is returned unchanged", () => {
  const { models, ...headless } = configFixture();
  assert.strictEqual(mod.withPromptCache(headless, LIFETIME), headless);
  const empty = { ...configFixture(), models: [] };
  assert.strictEqual(mod.withPromptCache(empty, LIFETIME), empty);
  assert.equal(mod.withPromptCache(undefined, LIFETIME), undefined);
});

test("a model that already carries the lifetime keeps the whole config unchanged", () => {
  const config = { ...configFixture(), models: [{ ...codexModel("gpt-5.6-codex"), promptCache: { ...LIFETIME } }] };
  assert.strictEqual(mod.withPromptCache(config, LIFETIME), config);
});

test("session_start registers the same provider name with the augmented models", () => {
  const { handlers, pi } = makePi();
  const config = configFixture();
  const { registrations, registry } = makeRegistry(config);
  mod.default(pi);
  handlers.get("session_start")({}, { modelRegistry: registry });
  assert.equal(registrations.length, 1);
  const [name, registered] = registrations[0];
  assert.equal(name, "openai-codex");
  assert.equal(registered.baseUrl, config.baseUrl);
  assert.equal(registered.api, config.api);
  assert.equal(registered.apiKey, config.apiKey);
  assert.deepEqual(registered.headers, config.headers);
  assert.strictEqual(registered.oauth, config.oauth);
  assert.strictEqual(registered.refreshModels, config.refreshModels);
  assert.strictEqual(registered.streamSimple, config.streamSimple);
  assert.deepEqual(registered.models.map(model => model.promptCache), [LIFETIME, LIFETIME]);
});

test("no later turn re-registers once the lifetime is applied", () => {
  const { handlers, pi } = makePi();
  const { registrations, registry } = makeRegistry(configFixture());
  mod.default(pi);
  handlers.get("session_start")({}, { modelRegistry: registry });
  handlers.get("agent_start")({}, { modelRegistry: registry });
  handlers.get("agent_start")({}, { modelRegistry: registry });
  assert.equal(registrations.length, 1);
});

test("the provider registration present at session_start is not re-registered", () => {
  const { handlers, pi } = makePi();
  const config = { ...configFixture(), models: [codexModel("gpt-5.6-codex", { promptCache: { ...LIFETIME } })] };
  const { registrations, registry } = makeRegistry(config);
  mod.default(pi);
  handlers.get("session_start")({}, { modelRegistry: registry });
  handlers.get("agent_start")({}, { modelRegistry: registry });
  assert.equal(registrations.length, 0);
});

test("session_shutdown hands the provider back exactly as it was registered", () => {
  const { handlers, pi, restored } = makePi();
  const config = configFixture();
  const before = snapshot(config);
  const { registrations, registry } = makeRegistry(config);
  mod.default(pi);
  handlers.get("session_start")({}, { modelRegistry: registry });
  assert.equal(registrations.length, 1, "the session ran against the augmented copy");
  handlers.get("session_shutdown")({});
  assert.equal(restored.length, 1, "the provider is handed back once");
  assert.equal(restored[0][0], "openai-codex");
  assert.deepEqual(restored[0][1], before, "the restored config is the one this extension replaced");
  assert.deepEqual(restored[0][1].models.map(model => model.promptCache), [undefined, undefined]);
  assert.deepEqual(config, before, "restoring does not mutate the config it restored");
});

test("session_shutdown restores nothing when this session registered nothing", () => {
  // The already-carries-the-lifetime case: the provider was never replaced, so there is nothing to
  // hand back and a restore would only re-register the owner's config over itself.
  const { handlers, pi, restored } = makePi();
  const config = { ...configFixture(), models: [codexModel("gpt-5.6-codex", { promptCache: { ...LIFETIME } })] };
  const { registrations, registry } = makeRegistry(config);
  mod.default(pi);
  handlers.get("session_start")({}, { modelRegistry: registry });
  handlers.get("session_shutdown")({});
  assert.equal(registrations.length, 0);
  assert.deepEqual(restored, [], "nothing was replaced, so nothing is restored");
});

test("the native route stamps in place and restores nothing on shutdown", () => {
  // The native route has no config to hand back. Its residue is the in-place `promptCache` on the
  // runtime's own model objects, recorded as an accepted exception in docs/reference/reload-residue.md.
  const codex = codexNativeModel("gpt-6-astra");
  const { registry } = makeNativeRegistry([codex]);
  const { handlers, pi, restored } = makePi();
  mod.default(pi);
  handlers.get("session_start")({}, { modelRegistry: registry });
  handlers.get("session_shutdown")({});
  assert.deepEqual(restored, []);
  assert.deepEqual(codex.promptCache, LIFETIME, "the in-place stamp is the recorded exception");
});

test("a session that starts again after a restore re-applies the lifetime", () => {
  const { registrations, registry } = makeRegistry(configFixture());
  const { handlers, pi, restored } = makePi({ restoreTo: (name, next) => registry.registerProvider(name, next) });
  mod.default(pi);
  handlers.get("session_start")({}, { modelRegistry: registry });
  handlers.get("session_shutdown")({});
  handlers.get("session_start")({}, { modelRegistry: registry });
  assert.equal(restored.length, 1);
  // One registry behind both entry points: the augmented copy, then the restore, then the copy again.
  assert.equal(registrations.length, 3);
  assert.deepEqual(registrations[1][1].models.map(model => model.promptCache), [undefined, undefined]);
  assert.deepEqual(registrations[2][1].models.map(model => model.promptCache), [LIFETIME, LIFETIME]);
});

test("a shutdown whose restore cannot reach the runtime does not throw", () => {
  const { handlers, pi } = makePi({ throwsOnRegister: true });
  const { registry } = makeRegistry(configFixture());
  mod.default(pi);
  handlers.get("session_start")({}, { modelRegistry: registry });
  assert.doesNotThrow(() => handlers.get("session_shutdown")({}));
});

test("a provider absent at session_start is retried once on the first agent_start", () => {
  const { handlers, pi } = makePi();
  let present = false;
  const registrations = [];
  const registry = {
    getRegisteredProviderConfig(name) {
      return present && name === mod.PROVIDER ? configFixture() : undefined;
    },
    registerProvider(name, next) { registrations.push([name, next]); },
  };
  mod.default(pi);
  handlers.get("session_start")({}, { modelRegistry: registry });
  assert.equal(registrations.length, 0, "nothing to augment yet");
  handlers.get("agent_start")({}, { modelRegistry: registry });
  assert.equal(registrations.length, 0, "still absent, so still nothing");
  present = true;
  handlers.get("agent_start")({}, { modelRegistry: registry });
  assert.equal(registrations.length, 0, "the one retry was already spent");
});

test("a provider registered after session_start is augmented on the first agent_start", () => {
  const { handlers, pi } = makePi();
  const { registrations, registry } = makeRegistry(undefined);
  const config = configFixture();
  mod.default(pi);
  handlers.get("session_start")({}, { modelRegistry: registry });
  assert.equal(registrations.length, 0);
  registry.getRegisteredProviderConfig = name => (name === mod.PROVIDER ? config : undefined);
  handlers.get("agent_start")({}, { modelRegistry: registry });
  assert.equal(registrations.length, 1);
  assert.deepEqual(registrations[0][1].models.map(model => model.promptCache), [LIFETIME, LIFETIME]);
});

test("a throwing registry or registration no-ops without throwing out of a handler", () => {
  const { handlers, pi } = makePi();
  mod.default(pi);
  const throwingGet = makeRegistry(configFixture(), { throwsOnGet: true });
  assert.doesNotThrow(() => handlers.get("session_start")({}, { modelRegistry: throwingGet.registry }));
  assert.equal(throwingGet.registrations.length, 0);
  const throwingRegister = makeRegistry(configFixture(), { throwsOnRegister: true });
  assert.doesNotThrow(() => handlers.get("session_start")({}, { modelRegistry: throwingRegister.registry }));
  assert.equal(throwingRegister.registrations.length, 0);
  assert.doesNotThrow(() => handlers.get("agent_start")({}, { modelRegistry: undefined }));
});

// --- The native route: yolo's one-argument registration, which lands in nativeExtensionProviders. ---

function codexNativeModel(id, extra = {}) {
  return codexModel(id, { provider: mod.PROVIDER, ...extra });
}

function makeUi() {
  const statuses = [];
  return { statuses, ui: { setStatus: (key, text) => statuses.push([key, text]) } };
}

/** A runtime where yolo registered a native openai-codex provider, as `yolo host` does. */
function makeNativeRegistry(models, { listless = false, throwsOnGetAll = false } = {}) {
  const native = { id: mod.PROVIDER, ...(listless ? {} : { getModels: () => models, getAllModels: () => models }) };
  const registrations = [];
  const registry = {
    getRegisteredProviderConfig: () => undefined,
    getRegisteredNativeProvider: name => (name === mod.PROVIDER ? native : undefined),
    getAll: () => {
      if (throwsOnGetAll) throw new Error("runtime unavailable");
      return models;
    },
    registerProvider: (name, next) => registrations.push([name, next]),
  };
  return { native, registrations, registry };
}

test("the native route stamps the effective openai-codex models and leaves other providers alone", () => {
  const codex = codexNativeModel("gpt-6-astra");
  const other = codexModel("claude-x", { provider: "anthropic" });
  const { registrations, registry } = makeNativeRegistry([codex, other]);
  const { handlers, pi } = makePi();
  const { statuses, ui } = makeUi();
  mod.default(pi);
  handlers.get("session_start")({}, { modelRegistry: registry, ui });
  assert.deepEqual(codex.promptCache, LIFETIME, "the served Codex object carries the lifetime");
  assert.equal(other.promptCache, undefined, "another provider's model is untouched");
  assert.equal(registrations.length, 0, "the native route never re-registers");
  assert.deepEqual(statuses, [], "the extension publishes no footer status");
});

test("a native provider with no model list is stamped through the runtime's effective list", () => {
  const codex = codexNativeModel("gpt-6-astra");
  const other = codexModel("claude-x", { provider: "anthropic" });
  const { native, registry } = makeNativeRegistry([codex, other], { listless: true });
  assert.equal(native.getModels, undefined, "the no-list registration exposes no getModels");
  const { handlers, pi } = makePi();
  mod.default(pi);
  handlers.get("session_start")({}, { modelRegistry: registry });
  assert.deepEqual(codex.promptCache, LIFETIME);
  assert.equal(other.promptCache, undefined);
});

test("a second pass over the native route adds nothing", () => {
  const codex = codexNativeModel("gpt-6-astra");
  const { registry } = makeNativeRegistry([codex]);
  const { handlers, pi } = makePi();
  const { statuses, ui } = makeUi();
  mod.default(pi);
  handlers.get("session_start")({}, { modelRegistry: registry, ui });
  const stamped = { ...codex.promptCache };
  handlers.get("agent_start")({}, { modelRegistry: registry, ui });
  assert.deepEqual(codex.promptCache, stamped);
  assert.equal(statuses.length, 0, "nothing is published to the footer, not even once");
});

test("the native route still stamps when the runtime's list throws", () => {
  const codex = codexNativeModel("gpt-6-astra");
  const { registry } = makeNativeRegistry([codex], { throwsOnGetAll: true });
  const { handlers, pi } = makePi();
  const { statuses, ui } = makeUi();
  mod.default(pi);
  assert.doesNotThrow(() => handlers.get("session_start")({}, { modelRegistry: registry, ui }));
  assert.deepEqual(codex.promptCache, LIFETIME, "the provider's own list is still stamped");
  assert.deepEqual(statuses, [], "no footer status is published");
});

test("a registry whose native lookup throws no-ops without a status", () => {
  const { handlers, pi } = makePi();
  const { statuses, ui } = makeUi();
  const registry = {
    getRegisteredProviderConfig: () => undefined,
    getRegisteredNativeProvider: () => {
      throw new Error("registry unavailable");
    },
  };
  mod.default(pi);
  assert.doesNotThrow(() => handlers.get("session_start")({}, { modelRegistry: registry, ui }));
  assert.deepEqual(statuses, [], "the outcome goes to the log, not the footer");
});

test("a provider yolo has not registered yet is a no-op that still retries once", () => {
  const { handlers, pi } = makePi();
  const { statuses, ui } = makeUi();
  const registrations = [];
  const registry = {
    getRegisteredProviderConfig: () => undefined,
    getRegisteredNativeProvider: () => undefined,
    registerProvider: (name, next) => registrations.push([name, next]),
  };
  mod.default(pi);
  handlers.get("session_start")({}, { modelRegistry: registry, ui });
  handlers.get("agent_start")({}, { modelRegistry: registry, ui });
  assert.equal(registrations.length, 0);
  assert.deepEqual(statuses, [], "the one retry logs the same reason and publishes nothing");
});

test("trace() writes codex-cache-lifetime.log under PI_CODING_AGENT_DIR when set", async () => {
  const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "codex-trace-"));
  const prev = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const codex1 = codexNativeModel("gpt-6-astra");
    const codex2 = codexNativeModel("gpt-6-nova");
    const { registry } = makeNativeRegistry([codex1, codex2]);
    const { handlers, pi } = makePi();
    mod.default(pi);
    handlers.get("session_start")({}, { modelRegistry: registry });
    let log = "";
    for (let i = 0; i < 50; i++) {
      try {
        log = readFileSync(join(dir, "codex-cache-lifetime.log"), "utf8");
        if (log) break;
      } catch {
        // Wait for async appendFile.
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.match(log, /native/);
  } finally {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});
