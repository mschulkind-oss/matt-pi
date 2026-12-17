import { Container, stampRenderRevision, type TuiMouseEvent, truncateToWidth } from "@earendil-works/pi-tui";
import { theme } from "../theme/theme.ts";

/** Cap on how many captured lines the expanded notice shows; the rest stay in the session log. */
const MAX_DETAIL_LINES = 200;

/**
 * The one bounded line that stands in for output written outside the TUI
 * renderer. It names the count and the key that reveals the captured text, and
 * never contains the raw output itself.
 */
export function formatStrayOutputNotice(count: number, dropped: number, key: string): string {
	const noun = count === 1 ? "message" : "messages";
	const lost = dropped > 0 ? ` (+${dropped} dropped)` : "";
	return `${count} ${noun} written while rendering${lost} · ${key} to inspect`;
}

/**
 * One dismissible transcript notice for stray terminal output. It accumulates
 * every batch until dismissed; `toggle` opens the captured text once and
 * removes the notice on the next press.
 */
export class StrayOutputNoticeComponent extends Container {
	private count = 0;
	private dropped = 0;
	private detail: string[] = [];
	private key = "ctrl+o";
	private expanded = false;
	private onDismiss?: () => void;
	private readonly requestRender: () => void;
	private version = stampRenderRevision(this);

	constructor(requestRender: () => void) {
		super();
		this.requestRender = requestRender;
	}

	setKey(key: string): void {
		this.key = key;
		this.version = stampRenderRevision(this);
	}

	getCount(): number {
		return this.count;
	}

	isExpanded(): boolean {
		return this.expanded;
	}

	setDismissHandler(handler: () => void): void {
		this.onDismiss = handler;
	}

	/** Absorb one capture batch; detail keeps whole lines and is bounded for the notice only. */
	record(count: number, dropped: number, detail: string): void {
		this.count += count;
		this.dropped += dropped;
		if (detail) this.detail.push(...detail.split("\n"));
		if (this.detail.length > MAX_DETAIL_LINES) this.detail = this.detail.slice(0, MAX_DETAIL_LINES);
		this.version = stampRenderRevision(this);
	}

	/** First press reveals the captured text, the next dismisses the notice. */
	toggle(): void {
		if (this.expanded) {
			this.onDismiss?.();
			return;
		}
		this.expanded = true;
		this.version = stampRenderRevision(this);
		this.requestRender();
	}

	override invalidate(): void {
		this.version = stampRenderRevision(this);
		super.invalidate();
	}

	override renderVersion(): number {
		return this.version;
	}

	override render(width: number): string[] {
		if (width < 1 || this.count === 0) return [];
		const summary = `Warning: ${formatStrayOutputNotice(this.count, this.dropped, this.key)}`;
		const lines = [truncateToWidth(theme.fg("warning", summary), width, "…")];
		if (!this.expanded) return lines;
		if (this.detail.length === 0) {
			lines.push(truncateToWidth(theme.fg("dim", "(no text captured)"), width, "…"));
			return lines;
		}
		for (const line of this.detail) lines.push(truncateToWidth(theme.fg("dim", line), width, "…"));
		return lines;
	}

	override handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
		if (event.type === "click" && event.button === "left") {
			this.toggle();
			return {
				handled: true,
				target: {
					component: this,
					originX: event.screenX - event.x,
					originY: event.screenY - event.y,
					width: event.width,
					height: event.height,
				},
			};
		}
		return super.handleMouse(event);
	}
}
