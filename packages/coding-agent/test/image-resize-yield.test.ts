import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/utils/photon.ts", () => ({
	loadPhoton: vi.fn(),
}));

import { resizeImageInProcess } from "../src/utils/image-resize-core.ts";
import { loadPhoton } from "../src/utils/photon.ts";

const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

const SMALL_BYTES = new Uint8Array([1, 2, 3]);
const SMALL_BASE64 = Buffer.from(SMALL_BYTES).toString("base64");
const BIG_BYTES = new Uint8Array(300);

interface EncoderScript {
	png?: Uint8Array | "throw";
	webp?: Uint8Array | "throw";
	jpeg?: Uint8Array | "throw";
	/** When set, encoders return SMALL_BYTES once the resize width reaches this value. */
	fitsAtWidth?: number;
}

function createPhotonDouble(script: EncoderScript, calls: string[]) {
	const resized = (width: number) => {
		const effective = (bytes: Uint8Array | "throw" | undefined, label: string): Uint8Array => {
			if (width <= (script.fitsAtWidth ?? Number.NEGATIVE_INFINITY) && bytes !== "throw") {
				return SMALL_BYTES;
			}
			if (bytes === "throw" || bytes === undefined) {
				throw new Error(`no ${label} encoder`);
			}
			return bytes;
		};
		return {
			get_bytes: () => {
				calls.push("png");
				return effective(script.png, "png");
			},
			get_bytes_webp: () => {
				calls.push("webp");
				return effective(script.webp, "webp");
			},
			get_bytes_jpeg: (quality: number) => {
				calls.push(`jpeg:${quality}`);
				return effective(script.jpeg, "jpeg");
			},
			free: () => {},
		};
	};
	const image = {
		get_width: () => 2000,
		get_height: () => 2000,
		free: () => {},
	};
	return {
		PhotonImage: { new_from_byteslice: () => image },
		resize: (_image: unknown, width: number, _height: number, _filter: unknown) => resized(width),
		SamplingFilter: { Lanczos3: "lanczos3" },
	};
}

const RESIZE_OPTIONS = { maxWidth: 100, maxHeight: 100, maxBytes: 100, jpegQuality: 80 };

async function resizeWith(script: EncoderScript, calls: string[]) {
	vi.mocked(loadPhoton).mockResolvedValue(createPhotonDouble(script, calls) as never);
	return resizeImageInProcess(Buffer.from(TINY_PNG_BASE64, "base64"), "image/png", RESIZE_OPTIONS);
}

describe("resizeImageInProcess candidate yields (item 210 P3)", () => {
	let calls: string[];

	beforeEach(() => {
		calls = [];
		vi.mocked(loadPhoton).mockReset();
	});

	it("returns the PNG candidate unchanged when it fits, without burning further encodes", async () => {
		const result = await resizeWith({ png: SMALL_BYTES, webp: SMALL_BYTES, jpeg: SMALL_BYTES }, calls);

		expect(result).not.toBeNull();
		expect(result?.mimeType).toBe("image/png");
		expect(result?.data).toBe(SMALL_BASE64);
		expect(result?.width).toBe(100);
		expect(result?.height).toBe(100);
		expect(result?.wasResized).toBe(true);
		expect(calls).toEqual(["png"]);
	});

	it("falls through to WebP when PNG misses, without burning JPEG encodes", async () => {
		const result = await resizeWith({ png: BIG_BYTES, webp: SMALL_BYTES, jpeg: SMALL_BYTES }, calls);

		expect(result?.mimeType).toBe("image/webp");
		expect(result?.data).toBe(SMALL_BASE64);
		expect(calls).toEqual(["png", "webp"]);
	});

	it("falls through to the first JPEG quality step when PNG and WebP miss", async () => {
		const result = await resizeWith({ png: BIG_BYTES, webp: BIG_BYTES, jpeg: SMALL_BYTES }, calls);

		expect(result?.mimeType).toBe("image/jpeg");
		expect(result?.data).toBe(SMALL_BASE64);
		expect(calls).toEqual(["png", "webp", "jpeg:80"]);
	});

	it("reaches JPEG when the build has no WebP encoder", async () => {
		const result = await resizeWith({ png: BIG_BYTES, webp: "throw", jpeg: SMALL_BYTES }, calls);

		expect(result?.mimeType).toBe("image/jpeg");
		expect(result?.data).toBe(SMALL_BASE64);
		expect(calls).toEqual(["png", "webp", "jpeg:80"]);
	});

	it("shrinks dimensions until a candidate fits, reporting the winning size", async () => {
		// 100x100 misses on every encoding; 75x75 (one 0.75 shrink step) fits on PNG.
		const result = await resizeWith({ png: BIG_BYTES, webp: BIG_BYTES, jpeg: BIG_BYTES, fitsAtWidth: 75 }, calls);

		expect(result?.mimeType).toBe("image/png");
		expect(result?.data).toBe(SMALL_BASE64);
		expect(result?.width).toBe(75);
		expect(result?.height).toBe(75);
	});

	it("lets a scheduled event-loop callback run between candidate encodes", async () => {
		let interleaved = false;
		setImmediate(() => {
			interleaved = true;
		});

		const result = await resizeWith({ png: BIG_BYTES, webp: BIG_BYTES, jpeg: SMALL_BYTES }, calls);

		expect(result?.mimeType).toBe("image/jpeg");
		expect(interleaved).toBe(true);
	});
});
