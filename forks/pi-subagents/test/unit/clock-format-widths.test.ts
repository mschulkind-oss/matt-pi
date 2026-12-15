import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { formatAgeAgo, formatFixedElapsed, formatProgressAge, formatRelativeAge } from "../../src/shared/clock-format.ts";
import { getLastActivity } from "../../src/shared/utils.ts";

describe("fixed-width Fleet times", () => {
	it("keeps relative ages three columns wide as they grow", () => {
		const cases: Array<[number, string]> = [[0, "now"], [2_000, " 2s"], [59_000, "59s"], [60_000, " 1m"], [3_599_000, "59m"], [7_200_000, " 2h"], [86_400_000, " 1d"], [99 * 86_400_000, "99d"], [100 * 86_400_000, "14w"], [5_000 * 86_400_000, "99w"]];
		for (const [ms, expected] of cases) {
			assert.equal(formatRelativeAge(ms), expected, String(ms));
			assert.equal(formatRelativeAge(ms).length, 3, String(ms));
		}
	});

	it("keeps the live ago phrase seven columns wide from now through minutes", () => {
		for (const [ms, expected] of [[0, "    now"], [2_000, " 2s ago"], [59_000, "59s ago"], [60_000, " 1m ago"], [3_599_000, "59m ago"]] as const) {
			assert.equal(formatAgeAgo(ms), expected, String(ms));
			assert.equal(formatAgeAgo(ms).length, 7, String(ms));
		}
	});

	it("shows long elapsed time as days in five columns instead of a capped >99h", () => {
		for (const [ms, expected] of [[50 * 3_600_000, "  50h"], [100 * 3_600_000, "   4d"], [400 * 86_400_000, " 400d"], [20_000 * 86_400_000, ">999d"]] as const) {
			assert.equal(formatFixedElapsed(ms), expected);
			assert.equal(formatFixedElapsed(ms).length, 5);
		}
	});

	it("keeps the progress age at five columns or fewer, two units at most", () => {
		for (const [ms, expected] of [[0, "0s"], [9_000, "9s"], [45_000, "45s"], [90_000, "1m30s"], [720_000, "12m"], [3_600_000, "1h00m"], [36_000_000, "10h"], [50 * 86_400_000, "50d"], [2000 * 86_400_000, ">999d"]] as const) {
			assert.equal(formatProgressAge(ms), expected, String(ms));
			assert.ok(formatProgressAge(ms).length <= 5, String(ms));
		}
		for (const ms of [NaN, -1, Number.POSITIVE_INFINITY]) assert.equal(formatProgressAge(ms), "");
	});

	it("reports last output activity with the same fixed-width age", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "last-activity-"));
		try {
			const file = path.join(dir, "out.log");
			fs.writeFileSync(file, "x");
			const old = new Date(Date.now() - 125_000);
			fs.utimesSync(file, old, old);
			assert.equal(getLastActivity(file), "active  2m ago");
			fs.utimesSync(file, new Date(), new Date());
			assert.equal(getLastActivity(file), "active     now");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
