import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const fixture = fileURLToPath(new URL("./fixtures/activity-facts-bedrock-body-rejection.mjs", import.meta.url));
const env = {
	PATH: process.env.PATH,
	PI_OFFLINE: "1",
	AWS_EC2_METADATA_DISABLED: "true",
	AWS_ACCESS_KEY_ID: "offline-test-key",
	AWS_SECRET_ACCESS_KEY: "offline-test-secret",
	AWS_REGION: "us-east-1",
	HTTPS_PROXY: "socks5://127.0.0.1:1080",
	NO_PROXY: "",
};

function run(mode) {
	return spawnSync(process.execPath, [fixture, mode], {
		cwd: process.cwd(),
		timeout: 10000,
		encoding: "utf8",
		env,
	});
}

it("preserves the original Bedrock body rejection in SDK invocation observation", () => {
	const withoutAgentObserver = run("runtime");
	expect(withoutAgentObserver.error).toBeUndefined();
	expect(withoutAgentObserver.stdout).toContain("MODEL_RUNTIME_STREAM_STARTED");
	expect(withoutAgentObserver.status).toBe(1);
	expect(withoutAgentObserver.stderr).toContain("Unsupported proxy protocol");
	expect(withoutAgentObserver.stderr).toContain("SOCKS and PAC proxy URLs are not supported");

	const withAgentObserver = run("sdk");
	expect(withAgentObserver.error).toBeUndefined();
	expect(withAgentObserver.stdout).toContain("SDK_PROMPT_STARTED");
	expect(withAgentObserver.stdout).toContain("CORE_INVOCATION_ACCEPTED=true");
	expect(withAgentObserver.status).toBe(1);
	expect(withAgentObserver.stderr).toContain("Unsupported proxy protocol");
});
