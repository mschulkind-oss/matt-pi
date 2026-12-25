import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { registerLowerPanel, type LowerPanel } from "../../matt-pi/lower-panel-navigation.ts";
// Load a second copy as another extension would; Bun's file-URL cache ignores query strings.
const peerDir = mkdtempSync(path.join(tmpdir(), "lower-panel-peer-"));
const peerPath = path.join(peerDir, "navigation.ts");
function resolvePiTui(): string {
	try {
		return import.meta.resolve("@earendil-works/pi-tui");
	} catch {
		const base = process.env.PI_FORK_NODE_MODULES;
		if (base) return pathToFileURL(path.join(base, "@earendil-works/pi-tui/dist/index.js")).href;
		throw new Error("Cannot resolve @earendil-works/pi-tui");
	}
}
const source = readFileSync(new URL("../../matt-pi/lower-panel-navigation.ts", import.meta.url), "utf8")
	.replace('"@earendil-works/pi-tui"', JSON.stringify(resolvePiTui()));
writeFileSync(peerPath, source);
afterAll(() => rmSync(peerDir, { recursive: true, force: true }));
const peer = await import(pathToFileURL(peerPath).href) as typeof import("./lower-panel-navigation.ts");
const registerFleetPanel = peer.registerLowerPanel;

test("panels route background before fleet in either registration order", () => {
	expect(registerFleetPanel).not.toBe(registerLowerPanel);
	for (const backgroundFirst of [false, true]) {
		let listener: ((data: string) => { consume?: boolean } | undefined) | undefined;
		let subscriptions = 0;
		let editorEmpty = true;
		let backgroundAvailable = true;
		const ui = { onTerminalInput(handler: typeof listener) { subscriptions++; listener = handler; return () => { subscriptions--; listener = undefined; }; } };
		let backgroundActive = false, fleetActive = false, opened = 0;
		const background: LowerPanel = { priority: 10, available: () => editorEmpty && backgroundAvailable, active: () => backgroundActive,
			activate: () => { backgroundActive = true; }, deactivate: () => { backgroundActive = false; },
			handleKey: (data) => { if (data === "\x1b[B") return "next"; if (data === "\x1b[A") return "previous"; if (data === "\r") { opened++; return { consume: true }; } backgroundActive = false; return undefined; } };
		const fleet: LowerPanel = { priority: 20, available: () => editorEmpty, active: () => fleetActive, activate: () => { fleetActive = true; }, deactivate: () => { fleetActive = false; }, handleKey: () => "previous" };
		const cleanup = backgroundFirst ? [registerLowerPanel(ui, background), registerFleetPanel(ui, fleet)] : [registerFleetPanel(ui, fleet), registerLowerPanel(ui, background)];
		expect(subscriptions).toBe(1);
		expect(listener?.("j")).toBeUndefined();
		expect(listener?.("\x1b[B")).toEqual({ consume: true });
		expect([backgroundActive, fleetActive]).toEqual([true, false]);
		listener?.("\r"); expect(opened).toBe(1);
		listener?.("\x1b[B"); expect([backgroundActive, fleetActive]).toEqual([false, true]);
		listener?.("\x1b[A"); expect([backgroundActive, fleetActive]).toEqual([true, false]);
		editorEmpty = false; expect(listener?.("x")).toBeUndefined(); expect(backgroundActive).toBe(false);
		editorEmpty = true; backgroundAvailable = false; listener?.("\x1b[B"); expect(fleetActive).toBe(true);
		for (const dispose of cleanup) dispose();
		expect(subscriptions).toBe(0);
		expect([backgroundActive, fleetActive]).toEqual([false, false]);
	}
});
