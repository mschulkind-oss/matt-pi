import * as fs from "node:fs";
import { ProcessTerminal, TuiMainScreen } from "@earendil-works/pi-tui";
import { expect, test, vi } from "vitest";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";

const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKlUAAAAASUVORK5CYII=",
	"base64",
);

function context() {
	const ui = new TuiMainScreen(new ProcessTerminal());
	vi.spyOn(ui, "requestRender").mockImplementation(() => {});
	return {
		editor: { insertTextAtCursor: vi.fn<(text: string) => void>() },
		showError: vi.fn<(message: string) => void>(),
		ui,
	};
}
const insert = (
	InteractiveMode.prototype as unknown as {
		insertPastedImage(this: ReturnType<typeof context>, bytes: Uint8Array, mimeType: string): void;
	}
).insertPastedImage;

test("a Kitty paste-event image is saved privately and its path inserted", () => {
	const ctx = context();
	insert.call(ctx, png, "image/png");
	expect(ctx.showError).not.toHaveBeenCalled();
	const [filePath] = ctx.editor.insertTextAtCursor.mock.calls[0]!;
	expect(filePath).toMatch(/pi-clipboard-[\w-]+\.png$/);
	expect(fs.readFileSync(filePath)).toEqual(png);
	expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
	fs.rmSync(filePath);
});

test("a paste-event image whose bytes do not match its type is reported, not inserted", () => {
	const ctx = context();
	insert.call(ctx, Buffer.from("not a png"), "image/png");
	expect(ctx.editor.insertTextAtCursor).not.toHaveBeenCalled();
	expect(ctx.showError).toHaveBeenCalledOnce();
});
