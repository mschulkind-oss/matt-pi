import { type Component, stampRenderRevision } from "../tui.ts";

/**
 * Spacer component that renders empty lines
 */
export class Spacer implements Component {
	private lines: number;
	private revision = stampRenderRevision();

	constructor(lines: number = 1) {
		this.lines = lines;
	}

	setLines(lines: number): void {
		this.lines = lines;
		this.revision = stampRenderRevision();
	}

	invalidate(): void {
		this.revision = stampRenderRevision();
	}

	renderVersion(): number {
		return this.revision;
	}

	render(_width: number): string[] {
		const result: string[] = [];
		for (let i = 0; i < this.lines; i++) {
			result.push("");
		}
		return result;
	}
}
