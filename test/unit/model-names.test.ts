import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import test from "node:test";
import { resolveModelDisplayName } from "../../src/shared/model-names.ts";
import { withAgentModelFiles, withAgentModelsJson } from "../support/helpers.ts";

/**
 * The agent home of this machine, as yolo renders it (read 2026-10-16, yolo 0.14.0+230):
 *
 * - `models.json` names the providers pi does not ship — `meta` ("Wonder 1.0", "Spark 1.3") and
 *   `openrouter-200k` ("DeepSeek Floor (200k)", "DeepSeek Nitro (200k)"). It carries **no**
 *   `openrouter` provider: yolo writes a provider pi ships no catalog row.
 * - `yolo-model-lists.json` is where `openrouter`'s rows are — the surface the `yolo-model-lists`
 *   extension registers — and it names the owner's own route `DeepSeek Floor` / `DeepSeek Nitro`.
 *
 * The two files together are the whole registry, which is why both are fixtures here.
 */
const OWNER_MODELS_JSON = {
	providers: {
		meta: {
			models: [
				{ id: "muse-wonder-1.0-contributor", name: "Wonder 1.0" },
				{ id: "muse-wonder-1.0-contributor[200k]", name: "Wonder 1.0 [200k]" },
				{ id: "muse-spark-1.3-contributor", name: "Spark 1.3" },
			],
		},
		"openrouter-200k": {
			models: [
				{ id: "deepseek/deepseek-v4.1-flash:floor", name: "DeepSeek Floor (200k)" },
				{ id: "deepseek/deepseek-v4.1-flash:nitro", name: "DeepSeek Nitro (200k)" },
			],
		},
	},
};

const OWNER_MODEL_LISTS = {
	providers: {
		openrouter: {
			enforce: false,
			models: [
				{ id: "deepseek/deepseek-v4.1-flash:floor", name: "DeepSeek Floor" },
				{ id: "deepseek/deepseek-v4.1-flash:nitro", name: "DeepSeek Nitro" },
			],
		},
	},
};

/** Both rendered files, exactly as this machine holds them. */
function withOwnerAgentHome(run: () => void): void {
	withAgentModelFiles({ models: OWNER_MODELS_JSON, lists: OWNER_MODEL_LISTS }, run);
}

test("uses the registry display name for a recorded model the registry names", () => {
	withAgentModelsJson(OWNER_MODELS_JSON, () => {
		assert.equal(resolveModelDisplayName("meta/muse-wonder-1.0-contributor"), "Wonder 1.0");
		assert.equal(resolveModelDisplayName("meta/muse-spark-1.3-contributor"), "Spark 1.3");
		assert.equal(resolveModelDisplayName("openrouter-200k/deepseek/deepseek-v4.1-flash:floor"), "DeepSeek Floor (200k)");
	});
});

test("names a provider pi ships from the registered model list", () => {
	withOwnerAgentHome(() => {
		// The row the owner sees on the 1M route: `models.json` has no `openrouter` row at all, so
		// this name can only come from the registered list — and it must be the 1M twin's, never the
		// 200k row's name, which the bare-id fallback used to reach.
		assert.equal(resolveModelDisplayName("openrouter/deepseek/deepseek-v4.1-flash:floor"), "DeepSeek Floor");
		assert.equal(resolveModelDisplayName("openrouter/deepseek/deepseek-v4.1-flash:floor · thinking medium"), "DeepSeek Floor");
		assert.equal(resolveModelDisplayName("openrouter/deepseek/deepseek-v4.1-flash:nitro"), "DeepSeek Nitro");
	});
});

test("takes the launch's own registered list over the file", () => {
	withAgentModelFiles({ models: OWNER_MODELS_JSON, lists: OWNER_MODEL_LISTS }, () => {
		process.env.YOLO_PI_MODEL_LISTS = JSON.stringify({ providers: { openrouter: { models: [{ id: "deepseek/deepseek-v4.1-flash:floor", name: "Floor (this launch)" }] } } });
		assert.equal(resolveModelDisplayName("openrouter/deepseek/deepseek-v4.1-flash:floor"), "Floor (this launch)");
	});
});

test("keeps the thinking pair and window bracket out of the registry lookup", () => {
	withAgentModelsJson(OWNER_MODELS_JSON, () => {
		assert.equal(resolveModelDisplayName("meta/muse-wonder-1.0-contributor · thinking high"), "Wonder 1.0");
		assert.equal(resolveModelDisplayName("meta/muse-wonder-1.0-contributor[200k]"), "Wonder 1.0 [200k]");
	});
});

test("resolves a provider-renamed model by its bare id", () => {
	withAgentModelsJson(OWNER_MODELS_JSON, () => {
		assert.equal(resolveModelDisplayName("deepseek/deepseek-v4.1-flash:floor"), "DeepSeek Floor (200k)");
	});
});

test("derives the display name when the registry is absent", () => {
	// The unit-test loader points HOME at an empty root, so neither rendered file exists here.
	assert.equal(resolveModelDisplayName("meta/muse-wonder-1.0-contributor"), "Muse Wonder 1.0");
	assert.equal(resolveModelDisplayName("deepseek/deepseek-v4.1-flash:floor"), "Deepseek V4.1 Flash");
});

