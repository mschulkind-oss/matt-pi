import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { attachActivityFacts, getActivityFacts, prepareActivityBinding } from "../src/core/activity-facts.ts";
import type { AgentSession } from "../src/core/agent-session.ts";
import { SessionManager } from "../src/core/session-manager.ts";

/**
 * The activity service reads the whole session branch on every render (`readPage`,
 * `lookupContent`) and every appended event. `SessionManager.getBranch()` walks leaf→root and
 * allocates a fresh array each call, so on a ~6,400-entry session that walk dominated the profile.
 * These tests pin the branch index: the first read pays one O(n) walk for the current
 * (leafId, entryCount) key, and every repeat at the same key is served from the memo.
 */
const BRANCH_ENTRIES = 6_400;
const PAGED_BINDINGS = 2;

interface TrackedBranch {
	manager: SessionManager;
	session: AgentSession;
	boundEntryIds: string[];
	walkCalls: () => number;
	walkVisits: () => number;
}

/**
 * A real in-memory SessionManager carrying a synthetic branch of `BRANCH_ENTRIES` entries. The
 * first `PAGED_BINDINGS` assistant messages are published, so `readPage` has records to return.
 * `getBranch()` is wrapped afterwards to count calls and visited entries.
 */
function buildTrackedBranch(): TrackedBranch {
	const manager = SessionManager.inMemory();
	const session = { sessionManager: manager } as unknown as AgentSession;
	attachActivityFacts(session);
	const boundEntryIds: string[] = [];
	for (let index = 0; index < BRANCH_ENTRIES; index++) {
		const message = fauxAssistantMessage(`entry ${index}`);
		if (index < PAGED_BINDINGS) {
			prepareActivityBinding(session, message);
			boundEntryIds.push(manager.appendMessage(message));
		} else manager.appendMessage(message);
	}
	let walkCalls = 0;
	let walkVisits = 0;
	const realGetBranch = manager.getBranch.bind(manager);
	manager.getBranch = ((...args: Parameters<SessionManager["getBranch"]>) => {
		const branch = realGetBranch(...args);
		walkCalls++;
		walkVisits += branch.length;
		return branch;
	}) as SessionManager["getBranch"];
	return { manager, session, boundEntryIds, walkCalls: () => walkCalls, walkVisits: () => walkVisits };
}

it("serves repeated fact pages from the branch index without re-walking", () => {
	const { manager, session, walkCalls, walkVisits } = buildTrackedBranch();
	const facts = getActivityFacts(session, 1)!;

	const firstPage = JSON.stringify(facts.readPage({}));
	const records = (JSON.parse(firstPage) as { records: unknown[] }).records;
	expect(records).toHaveLength(PAGED_BINDINGS);
	// The first page pays exactly one full branch walk (O(n)).
	const walkedOnce = { calls: walkCalls(), visits: walkVisits() };
	expect(walkedOnce.calls).toBe(1);
	expect(walkedOnce.visits).toBeGreaterThanOrEqual(BRANCH_ENTRIES);

	// Before the index, every frame re-walked all ~6,400 entries (~32x that many visits here).
	for (let frame = 0; frame < 32; frame++) expect(JSON.stringify(facts.readPage({}))).toBe(firstPage);
	expect(walkCalls()).toBe(walkedOnce.calls);
	expect(walkVisits()).toBe(walkedOnce.visits);
	expect(manager.getLeafId()).toBeTruthy();
});

it("rebuilds the index on append and then serves the refreshed page without re-walking", () => {
	const { manager, session, walkCalls } = buildTrackedBranch();
	const facts = getActivityFacts(session, 1)!;
	const before = facts.readPage({});
	const warm = walkCalls();

	const message = fauxAssistantMessage("appended entry");
	prepareActivityBinding(session, message);
	manager.appendMessage(message);
	// The append grows the entry count and marks the new envelope owned, so the index rebuilds
	// once for the membership check and once for the re-verification (before the index, an appended
	// event re-walked the branch five times).
	const afterAppend = walkCalls();
	expect(afterAppend - warm).toBeLessThanOrEqual(2);
	expect(afterAppend).toBeGreaterThan(warm);

	const refreshed = JSON.stringify(facts.readPage({}));
	const page = JSON.parse(refreshed) as { records: unknown[] };
	expect(page.records).toHaveLength(before.records.length + 1);
	// The page was served by the post-append rebuild: reading it added no further walk.
	expect(walkCalls()).toBe(afterAppend);
	expect(JSON.stringify(facts.readPage({}))).toBe(refreshed);
	expect(walkCalls()).toBe(afterAppend);
});

it("serves content lookups from the index and rebuilds when the leaf moves", () => {
	const { manager, session, boundEntryIds, walkCalls } = buildTrackedBranch();
	const facts = getActivityFacts(session, 1)!;
	facts.readPage({});
	const warm = walkCalls();

	const handle = facts.lookupContent(boundEntryIds[0]!, 0);
	expect(handle?.id).toMatch(/^[0-9a-f-]{36}$/);
	for (let frame = 0; frame < 8; frame++) expect(facts.lookupContent(boundEntryIds[0]!, 0)).toEqual(handle);
	expect(walkCalls()).toBe(warm);

	// A leaf move changes the branch key, so the next read rebuilds exactly once.
	const midpoint = manager.getEntries()[Math.floor(BRANCH_ENTRIES / 2)]!;
	manager.branch(midpoint.id);
	facts.readPage({});
	expect(walkCalls()).toBe(warm + 1);
	expect(manager.getLeafId()).toBe(midpoint.id);
});
