/**
 * codex-cache-lifetime — declare a prompt cache lifetime for the openai-codex models.
 *
 * WHY. Pi warms a model's prompt cache only when the model declares `promptCache`, the cache
 * lifetime in seconds per retention tier (`core/cache-warmer.ts`); an undeclared model streams with
 * no warming. The Codex subscription's models come from yolo's auth extension
 * (`yolo-openai-auth`), whose registration carries no lifetime, and yolo's model vocabulary has no
 * cache-lifetime field, so Codex never warms. OpenAI's prompt caches are implicit and retained for
 * 30 minutes, so this declares a short and a long tier.
 *
 * The settings pack no longer turns idle warming on, so the
 * warmer is not why this stays: `/model-info` (`core/model-info.ts`) shows the declared lifetime as
 * its "Prompt cache TTL" line, and that is the other reader. The lifetime does not change what
 * retention a request asks for; `PI_CACHE_RETENTION` does that.
 *
 * TWO ROUTES, ONE REGISTRATION EACH. yolo's auth extension registers `openai-codex` one of two
 * ways, and this extension has to match whichever one is live:
 *
 * - CONFIG ROUTE (a jail, or a pi started directly). `pi.registerProvider(name, config)` REPLACES the
 *   provider's whole model list when `config.models` is set (`core/provider-composer.ts`,
 *   `applyExtension`), so a second extension cannot register `openai-codex` without erasing yolo's
 *   list. The registry keeps the effective `ProviderConfigInput` that was registered, so this
 *   extension reads it back (`ctx.modelRegistry.getRegisteredProviderConfig`), copies it with each
 *   model's `promptCache` added, and re-registers the copy. Every other field (`baseUrl`, `api`,
 *   `oauth`, `headers`, `apiKey`, `refreshModels`) rides along untouched because the copy starts from
 *   the registered config.
 *
 * - NATIVE ROUTE (`yolo host`, where yolo registers the provider object itself — pi's one-argument
 *   `registerProvider`). The provider lives in `nativeExtensionProviders`, NOT `extensionProviders`
 *   (`core/model-runtime.ts`), so `getRegisteredProviderConfig` returns undefined and the config
 *   route above no-ops. There is no config to copy: the provider's own model objects are already the
 *   objects the runtime serves and the cache warmer reads, so this extension stamps `promptCache` on
 *   them in place (`stampPromptCache`). It stamps both the native provider's own list and the
 *   effective list the runtime serves (`ctx.modelRegistry.getAll`, which is
 *   `ModelRuntime.getModels()`), because a native provider registered without yolo's model list
 *   carries no list of its own and is served by pi's built-in catalog.
 *
 * ORDERING. yolo's auth extension registers this provider, and extension load order is unspecified,
 * so a provider that is absent at `session_start` is retried once on the first `agent_start` of the
 * session. A successful application is never repeated on later turns.
 *
 * RESIDUE. A provider registered against the long-lived `ModelRuntime` outlives the session that
 * registered it, and no reload unregisters it, so a registration this extension leaves behind would
 * be its own copy rather than yolo's. `session_shutdown` therefore hands back the config it read
 * before copying it: a re-registration of the owner's own config, because `unregisterProvider`
 * would delete the owner's models instead of restoring them. The native route has no config to hand
 * back — it stamps the runtime's own model objects in place — and that residue is recorded, and
 * accepted, in docs/reference/reload-residue.md.
 */
import { appendFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ModelPromptCache } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const PROVIDER = "openai-codex";
/** OpenAI's prompt caches are implicit and retained for 30 minutes; warm a short and a long tier. */
export const CODEX_PROMPT_CACHE: ModelPromptCache = { short: 300, long: 1800 };

type PromptCached = { promptCache?: ModelPromptCache };
type ProviderModel = PromptCached & { provider?: string };

/**
 * What this extension decided, appended to the agent dir. This log is the outcome's only readable
 * surface: the extension publishes no footer status, and a silent miss is indistinguishable from a
 * success — which is exactly how the first live failure went unnoticed. One line per distinct
 * outcome per process, so a busy session cannot grow the file.
 */
const LOG_NAME = "codex-cache-lifetime.log";
let lastLogged: string | undefined;
function resolveAgentDir(): string {
  const envDir = process.env.PI_CODING_AGENT_DIR?.trim();
  return envDir || join(homedir(), ".pi", "agent");
}
function trace(line: string): void {
  if (line === lastLogged) return;
  lastLogged = line;
  // Async append (item 210): this runs on session_start/agent_start on the UI thread, where a
  // synchronous append held the loop per distinct outcome. Fire-and-forget with the same
  // never-throw contract — a lost diagnostic line must not break a session.
  appendFile(join(resolveAgentDir(), LOG_NAME), `${new Date().toISOString()} ${line}\n`)
    .catch(() => {
      // Diagnostics must never break a session.
    });
}

/** The session's own current model object, which is the object a request runs on. */
function stampSessionModel(ctx: ExtensionContext | undefined): number {
  const model = (ctx as { model?: ProviderModel } | undefined)?.model;
  return stampPromptCache(model ? [model] : undefined, CODEX_PROMPT_CACHE);
}

/**
 * The config to register, with this lifetime on every model, or the same config when it already
 * carries the lifetime or has no models to augment. The original config is never mutated, and every
 * field other than `promptCache` is preserved.
 */
