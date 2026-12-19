import type { Terminal } from "@earendil-works/pi-tui";
import { detectSupportedImageMimeType } from "./mime.ts";

export type TerminalClipboard =
	| { kind: "image"; bytes: Uint8Array; mimeType: string }
	| { kind: "text"; text: string }
	| { kind: "empty" };

const IMAGES = ["image/png", "image/jpeg", "image/webp", "image/gif"];
const TEXT = ["text/plain", "text/plain;charset=utf-8"];

/**
 * Request exactly one advertised type, preferring images; never request a type
 * the clipboard does not offer or interpret image bytes as text.
 */
export async function readTerminalClipboard(
	terminal: Pick<Terminal, "readClipboard">,
): Promise<TerminalClipboard | undefined> {
	const data = await terminal.readClipboard?.((available) => {
		const chosen = [...IMAGES, ...TEXT].find((type) => available.includes(type));
		return chosen ? [chosen] : [];
	});
	if (data === undefined) return undefined;
	for (const mimeType of IMAGES) {
		const bytes = data.get(mimeType);
		if (!bytes?.length) continue;
		if (detectSupportedImageMimeType(bytes) !== mimeType) {
			throw new Error(`Terminal clipboard image does not match its advertised ${mimeType} format`);
		}
		return { kind: "image", bytes, mimeType };
	}
	for (const mimeType of TEXT) {
		const bytes = data.get(mimeType);
		if (!bytes?.length) continue;
		const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(text)) {
			throw new Error("Terminal clipboard text contains control characters");
		}
		return { kind: "text", text };
	}
	return { kind: "empty" };
}
