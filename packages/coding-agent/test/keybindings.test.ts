import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { matchesKey } from "@earendil-works/pi-tui";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { KEYBINDINGS, KeybindingsManager, useWindowsKeybindings } from "../src/core/keybindings.ts";

// WSL detection itself is covered by wsl.test.ts; here it is stubbed so the results do not depend on the host.
const mocks = vi.hoisted(() => ({ isWSL: vi.fn<(platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv) => boolean>() }));
vi.mock("../src/utils/wsl.ts", () => ({ isWSL: mocks.isWSL }));

describe("Activity shortcuts", () => {
	it("keeps Tab autocomplete safe while distinct Ctrl+I and Alt+I open inspection", () => {
		const keys = new KeybindingsManager();
		expect(KEYBINDINGS["app.tools.inspect"].defaultKeys).toEqual(["ctrl+i", "alt+i"]);
		expect(keys.matches("\t", "app.tools.inspect")).toBe(false);
		expect(keys.matches("\t", "tui.input.tab")).toBe(true);
		expect(keys.matches("\x1b[105;5u", "app.tools.inspect")).toBe(true);
		expect(keys.matches("\x1bi", "app.tools.inspect")).toBe(true);
		const remapped = new KeybindingsManager({ "app.tools.inspect": "alt+j" });
		expect(remapped.matches("\x1bj", "app.tools.inspect")).toBe(true);
		expect(remapped.matches("\x1b[105;5u", "app.tools.inspect")).toBe(false);
	});
	it("binds Ctrl+B to move a running foreground bash command to background", () => {
		const keys = new KeybindingsManager();
		expect(KEYBINDINGS["app.tools.background"].defaultKeys).toBe("ctrl+b");
		expect(keys.matches("\x02", "app.tools.background")).toBe(true);
		expect(keys.matches("\x1b[98;5u", "app.tools.background")).toBe(true);
		expect(keys.matches("\r", "app.tools.background")).toBe(false);
	});
	it("binds immediate prompt steering to distinct Ctrl+Enter input", () => {
		const keys = new KeybindingsManager();
		expect(KEYBINDINGS["app.message.sendNow"].defaultKeys).toBe("ctrl+enter");
		expect(keys.matches("\x1b[13;5u", "app.message.sendNow")).toBe(true);
		expect(keys.matches("\r", "app.message.sendNow")).toBe(false);
		expect(keys.matches("\r", "tui.input.submit")).toBe(true);
		const remapped = new KeybindingsManager({ "app.message.sendNow": "ctrl+shift+enter" });
		expect(remapped.matches("\x1b[13;6u", "app.message.sendNow")).toBe(true);

		const keepCtrlEnterNewLine = new KeybindingsManager({
			"app.message.sendNow": [],
			"tui.input.newLine": ["ctrl+enter", "shift+enter", "ctrl+j"],
		});
		expect(keepCtrlEnterNewLine.matches("\x1b[13;5u", "app.message.sendNow")).toBe(false);
		expect(keepCtrlEnterNewLine.matches("\x1b[13;5u", "tui.input.newLine")).toBe(true);
	});

	it("keeps expansion and open-all available in enhanced terminal input", () => {
		expect(KEYBINDINGS["app.tools.expand"].defaultKeys).toBe("ctrl+o");
		expect(KEYBINDINGS["app.tools.expandAll"].defaultKeys).toBe("ctrl+shift+o");
		expect(matchesKey("\x1b[111;5u", "ctrl+o")).toBe(true);
		expect(matchesKey("\x1b[111;6u", "ctrl+shift+o")).toBe(true);
		expect(matchesKey("\x1b[111;6u", "ctrl+o")).toBe(false);
	});
});