export function withPromptCache<T extends { models?: PromptCached[] }>(config: T, lifetime: ModelPromptCache): T {
  const models = config?.models;
  if (!Array.isArray(models) || models.length === 0) return config;
  if (models.every(model => model.promptCache?.short === lifetime.short && model.promptCache?.long === lifetime.long)) {
    return config;
  }
  return { ...config, models: models.map(model => ({ ...model, promptCache: { ...lifetime } })) } as T;
}

/**
 * The native route's half: stamp the lifetime on the runtime's own model objects for PROVIDER, in
 * place, and return how many gained it. Mutation is the point — a request runs on the object the
 * runtime serves, so a copy would leave the warmer reading an object without a lifetime. Models of
 * other providers are left untouched, and one already carrying the lifetime is skipped, so a repeat
 * pass reports zero.
 */
export function stampPromptCache(models: readonly ProviderModel[] | undefined, lifetime: ModelPromptCache): number {
  if (!Array.isArray(models)) return 0;
  let stamped = 0;
  for (const model of models) {
    if (model?.provider !== PROVIDER) continue;
    if (model.promptCache?.short === lifetime.short && model.promptCache?.long === lifetime.long) continue;
    model.promptCache = { ...lifetime };
    stamped++;
  }
  return stamped;
}

export default function codexCacheLifetime(pi: ExtensionAPI): void {
  let applied = false;
  let retried = false;
  /**
   * The provider config this extension replaced on the config route, kept so `session_shutdown`
   * can hand it back. A provider registered against the long-lived `ModelRuntime` outlives the
   * session that registered it and no reload unregisters it, so without this the runtime would
   * keep OUR copy — the same config plus `promptCache` — after the extension is gone.
   */
  let replaced: Parameters<ExtensionAPI["registerProvider"]>[1] | undefined;

  const apply = (ctx: ExtensionContext | undefined): void => {
    if (applied) return;
    const registry = ctx?.modelRegistry;
    let config;
    try {
      config = registry?.getRegisteredProviderConfig?.(PROVIDER);
    } catch {
      // A registry that cannot answer must not throw out of a handler.
      trace("registry unavailable: getRegisteredProviderConfig threw");
      return;
    }
    if (config && Array.isArray(config.models) && config.models.length > 0) {
      const updated = withPromptCache(config, CODEX_PROMPT_CACHE);
      if (updated === config) {
        applied = true; // Already carries the lifetime, so there is nothing left to register.
        trace("config route: already carried the lifetime");
        return;
      }
      try {
        registry!.registerProvider(PROVIDER, updated);
      } catch {
        // Leave the provider as it was rather than break the session.
        trace("config route: registerProvider threw");
        return;
      }
      applied = true;
      replaced = config;
      trace(`config route: re-registered ${Array.isArray(updated.models) ? updated.models.length : 0} models`);
      return;
    }

    let native;
    try {
      native = registry?.getRegisteredNativeProvider?.(PROVIDER);
    } catch {
      trace("registry unavailable: getRegisteredNativeProvider threw");
      return;
    }
    if (!native) {
      let ids: readonly string[] = [];
      try {
        ids = registry?.getRegisteredProviderIds?.() ?? [];
      } catch {
        // Diagnostics only.
      }
      // Not registered yet, so the one agent_start retry still matters.
      trace(`no provider: registered ids are ${JSON.stringify([...ids])}`);
      return;
    }
    let stamped = 0;
    try {
      stamped += stampPromptCache(native.getAllModels?.() ?? native.getModels?.(), CODEX_PROMPT_CACHE);
    } catch {
      // A provider whose own list throws may still be reachable through the runtime's list below.
    }
    try {
      stamped += stampPromptCache(registry?.getAll?.(), CODEX_PROMPT_CACHE);
    } catch {
      // The provider's own objects above may already carry the lifetime.
    }
    applied = true;
    trace(`native route: native list + runtime list stamped ${stamped} model(s)`);
  };

  pi.on("session_start", (_event, ctx) => {
    applied = false;
    retried = false;
    const modelStamped = stampSessionModel(ctx);
    if (modelStamped > 0) trace("session_start: stamped the session model");
    apply(ctx);
  });

  // Every run re-stamps the session model: model resolution can hand back a fresh object per run,
  // and the warmer reads whichever object the request used.
  pi.on("agent_start", (_event, ctx) => {
    const modelStamped = stampSessionModel(ctx);
    if (modelStamped > 0) trace("agent_start: stamped the session model");
    if (applied || retried) return;
    retried = true;
    apply(ctx);
  });

  // Hand the provider back exactly as it was registered before this extension copied it. This is
  // the one residue of the three classes that has a real cleanup on this route: the config route
  // read the owner's own registration, so restoring it is a re-registration, not an unregister —
  // `unregisterProvider` would remove the owner's models instead of restoring them. The native
  // route has no config to restore and stamps the runtime's own model objects in place; that
  // residue is recorded, and accepted, in docs/reference/reload-residue.md.
  pi.on("session_shutdown", () => {
    const config = replaced;
    replaced = undefined;
    applied = false;
    retried = false;
    if (config === undefined) return;
    try {
      pi.registerProvider(PROVIDER, config);
      trace("session_shutdown: restored the registered config");
    } catch {
      // A teardown that cannot reach the runtime is not worth throwing into a shutdown.
      trace("session_shutdown: restoring the registered config threw");
    }
  });
}
