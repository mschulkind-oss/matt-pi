import { describe, expect, it } from "vitest";
import { readTerminalClipboard } from "../src/utils/terminal-clipboard.ts";

const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKlUAAAAASUVORK5CYII=",
	"base64",
);

describe("terminal clipboard selection", () => {
	it("requests only the advertised image when the clipboard offers both image and text", async () => {
		let types: readonly string[] = [];
		const image = await readTerminalClipboard({
			readClipboard: async (choose) => {
				types = choose(["text/plain", "image/png", "TARGETS"]);
				return new Map([["image/png", png]]);
			},
		});
		expect(types).toEqual(["image/png"]);
		expect(image).toEqual({ kind: "image", mimeType: "image/png", bytes: png });
	});

	it("never requests an image type the clipboard does not advertise", async () => {
		let types: readonly string[] = [];
		const text = await readTerminalClipboard({
			readClipboard: async (choose) => {
				types = choose(["UTF8_STRING", "text/plain;charset=utf-8"]);
				return new Map([["text/plain;charset=utf-8", Buffer.from("plain")]]);
			},
		});
		expect(types).toEqual(["text/plain;charset=utf-8"]);
		expect(text).toEqual({ kind: "text", text: "plain" });
	});

	it("requests nothing when no supported type is advertised", async () => {
		let types: readonly string[] = ["unset"];
		expect(
			await readTerminalClipboard({
				readClipboard: async (choose) => {
					types = choose(["application/x-unknown"]);
					return new Map();
				},
			}),
		).toEqual({ kind: "empty" });
		expect(types).toEqual([]);
	});

	it("distinguishes unsupported terminals from an empty supported clipboard", async () => {
		expect(await readTerminalClipboard({})).toBeUndefined();
		expect(await readTerminalClipboard({ readClipboard: async () => undefined })).toBeUndefined();
		expect(await readTerminalClipboard({ readClipboard: async () => new Map() })).toEqual({ kind: "empty" });
	});

	it("does not downgrade a mismatched image into apparently valid text", async () => {
		await expect(
			readTerminalClipboard({
				readClipboard: async () =>
					new Map([
						["image/png", Buffer.from("not a PNG")],
						["text/plain", Buffer.from("stale text")],
					]),
			}),
		).rejects.toThrow("does not match");
	});

	it("accepts Unicode text but rejects invalid UTF-8 and terminal control bytes", async () => {
		const text = "hello 世界\n\t🙂";
		expect(
			await readTerminalClipboard({ readClipboard: async () => new Map([["text/plain", Buffer.from(text)]]) }),
		).toEqual({ kind: "text", text });
		for (const bytes of [Buffer.from([0xff]), Buffer.from("\x1b[31mbinary"), Buffer.from([0, 65])]) {
			await expect(
				readTerminalClipboard({ readClipboard: async () => new Map([["text/plain", bytes]]) }),
			).rejects.toThrow();
		}
	});
});