test("strips the provider and the wire suffix from a fallback name", () => {
	// The owner's row, with nothing on the machine naming it: the cell must read the model's own
	// words, and never spell `openrouter/…` or the raw id with its `:floor` route tag.
	assert.equal(resolveModelDisplayName("openrouter/deepseek/deepseek-v4.1-flash:floor"), "Deepseek V4.1 Flash");
	assert.equal(resolveModelDisplayName("openrouter/deepseek/deepseek-v4.1-flash:nitro"), "Deepseek V4.1 Flash");
	assert.equal(resolveModelDisplayName("qwen/qwen3.8-27b:free"), "Qwen3.8 27B");
	assert.equal(resolveModelDisplayName("meta/muse-spark-1.3-contributor"), "Muse Spark 1.3");
	assert.equal(resolveModelDisplayName("anthropic/fable-5"), "Fable 5");
	for (const model of ["openrouter/deepseek/deepseek-v4.1-flash:floor", "deepseek/deepseek-v4.1-flash:floor"]) {
		const name = resolveModelDisplayName(model) ?? "";
		assert.doesNotMatch(name, /\//, `${model} must not spell a provider`);
		assert.doesNotMatch(name, /:/, `${model} must not spell a route tag`);
		assert.doesNotMatch(name, /\b(openrouter|deepseek\/)/, `${model} must not spell its id`);
	}
});

test("derives the display name for a model the registry does not name", () => {
	withAgentModelsJson(OWNER_MODELS_JSON, () => {
		assert.equal(resolveModelDisplayName("anthropic/fable-5"), "Fable 5");
	});
});

test("falls back to the derived name on an unreadable registry instead of throwing", () => {
	withAgentModelsJson({ providers: { meta: { models: [{ id: "" }] } } }, () => {
		assert.equal(resolveModelDisplayName("meta/muse-wonder-1.0-contributor"), "Muse Wonder 1.0");
	});
});

test("leaves a missing model missing so rows render the role alone", () => {
	withAgentModelsJson(OWNER_MODELS_JSON, () => {
		assert.equal(resolveModelDisplayName(undefined), undefined);
		assert.equal(resolveModelDisplayName(""), undefined);
	});
});

test("re-reads a registry that changed on disk", () => {
	withAgentModelsJson(OWNER_MODELS_JSON, () => {
		assert.equal(resolveModelDisplayName("meta/muse-wonder-1.0-contributor"), "Wonder 1.0");
		const file = path.join(process.env.PI_CODING_AGENT_DIR!, "models.json");
		fs.writeFileSync(file, JSON.stringify({ providers: { meta: { models: [{ id: "muse-wonder-1.0-contributor", name: "Wonder One" }] } } }), "utf-8");
		assert.equal(resolveModelDisplayName("meta/muse-wonder-1.0-contributor"), "Wonder One");
	});
});

test("re-reads the registered list that changed on disk", () => {
	withOwnerAgentHome(() => {
		assert.equal(resolveModelDisplayName("openrouter/deepseek/deepseek-v4.1-flash:floor"), "DeepSeek Floor");
		const file = path.join(process.env.PI_CODING_AGENT_DIR!, "yolo-model-lists.json");
		fs.writeFileSync(file, JSON.stringify({ providers: { openrouter: { models: [{ id: "deepseek/deepseek-v4.1-flash:floor", name: "Floor Renamed" }] } } }), "utf-8");
		assert.equal(resolveModelDisplayName("openrouter/deepseek/deepseek-v4.1-flash:floor"), "Floor Renamed");
	});
});

test("invalidates immediately when models.json is removed or renamed", () => {
	withAgentModelsJson(OWNER_MODELS_JSON, () => {
		assert.equal(resolveModelDisplayName("meta/muse-wonder-1.0-contributor"), "Wonder 1.0");
		const file = path.join(process.env.PI_CODING_AGENT_DIR!, "models.json");
		const backup = path.join(process.env.PI_CODING_AGENT_DIR!, "models.json.bak");
		fs.renameSync(file, backup);
		assert.equal(resolveModelDisplayName("meta/muse-wonder-1.0-contributor"), "Muse Wonder 1.0");
		fs.renameSync(backup, file);
		assert.equal(resolveModelDisplayName("meta/muse-wonder-1.0-contributor"), "Wonder 1.0");
		fs.unlinkSync(file);
		assert.equal(resolveModelDisplayName("meta/muse-wonder-1.0-contributor"), "Muse Wonder 1.0");
	});
});

test("performs zero synchronous fs stat or read calls on repeated hot-path lookups", () => {
	withOwnerAgentHome(() => {
		assert.equal(resolveModelDisplayName("meta/muse-wonder-1.0-contributor"), "Wonder 1.0");
		const require = createRequire(import.meta.url);
		const cjsFs = require("node:fs") as typeof import("node:fs");
		const origStatSync = cjsFs.statSync;
		const origReadFileSync = cjsFs.readFileSync;
		let statCalls = 0;
		let readCalls = 0;
		cjsFs.statSync = ((...args: Parameters<typeof fs.statSync>) => {
			statCalls++;
			return origStatSync.apply(cjsFs, args);
		}) as typeof fs.statSync;
		cjsFs.readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
			readCalls++;
			return origReadFileSync.apply(cjsFs, args);
		}) as typeof fs.readFileSync;
		syncBuiltinESMExports();
		try {
			for (let i = 0; i < 200; i++) {
				assert.equal(resolveModelDisplayName("meta/muse-wonder-1.0-contributor"), "Wonder 1.0");
				assert.equal(resolveModelDisplayName("openrouter/deepseek/deepseek-v4.1-flash:floor"), "DeepSeek Floor");
			}
			assert.equal(statCalls, 0);
			assert.equal(readCalls, 0);
		} finally {
			cjsFs.statSync = origStatSync;
			cjsFs.readFileSync = origReadFileSync;
			syncBuiltinESMExports();
		}
	});
});
