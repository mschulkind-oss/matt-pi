import * as adapter from "../../extensions/auto-mode/matt-pi/donor-ui.ts";
export default function () {
  (globalThis as any).__approvalAdapter = adapter;
}
import { setupHookTest, baseConfig, createFakeCtx } from "../test-helpers.ts";
(globalThis as any).__approvalHarness = { setupHookTest, baseConfig, createFakeCtx };
