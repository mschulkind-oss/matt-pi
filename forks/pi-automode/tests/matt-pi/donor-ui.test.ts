import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

test("published donor UI through native Pi 0.99.1 loader (no tsx donor imports)", () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ["--test", "tests/fixtures/donor-ui.mjs"], { encoding: "utf8", env, timeout: 60_000 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
