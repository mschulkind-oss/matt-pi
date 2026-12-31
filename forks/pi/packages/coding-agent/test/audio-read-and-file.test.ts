import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { processFileArguments } from "../src/cli/file-processor.ts";
import { createReadToolDefinition } from "../src/core/tools/read.ts";
import { detectSupportedAudioMimeType, detectSupportedAudioMimeTypeFromFile } from "../src/utils/mime.ts";

const tempDirs: string[] = [];
function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-audio-test-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

const ID3_MP3 = Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xfb, 0x90, 0x00]);
const RAW_MP3 = Buffer.from([0xff, 0xfb, 0x90, 0x00, 0x00, 0x00, 0x00, 0x00]);
const WAV_HDR = Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt ", "binary");
const OGG_HDR = Buffer.from("OggS\x00\x02\x00\x00", "binary");
const FLAC_HDR = Buffer.from("fLaC\x00\x00\x00\x22", "binary");
const M4A_HDR = Buffer.from("\x00\x00\x00\x18ftypM4A \x00\x00\x00\x00", "binary");

const AUDIO_MODEL = {
	id: "gpt-6.3-astra",
	input: ["text", "image", "audio"],
} as unknown as Model<"openai-codex-responses">;

const TEXT_ONLY_MODEL = {
	id: "gpt-6.2-sol",
	input: ["text", "image"],
} as unknown as Model<"openai-codex-responses">;

describe("audio MIME detection", () => {
	it("detects mp3, wav, ogg, flac, and m4a headers", () => {
		expect(detectSupportedAudioMimeType(ID3_MP3)).toBe("audio/mpeg");
		expect(detectSupportedAudioMimeType(RAW_MP3)).toBe("audio/mpeg");
		expect(detectSupportedAudioMimeType(WAV_HDR)).toBe("audio/wav");
		expect(detectSupportedAudioMimeType(OGG_HDR)).toBe("audio/ogg");
		expect(detectSupportedAudioMimeType(FLAC_HDR)).toBe("audio/flac");
		expect(detectSupportedAudioMimeType(M4A_HDR)).toBe("audio/mp4");
	});

	it("returns null for plain text and PNG bytes", () => {
		expect(detectSupportedAudioMimeType(Buffer.from("hello world\n"))).toBeNull();
		expect(detectSupportedAudioMimeType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBeNull();
	});

	it("detects audio mime type from disk", async () => {
		const dir = makeTempDir();
		const mp3Path = join(dir, "sample.mp3");
		writeFileSync(mp3Path, ID3_MP3);
		expect(await detectSupportedAudioMimeTypeFromFile(mp3Path)).toBe("audio/mpeg");
	});
});

describe("read tool audio support", () => {
	it("returns AudioContent for audio-capable models", async () => {
		const dir = makeTempDir();
		const mp3Path = join(dir, "clip.mp3");
		writeFileSync(mp3Path, ID3_MP3);

		const readTool = createReadToolDefinition(dir);
		const result = await readTool.execute("call-1", { path: "clip.mp3" }, undefined, undefined, {
			cwd: dir,
			model: AUDIO_MODEL,
		} as never);

		expect(result.content).toHaveLength(2);
		expect(result.content[0]).toMatchObject({ type: "text" });
		expect(result.content[1]).toEqual({
			type: "audio",
			mimeType: "audio/mpeg",
			data: ID3_MP3.toString("base64"),
		});
		expect(result.details?.audioUnsupportedByModel).toBeUndefined();
	});

	it("returns structured error without raw bytes for non-audio models", async () => {
		const dir = makeTempDir();
		const mp3Path = join(dir, "clip.mp3");
		writeFileSync(mp3Path, ID3_MP3);

		const readTool = createReadToolDefinition(dir);
		const result = await readTool.execute("call-2", { path: "clip.mp3" }, undefined, undefined, {
			cwd: dir,
			model: TEXT_ONLY_MODEL,
		} as never);

		expect(result.content).toHaveLength(1);
		expect(result.content[0]).toEqual({
			type: "text",
			text: "Cannot read audio file clip.mp3 [audio/mpeg]: model gpt-6.2-sol does not support audio input.",
		});
		expect(result.details?.audioUnsupportedByModel).toBe("gpt-6.2-sol");
	});
});

describe("@file loader audio support", () => {
	it("attaches audio files in audios[] instead of dumping raw binary into text", async () => {
		const dir = makeTempDir();
		const mp3Path = join(dir, "clip.mp3");
		writeFileSync(mp3Path, ID3_MP3);

		const processed = await processFileArguments([mp3Path]);
		expect(processed.images).toEqual([]);
		expect(processed.audios).toEqual([
			{
				type: "audio",
				mimeType: "audio/mpeg",
				data: ID3_MP3.toString("base64"),
			},
		]);
		expect(processed.text).toBe(`<file name="${mp3Path}"></file>\n`);
	});
});
