import { crc32, deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { processImage } from "../src/utils/image-process.ts";
import { detectSupportedImageMimeType } from "../src/utils/mime.ts";

// The patched inline ceiling (image-resize-core.ts): 1568px longest edge, 384KB of base64.
const INLINE_CEILING_MAX_DIMENSION = 1568;
const INLINE_CEILING_MAX_BYTES = 384 * 1024;
// The catalogue profile deepseek-v4.1-flash carried before the ceiling patch: 2000/2000/4.5MB
// of base64. `read` hands it to processImage as `resizeOptions`, so it must not widen the ceiling.
const PRE_CEILING_MODEL_LIMITS = { maxWidth: 2000, maxHeight: 2000, maxBytes: 4718592 };

function pngChunk(type: string, body: Buffer): Buffer {
	const header = Buffer.alloc(8);
	header.writeUInt32BE(body.length, 0);
	header.write(type, 4, "ascii");
	const checksum = Buffer.alloc(4);
	checksum.writeUInt32BE(crc32(Buffer.concat([header.subarray(4), body])), 0);
	return Buffer.concat([header, body, checksum]);
}

/**
 * A noisy 8-bit grayscale PNG: noise does not deflate, so its base64 size tracks its pixels the
 * way a photographic screenshot does. A solid-fill image would compress to nothing and hide the
 * byte ceiling.
 */
function createNoisyPng(width: number, height: number): Buffer {
	// xorshift32: a full-period generator, so the bytes do not fall into the short low-bit cycle an
	// LCG produces and deflate still cannot find repeats.
	let state = 0x2545f491;
	const raw = Buffer.alloc((width + 1) * height);
	for (let row = 0; row < height; row++) {
		const rowStart = row * (width + 1) + 1;
		for (let column = 0; column < width; column++) {
			state ^= state << 13;
			state >>>= 0;
			state ^= state >>> 17;
			state ^= state << 5;
			state >>>= 0;
			raw[rowStart + column] = state & 0xff;
		}
	}
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 0; // color type: grayscale
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		pngChunk("IHDR", ihdr),
		pngChunk("IDAT", deflateSync(raw)),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
}

/** The dimensions the model is told the image is displayed at, whatever format won the encoding. */
function displayedDimensions(hints: string[]): { width: number; height: number } {
	const note = hints.find((hint) => hint.includes("displayed at "));
	if (!note) throw new Error(`no dimension note in ${JSON.stringify(hints)}`);
	const match = /displayed at (\d+)x(\d+)/.exec(note);
	if (!match) throw new Error(`unreadable dimension note: ${note}`);
	return { width: Number(match[1]), height: Number(match[2]) };
}

function createTinyBmp1x1Red24bpp(): Buffer {
	const buffer = Buffer.alloc(58);
	buffer.write("BM", 0, "ascii");
	buffer.writeUInt32LE(buffer.length, 2);
	buffer.writeUInt32LE(54, 10);
	buffer.writeUInt32LE(40, 14);
	buffer.writeInt32LE(1, 18);
	buffer.writeInt32LE(1, 22);
	buffer.writeUInt16LE(1, 26);
	buffer.writeUInt16LE(24, 28);
	buffer.writeUInt32LE(0, 30);
	buffer.writeUInt32LE(4, 34);
	buffer[56] = 0xff;
	return buffer;
}

function expectPngMagic(base64Data: string): void {
	const buffer = Buffer.from(base64Data, "base64");
	expect(buffer[0]).toBe(0x89);
	expect(buffer[1]).toBe(0x50);
	expect(buffer[2]).toBe(0x4e);
	expect(buffer[3]).toBe(0x47);
}

describe("image processing pipeline", () => {
	it.each(["GIF87a", "GIF89a"])("detects the complete %s signature", (signature) => {
		expect(detectSupportedImageMimeType(Buffer.from(signature, "ascii"))).toBe("image/gif");
	});

	it("detects BMP files from magic bytes", () => {
		expect(detectSupportedImageMimeType(createTinyBmp1x1Red24bpp())).toBe("image/bmp");
	});

	it("converts BMP files to PNG attachments when auto-resize is disabled", async () => {
		const result = await processImage(createTinyBmp1x1Red24bpp(), "image/bmp", { autoResizeImages: false });

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.mimeType).toBe("image/png");
		expect(result.hints).toContain("[Image converted from image/bmp to image/png.]");
		expectPngMagic(result.data);
	});

	it("converts BMP files before auto-resizing", async () => {
		const result = await processImage(createTinyBmp1x1Red24bpp(), "image/bmp");

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.mimeType).toBe("image/png");
		expect(result.hints).toContain("[Image converted from image/bmp to image/png.]");
		expectPngMagic(result.data);
	});

	it("refuses an image it cannot reduce, naming the next action instead of yielding data", async () => {
		const png = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAIAAAACAQMAAABIeJ9nAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAGUExURf8AAP///0EdNBEAAAABYktHRAH/Ai3eAAAAB3RJTUUH6gEOADM5Ddoh/wAAAAxJREFUCNdjYGBgAAAABAABJzQnCgAAACV0RVh0ZGF0ZTpjcmVhdGUAMjAyNi0wMS0xNFQwMDo1MTo1NyswMDowMOnKzHgAAAAldEVYdGRhdGU6bW9kaWZ5ADIwMjYtMDEtMTRUMDA6NTE6NTcrMDA6MDCYl3TEAAAAKHRFWHRkYXRlOnRpbWVzdGFtcAAyMDI2LTAxLTE0VDAwOjUxOjU3KzAwOjAwz4JVGwAAAABJRU5ErkJggg==",
			"base64",
		);
		// A 1-byte ceiling can never be met, so the image must be refused, not inlined.
		const result = await processImage(png, "image/png", { resizeOptions: { maxBytes: 1 } });

		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.message).toContain("Image omitted");
		expect(result.message).toContain("Delegate visual review");
		expect(result).not.toHaveProperty("data");
	});
});

describe("the inline image ceiling", () => {
	it("clamps a model profile wider than the ceiling", async () => {
		const result = await processImage(createNoisyPng(2000, 2000), "image/png", {
			resizeOptions: PRE_CEILING_MODEL_LIMITS,
		});

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.data.length).toBeLessThanOrEqual(INLINE_CEILING_MAX_BYTES);
		const displayed = displayedDimensions(result.hints);
		expect(Math.max(displayed.width, displayed.height)).toBeLessThanOrEqual(INLINE_CEILING_MAX_DIMENSION);
	});

	it("still lets a model profile narrow the ceiling", async () => {
		const result = await processImage(createNoisyPng(2000, 2000), "image/png", {
			resizeOptions: { ...PRE_CEILING_MODEL_LIMITS, maxWidth: 800, maxHeight: 800 },
		});

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		const displayed = displayedDimensions(result.hints);
		expect(Math.max(displayed.width, displayed.height)).toBeLessThanOrEqual(800);
	});
});
