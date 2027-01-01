import { isKeyRelease, matchesKey } from "@earendil-works/pi-tui";

interface InputUI {
	onTerminalInput(handler: (data: string) => { consume?: boolean } | undefined): () => void;
}
export interface LowerPanel {
	priority: number;
	available(): boolean;
	active(): boolean;
	activate(): void;
	deactivate(): void;
	handleKey(data: string): "next" | "previous" | { consume?: boolean } | undefined;
}
interface Registration { panels: Set<LowerPanel>; unsubscribe: () => void; }
// Both independently loaded extensions use this versioned, process-local registry.
// It owns only keyboard routing; task state and inspectors remain with their owners.
const key = Symbol.for("pi.lower-panel-navigation.v1");
const shared = globalThis as typeof globalThis & { [key]?: WeakMap<InputUI, Registration> };
const registrations = shared[key] ??= new WeakMap<InputUI, Registration>();

export function hasNextLowerPanel(ui: InputUI, priority: number): boolean {
	const registration = registrations.get(ui);
	if (!registration) return false;
	for (const candidate of registration.panels) {
		if (candidate.priority > priority && candidate.available()) return true;
	}
	return false;
}

export function registerLowerPanel(ui: InputUI, panel: LowerPanel): () => void {
	let registration = registrations.get(ui);
	if (!registration) {
		const panels = new Set<LowerPanel>();
		const unsubscribe = ui.onTerminalInput((data) => {
			if (isKeyRelease(data)) return undefined;
			const available = [...panels].filter((candidate) => candidate.available()).sort((a, b) => a.priority - b.priority);
			for (const candidate of panels) if (candidate.active() && !available.includes(candidate)) candidate.deactivate();
			const active = available.find((candidate) => candidate.active());
			if (!active) {
				if (!matchesKey(data, "down") && !matchesKey(data, "left")) return undefined;
				const first = available[0];
				if (!first) return undefined;
				first.activate();
				return { consume: true };
			}
			const result = active.handleKey(data);
			if (result !== "next" && result !== "previous") return result;
			const index = available.indexOf(active);
			active.deactivate();
			available[index + (result === "next" ? 1 : -1)]?.activate();
			return { consume: true };
		});
		registration = { panels, unsubscribe };
		registrations.set(ui, registration);
	}
	registration.panels.add(panel);
	const owned = registration;
	return () => {
		panel.deactivate();
		owned.panels.delete(panel);
		if (!owned.panels.size) {
			owned.unsubscribe?.();
			registrations.delete(ui);
		}
	};
}
