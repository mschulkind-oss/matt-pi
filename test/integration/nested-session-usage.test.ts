import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { it } from "node:test";
import { runSync } from "../../src/runs/foreground/execution.ts";
import { createDefaultChildSessionFactory, setChildSessionFactory } from "../../src/runs/shared/child-session.ts";
import { DIRS } from "../../src/shared/types.ts";
import { makeAgent } from "../support/helpers.ts";

it("native nested and async responses are persisted in their own sessions", {
	skip: !process.env.PI_SUBAGENTS_NATIVE_PI_ROOT && "Requires PI_SUBAGENTS_NATIVE_PI_ROOT and native-peer-loader.mjs",
	timeout: 60000,
}, async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-native-nested-wait-"));
	const agentDir = path.join(root, "agent");
	const auditPath = path.join(root, "audit.jsonl");
	const savedEnv = { ...process.env };
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_OFFLINE = "1";
	process.env.PI_SUBAGENTS_NATIVE_WAIT_AUDIT = auditPath;
	const extension = fileURLToPath(new URL("../fixtures/native-nested-usage-provider.ts", import.meta.url));
	fs.mkdirSync(path.join(agentDir, "agents"), { recursive: true });
	fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ compaction: { enabled: false }, retry: { enabled: false } }));
	for (const name of ["arm-a", "arm-b", "persona"]) {
		fs.writeFileSync(path.join(agentDir, "agents", `${name}.md`), [
			"---", `name: ${name}`, "description: Native nested wait test", `model: nested-wait-fixture/${name}`,
			`tools: ${name === "persona" ? "read" : "read, subagent, bg_wait"}`, `extensions: ${extension}`,
			"inheritGlobalContext: false", "inheritProjectContext: false", "inheritSkills: false", "acceptanceRole: read-only", "---", "Complete only the fixture task.",
		].join("\n"));
	}
	const factory = createDefaultChildSessionFactory();
	setChildSessionFactory(factory);
	try {
		const reviewer = makeAgent("reviewer", { model: "nested-wait-fixture/reviewer", tools: ["read", "subagent", "bg_wait"], extensions: [extension], inheritGlobalContext: false, inheritProjectContext: false, inheritSkills: false });
		const result = await runSync(root, [reviewer], "reviewer", "Review using the two assigned arms", {
			runId: "native-nested-wait", sessionDir: path.join(root, "sessions"), share: true, maxSubagentDepth: 4,
			timeoutMs: 45000, waitToolDefaultTimeoutMs: 25000, childSessionFactory: factory,
		});
		assert.equal(result.exitCode, 0, `${result.error}\nAudit: ${fs.readFileSync(auditPath, "utf8")}`);
		assert.equal(result.finalOutput, "CONSUMED_reviewer: PERSONA_EVIDENCE");
		const readLines = (file: string) => fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
		const filesNamed = (dir: string, name: string) => fs.readdirSync(dir, { recursive: true, encoding: "utf8" })
			.filter((file) => file.endsWith(name)).map((file) => path.join(dir, file));
		const assistants = (file: string, type: string) => readLines(file)
			.filter((entry) => entry.type === type && entry.message?.role === "assistant").map((entry) => entry.message);
		const expected = readLines(auditPath).map((entry) => entry.responseId);
		assert.ok(expected.length > 0);
		assert.equal(new Set(expected).size, expected.length);
		assert.deepEqual(filesNamed(path.join(root, "sessions"), ".jsonl")
			.flatMap((file) => assistants(file, "message").map((message) => message.responseId)).sort(), expected.sort());
		for (const namespace of ["async-subagent-runs", "nested-subagent-runs"]) {
			let checked = 0;
			for (const file of filesNamed(path.join(path.dirname(DIRS.async), namespace), "events.jsonl")) {
				const events = readLines(file).filter((entry) => entry.type === "message_end" && entry.message?.role === "assistant");
				const status = JSON.parse(fs.readFileSync(path.join(path.dirname(file), "status.json"), "utf8"));
				if (namespace === "nested-subagent-runs") assert.ok(fs.existsSync(status.steps[0].sessionFile));
				for (const { message, subagentStepIndex } of events) {
					const sessionFile = status.steps[subagentStepIndex].sessionFile;
					assert.ok(typeof message.responseId === "string");
					assert.deepEqual(assistants(sessionFile, "message").find((line) => line.responseId === message.responseId), message);
					checked++;
				}
			}
			assert.ok(checked > 0, `No assistant events checked in ${namespace}`);
		}
	} finally {
		await factory.dispose();
		setChildSessionFactory(undefined);
		for (const key of ["PI_CODING_AGENT_DIR", "PI_OFFLINE", "PI_SUBAGENTS_NATIVE_WAIT_AUDIT"]) {
			if (savedEnv[key] === undefined) delete process.env[key]; else process.env[key] = savedEnv[key];
		}
		fs.rmSync(root, { recursive: true, force: true });
	}
});
