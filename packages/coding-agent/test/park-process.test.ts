import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const cli = resolve(__dirname, "../src/cli.ts");
const resolver = pathToFileURL(resolve(__dirname, "../src/experimental/source-resolver.ts")).href;
const extension = resolve(__dirname, "fixtures/park-extension.ts");
const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
	const dir = mkdtempSync(join(tmpdir(), "pi-park-"));
	dirs.push(dir);
	mkdirSync(join(dir, "agent"));
	return { dir, session: join(dir, "session.jsonl") };
}

async function run(dir: string, args: string[], extra: Record<string, string> = {}) {
	const child = spawn(process.execPath, ["--import", resolver, cli, "--no-context-files", ...args], {
		cwd: dir,
		env: { ...process.env, PI_CODING_AGENT_DIR: join(dir, "agent"), PI_OFFLINE: "1", PARK_TEST_DIR: dir, ...extra },
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk) => {
		stdout += chunk.toString();
	});
	child.stderr.on("data", (chunk) => {
		stderr += chunk.toString();
	});
	const code = await new Promise<number | null>((done, reject) => {
		child.on("error", reject);
		child.on("close", done);
	});
	return { code, stdout, stderr };
}

function lines(path: string): unknown[] {
	return existsSync(path)
		? readFileSync(path, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line))
		: [];
}

describe("parked calls in print processes", () => {
	it.each(["append", "wake", "held-append", "held-settle"])(
		"replays once before a promptless request with a startup %s, then refuses another opening",
		async (startup) => {
			const { dir, session } = setup();
			const args = [
				"--mode",
				"json",
				"--session",
				session,
				"-e",
				extension,
				"--provider",
				"park-test",
				"--model",
				"park-model",
			];
			const first = await run(dir, [...args, "start"]);
			expect(first.code, first.stderr).toBe(0);
			const events = first.stdout
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			expect(events).toContainEqual({ type: "parked", toolCallId: "park-call", toolName: "park_test" });
			const entries = lines(session) as Array<{ type: string; message?: { role: string } }>;
			expect(entries.filter((entry) => entry.message?.role === "toolResult")).toHaveLength(0);
			expect(lines(join(dir, "requests"))).toHaveLength(1);
			expect(existsSync(join(dir, "settles"))).toBe(false);
			writeFileSync(join(dir, "answer"), "answer");
			const second = await run(dir, args, { PARK_STARTUP: startup });
			expect(second.code, second.stderr || second.stdout).toBe(0);
			expect(existsSync(join(dir, "replay-watchdog"))).toBe(false);
			expect(lines(join(dir, "calls"))).toEqual([
				{ id: "park-call", args: { value: "one" } },
				{ id: "park-call", args: { value: "one" } },
			]);
			const requests = lines(join(dir, "requests")) as Array<Array<{ role: string; toolCallId?: string }>>;
			expect(requests).toHaveLength(2);
			expect(JSON.stringify(requests[1])).toContain(startup === "held-settle" ? "startup child report" : "startup");
			const assistant = requests[1].findIndex((message) => message.role === "assistant");
			expect(requests[1][assistant + 1]).toMatchObject({ role: "toolResult", toolCallId: "park-call" });
			expect(
				(lines(session) as Array<{ message?: { role: string } }>).filter(
					(entry) => entry.message?.role === "toolResult",
				),
			).toHaveLength(1);
			const third = await run(dir, args);
			expect(third.code).not.toBe(0);
			expect(third.stdout).toContain("No unanswered tool call or trailing tool result");
			expect(lines(join(dir, "requests"))).toHaveLength(2);
			expect(lines(join(dir, "calls"))).toHaveLength(2);
		},
		60_000,
	);

	it.each(["append", "wake"])(
		"parks again, then continues from a saved result with a startup %s without rerunning the tool",
		async (startup) => {
			const { dir, session } = setup();
			const args = [
				"--mode",
				"json",
				"--session",
				session,
				"-e",
				extension,
				"--provider",
				"park-test",
				"--model",
				"park-model",
			];
			expect((await run(dir, [...args, "start"])).code).toBe(0);
			const again = await run(dir, args, startup === "wake" ? { PARK_STARTUP: startup } : {});
			expect(again.code, again.stderr).toBe(0);
			expect(again.stdout).toContain('"type":"parked"');
			expect(lines(join(dir, "requests"))).toHaveLength(1);
			expect(existsSync(join(dir, "settles"))).toBe(false);
			writeFileSync(join(dir, "answer"), "answer");
			expect((await run(dir, args)).code).toBe(0);
			const sessionLines = readFileSync(session, "utf8").trim().split("\n");
			const resultIndex = sessionLines.findLastIndex((line) => JSON.parse(line).message?.role === "toolResult");
			expect(resultIndex).toBeGreaterThanOrEqual(0);
			writeFileSync(session, `${sessionLines.slice(0, resultIndex + 1).join("\n")}\n`);
			const calls = lines(join(dir, "calls"));
			const resumed = await run(dir, args, { PARK_STARTUP: startup });
			expect(resumed.code, resumed.stderr || resumed.stdout).toBe(0);
			expect(lines(join(dir, "calls"))).toEqual(calls);
			expect(lines(join(dir, "requests"))).toHaveLength(3);
		},
		60_000,
	);

	it("prints feature names without starting a session", async () => {
		const { dir } = setup();
		const result = await run(dir, ["--features"]);
		expect(result.code, result.stderr).toBe(0);
		expect(JSON.parse(result.stdout)).toContain("parked-tool-calls");
	}, 30_000);
});
