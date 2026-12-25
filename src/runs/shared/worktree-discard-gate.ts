import { resolveAuthorityDecision, type AuthorityDecision, type AuthorityPolicyConfig } from "../../policy/authority.ts";

/** Environment variables a YOLO jail sets for the sessions it runs. Any non-blank value marks the session as YOLO. */
const YOLO_ENV_VARS = ["YOLO_JAIL", "YOLO_SESSION", "YOLO_DURABLE_DIR"] as const;

export function isYoloSession(env: NodeJS.ProcessEnv = process.env): boolean {
	return YOLO_ENV_VARS.some((name) => (env[name] ?? "").trim() !== "");
}

/**
 * The effective `discardWorktree` decision. In a YOLO session the default `"confirm"` becomes `"auto"`
 * so the discard does not stop for a dialog. An operator who set `discardWorktree` explicitly keeps
 * that value, and `"forbid"` always stays forbidden.
 */
export function resolveDiscardDecision(input: {
	policy?: AuthorityPolicyConfig;
	env?: NodeJS.ProcessEnv;
}): { decision: AuthorityDecision; policy: AuthorityPolicyConfig | undefined } {
	const decision = resolveAuthorityDecision({ action: "discardWorktree", policy: input.policy });
	const explicitlyConfirmed = input.policy?.discardWorktree === "confirm";
	if (decision !== "confirm" || explicitlyConfirmed || !isYoloSession(input.env ?? process.env)) {
		return { decision, policy: input.policy };
	}
	return { decision: "auto", policy: { ...input.policy, discardWorktree: "auto" } };
}
