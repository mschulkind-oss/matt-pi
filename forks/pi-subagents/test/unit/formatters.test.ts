import test from "node:test";
import assert from "node:assert/strict";
import { formatContextUsage, formatModelAlias, formatTokens } from "../../src/shared/formatters.ts";

test("formats million-scale token values with an M suffix", () => {
	assert.equal(formatTokens(999_499), "999k");
	assert.equal(formatTokens(999_500), "1M");
	assert.equal(formatTokens(1_000_000), "1M");
	assert.equal(formatTokens(1_250_000), "1.3M");
});

test("formats million-scale context limits clearly", () => {
	assert.equal(formatContextUsage({ window: 93_000 }, 1_000_000), "ctx 93k/1M (9%)");
});

test("derives the owner-style model alias from the id's own spelling", () => {
	assert.equal(formatModelAlias("meta/muse-wonder-1.0-contributor"), "muse-wonder-1.0");
	assert.equal(formatModelAlias("muse-spark-1.3-contributor"), "muse-spark-1.3");
	assert.equal(formatModelAlias("muse-wonder-full-1.0-contributor"), "muse-wonder-full-1.0");
	assert.equal(formatModelAlias("muse-spark-1.3-contributor[200k]"), "muse-spark-1.3");
	assert.equal(formatModelAlias("deepseek/deepseek-v4.1-flash:floor"), "deepseek-v4.1-flash:floor");
	assert.equal(formatModelAlias("gpt-6.1-sol"), "gpt-6.1-sol");
	assert.equal(formatModelAlias("claude-haiku-5-5"), "claude-haiku-5-5");
	assert.equal(formatModelAlias("global.anthropic.claude-haiku-4-5-20251015-v1:0"), "claude-haiku-4-5-20251015-v1:0");
	assert.equal(formatModelAlias("provider/model"), "model");
});

test("strips the thinking pair from the model alias", () => {
	assert.equal(formatModelAlias("muse-wonder-1.0-contributor · thinking high"), "muse-wonder-1.0");
	assert.equal(formatModelAlias("deepseek/deepseek-v4.1-flash:floor · thinking low"), "deepseek-v4.1-flash:floor");
});

test("leaves a missing model missing so rows render the role alone", () => {
	assert.equal(formatModelAlias(undefined), undefined);
	assert.equal(formatModelAlias(""), undefined);
});