describe("Windows keybinding defaults", () => {
	beforeEach(() => {
		mocks.isWSL.mockReset();
		mocks.isWSL.mockReturnValue(false);
	});

	it("uses Windows keybindings on native Windows", () => {
		expect(useWindowsKeybindings("win32", {})).toBe(true);
	});

	it("uses Windows keybindings in WSL, detected by the shared WSL check", () => {
		mocks.isWSL.mockReturnValue(true);
		const env = { WSL_DISTRO_NAME: "Ubuntu" };
		expect(useWindowsKeybindings("linux", env)).toBe(true);
		expect(mocks.isWSL).toHaveBeenCalledWith("linux", env);
	});

	it("does not use Windows keybindings from WT_SESSION alone", () => {
		expect(useWindowsKeybindings("linux", { WT_SESSION: "session" })).toBe(false);
	});

	it("keeps non-Windows defaults on other platforms", () => {
		expect(useWindowsKeybindings("linux", {})).toBe(false);
		expect(useWindowsKeybindings("darwin", {})).toBe(false);
	});

	it("keeps ctrl+v as a paste key on WSL", async () => {
		if (process.platform !== "linux") return;
		mocks.isWSL.mockReturnValue(true);
		vi.resetModules();
		try {
			const { KEYBINDINGS: wslKeybindings } = await import("../src/core/keybindings.ts");
			expect(wslKeybindings["app.clipboard.pasteImage"].defaultKeys).toEqual(["alt+v", "ctrl+v"]);
		} finally {
			vi.resetModules();
		}
	});

	it("applies the detected defaults consistently", () => {
		const windowsKeybindings = useWindowsKeybindings();
		const nativeWindows = process.platform === "win32";

		expect(KEYBINDINGS["app.clipboard.pasteImage"].defaultKeys).toEqual(
			windowsKeybindings ? ["alt+v", "ctrl+v"] : "ctrl+v",
		);
		expect(KEYBINDINGS["tui.altScreen.search"].defaultKeys).toBe(windowsKeybindings ? "ctrl+f" : "ctrl+shift+f");
		expect(KEYBINDINGS["app.message.followUp"].defaultKeys).toBe(windowsKeybindings ? "ctrl+q" : "alt+enter");
		expect(KEYBINDINGS["app.model.cycleBackward"].defaultKeys).toBe(windowsKeybindings ? "alt+p" : "shift+ctrl+p");
		expect(KEYBINDINGS["tui.editor.undo"].defaultKeys).toBe(
			nativeWindows ? "ctrl+z" : windowsKeybindings ? "alt+z" : "ctrl+-",
		);
		expect(KEYBINDINGS["tui.altScreen.previousPrompt"].defaultKeys).toEqual(
			windowsKeybindings ? "ctrl+up" : ["ctrl+shift+up", "ctrl+up"],
		);
		expect(KEYBINDINGS["tui.altScreen.nextPrompt"].defaultKeys).toEqual(
			windowsKeybindings ? "ctrl+down" : ["ctrl+shift+down", "ctrl+down"],
		);
		expect(KEYBINDINGS["app.message.dequeue"].defaultKeys).toBe(windowsKeybindings ? "alt+q" : "alt+up");
	});
});

describe("KeybindingsManager file loading", () => {
	it("reports a parse error in keybindings.json and falls back to defaults", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-keybindings-"));
		try {
			const path = join(dir, "keybindings.json");
			writeFileSync(path, '{"app.exit": ["ctrl+q"],}\n');
			const manager = KeybindingsManager.create(dir);
			expect(manager.getLoadError()).toMatch(`Invalid keybindings file ${path}: `);
			expect(manager.getKeys("app.exit")).toEqual(["ctrl+d"]);

			writeFileSync(path, '{"app.exit": ["ctrl+q"]}\n');
			manager.reload();
			expect(manager.getLoadError()).toBeUndefined();
			expect(manager.getKeys("app.exit")).toEqual(["ctrl+q"]);

			writeFileSync(path, "[]\n");
			manager.reload();
			expect(manager.getLoadError()).toBe(`Invalid keybindings file ${path}: expected a JSON object`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
