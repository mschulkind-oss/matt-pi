import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Box } from "../src/components/box.ts";
import { Text } from "../src/components/text.ts";
import {
	type Component,
	Container,
	getRenderRevisionClock,
	getStampedOwnersSince,
	isRevisionOwnerOutsideSubtree,
	stampRenderRevision,
} from "../src/tui.ts";

describe("revision owner subtree attribution", () => {
	it("skips child renderVersion scans in O(1) when sibling Text/Container components update", () => {
		const root = new Container();
		const transcript = new Container();
		const footer = new Container();
		const footerText = new Text("idle", 0, 0);
		footer.addChild(footerText);

		let childCalls = 0;
		const item: Component = {
			render: () => ["line"],
			invalidate: () => {},
			renderVersion() {
				childCalls++;
				return 1;
			},
		};
		transcript.addChild(item);
		root.addChild(transcript);
		root.addChild(footer);

		const v1 = transcript.renderVersion();
		assert.equal(typeof v1, "number");
		assert.equal(childCalls, 1);

		// Updating a sibling Text inside footer must NOT trigger child renderVersion() scans on transcript.
		for (let i = 0; i < 64; i++) {
			footerText.setText(`tick-${i}`);
		}
		const v2 = transcript.renderVersion();
		assert.equal(v2, v1);
		assert.equal(childCalls, 1);
	});

	it("invalidates ancestor Container when a nested Box -> Text descendant updates", () => {
		const transcript = new Container();
		const box = new Box(0, 0);
		const nestedText = new Text("before", 0, 0);
		box.addChild(nestedText);
		transcript.addChild(box);

		assert.equal(isRevisionOwnerOutsideSubtree(nestedText, transcript), false);
		const v1 = transcript.renderVersion();
		nestedText.setText("after");
		const v2 = transcript.renderVersion();
		assert.ok(v2! > v1!);
	});

	it("tracks more than 32 attributed stamps without overflowing the revision ring", () => {
		const clock = getRenderRevisionClock();
		const distinctOwners: object[] = [];
		for (let i = 0; i < 128; i++) {
			const owner = {};
			distinctOwners.push(owner);
			stampRenderRevision(owner);
		}
		const owners = getStampedOwnersSince(clock);
		assert.ok(owners !== undefined);
		assert.equal(owners.length, 128);

		// Consecutive stamps from the same owner (e.g. rapid typing in one Editor) coalesce
		// so arbitrarily long bursts never overflow the revision ring.
		const burstClock = getRenderRevisionClock();
		const editorOwner = {};
		for (let i = 0; i < 1000; i++) {
			stampRenderRevision(editorOwner);
		}
		const burstOwners = getStampedOwnersSince(burstClock);
		assert.deepEqual(burstOwners, [editorOwner]);
	});
});
