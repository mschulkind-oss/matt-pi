import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { CORE_TELEMETRY_LIMITS, createCoreTelemetry } from "../src/core/core-telemetry.ts";
import {
	type CoreActivityAppendDraft,
	registerCoreActivityAppendSource,
	SessionManager,
} from "../src/core/session-manager.ts";

const temporary: string[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const path of temporary.splice(0)) await rm(path, { recursive: true, force: true });
});

async function manager() {
	const directory = await mkdtemp(join(tmpdir(), "pi-telemetry-budget-"));
	temporary.push(directory);
	return SessionManager.create(directory, directory);
}

function fixture(session: SessionManager) {
	let now = 0;
	const histogram = {
		count: 1,
		min: 20e6,
		max: 20e6,
		mean: 20e6,
		percentile: () => 20e6,
		enable: vi.fn(),
		disable: vi.fn(),
		reset: vi.fn(() => {
			histogram.count = 0;
		}),
	};
	const owner = createCoreTelemetry(session, {}, { now: () => now, monitor: () => histogram });
	return {
		owner,
		advance: (ms = 60000) => {
			now += ms;
		},
	};
}

function telemetryRows(session: SessionManager) {
	return session
		.getEntries()
		.filter(
			(entry) =>
				entry.type === "custom" &&
				(entry.customType === "pi.core-responsiveness" || entry.customType === "pi.activity-facts.v1"),
		);
}

test("a session writes at most the declared number of telemetry rows and counts the rest as dropped", async () => {
	const session = await manager();
	session.appendMessage({ role: "user", content: "ordinary content", timestamp: 1 });
	const f = fixture(session);
	try {
		const cap = CORE_TELEMETRY_LIMITS.maxHistoryRecords;
		const attempts = cap + 10;
		for (let index = 0; index < attempts; index++) {
			f.advance();
			f.owner!.sample();
			session.appendMessage({ role: "user", content: `turn ${index}`, timestamp: index + 2 });
		}
		expect(telemetryRows(session)).toHaveLength(cap);
		expect(f.owner!.status().health!.droppedRecords).toBeGreaterThanOrEqual(10);
	} finally {
		f.owner?.close();
	}
});

test("the telemetry budget is shared with activity facts, so both writers stop at the same bound", async () => {
	const session = await manager();
	session.appendMessage({ role: "user", content: "ordinary content", timestamp: 1 });
	const cap = CORE_TELEMETRY_LIMITS.maxHistoryRecords;
	const drafts: CoreActivityAppendDraft[] = [];
	const unregister = registerCoreActivityAppendSource(session, {
		stage: () => {
			const draft: CoreActivityAppendDraft = {
				customType: "pi.activity-facts.v1",
				data: { schema: "pi.activity-facts.v1", schemaVersion: 1 },
				complete: () => {},
			};
			drafts.push(draft);
			return [draft];
		},
	});
	const f = fixture(session);
	try {
		const attempts = cap + 10;
		for (let index = 0; index < attempts; index++) {
			f.advance();
			f.owner!.sample();
			session.appendMessage({ role: "user", content: `turn ${index}`, timestamp: index + 2 });
		}
		expect(telemetryRows(session)).toHaveLength(cap);
		expect(drafts.length).toBeGreaterThan(cap);
	} finally {
		f.owner?.close();
		unregister();
	}
});
