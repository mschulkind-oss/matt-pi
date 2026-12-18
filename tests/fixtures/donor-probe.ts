import * as adapter from "../../extensions/auto-mode/donor-ui.ts";
export default function () {
  (globalThis as any).__approvalAdapter = adapter;
}
import { setupHookTest, baseConfig, createFakeCtx } from "../test-helpers.ts";
(globalThis as any).__approvalHarness = { setupHookTest, baseConfig, createFakeCtx };
import { getChildApprovalBridge } from "../../extensions/auto-mode/child-approval.ts";
(globalThis as any).__childApprovalBridge = getChildApprovalBridge();
