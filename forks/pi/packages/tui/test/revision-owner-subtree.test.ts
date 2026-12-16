import { describe, expect, it } from "vitest";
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
		expect(v1).toBeTypeOf("number");
		expect(childCalls).toBe(1);

		// Updating a sibling Text inside footer must NOT trigger child renderVersion() scans on transcript.
		for (let i = 0; i < 64; i++) {
			footerText.setText(`tick-${i}`);
		}
		const v2 = transcript.renderVersion();
		expect(v2).toBe(v1);
		expect(childCalls).toBe(1);
	});

	it("invalidates ancestor Container when a nested Box -> Text descendant updates", () => {
		const transcript = new Container();
		const box = new Box(0, 0);
		const nestedText = new Text("before", 0, 0);
		box.addChild(nestedText);
		transcript.addChild(box);

		expect(isRevisionOwnerOutsideSubtree(nestedText, transcript)).toBe(false);
		const v1 = transcript.renderVersion();
		nestedText.setText("after");
		const v2 = transcript.renderVersion();
		expect(v2).toBeGreaterThan(v1!);
	});

	it("tracks more than 32 attributed stamps without overflowing the revision ring", () => {
		const clock = getRenderRevisionClock();
		const owner = {};
		for (let i = 0; i < 128; i++) {
			stampRenderRevision(owner);
		}
		const owners = getStampedOwnersSince(clock);
		expect(owners).toBeDefined();
		expect(owners!.length).toBe(128);
	});
});
