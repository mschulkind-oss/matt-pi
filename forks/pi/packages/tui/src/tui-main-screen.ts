import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { deleteKittyImage, isImageLine } from "./terminal-image.ts";
import { type ContainerChildRender, CURSOR_MARKER, type TUI, TuiBase, type TuiStopOptions } from "./tui.ts";
import { visibleWidth } from "./utils.ts";

/** OSC 133 prompt markers at the start of a rendered line. Fullscreen uses them for prompt navigation. */
const OSC133_ZONE_PREFIX = /^(?:\x1b\]133;[ABC](?:\x07|\x1b\\))+/;

const KITTY_SEQUENCE_PREFIX = "\x1b_G";
const MAX_RENDER_WRITE_CHARS = 1024 * 1024;
// Restored image placements are unknown, not empty: the next frame must redraw even an empty replacement.
const REDRAW_LINE = "\x1b_pi:redraw\x07";

/**
 * Streams terminal output in 1 MiB chunks so a full render never forms one string large enough to exceed V8's limit.
 *
 * `append()` fills the current chunk and flushes it when full. Oversized input is split at chunk boundaries, preserving
 * surrogate pairs so each write remains valid UTF-16. Callers append synchronized-output begin/end sequences themselves;
 * the final `flush()` writes any remainder, including the end sequence.
 */
class BoundedTerminalWriter {
	private buffer = "";
	private writtenChars = 0;
	private readonly write: (data: string) => void;

	constructor(write: (data: string) => void) {
		this.write = write;
	}

	/**
	 * Append terminal data, flushing full chunks as needed. Callers must call `flush()` after the final append.
	 * @param value Terminal data to write in order; oversized values are split without splitting surrogate pairs.
	 */
	append(value: string): void {
		let offset = 0;
		while (offset < value.length) {
			const capacity = MAX_RENDER_WRITE_CHARS - this.buffer.length;
			if (capacity === 0) {
				this.flush();
				continue;
			}

			let end = Math.min(value.length, offset + capacity);
			if (
				end < value.length &&
				value.charCodeAt(end - 1) >= 0xd800 &&
				value.charCodeAt(end - 1) <= 0xdbff &&
				value.charCodeAt(end) >= 0xdc00 &&
				value.charCodeAt(end) <= 0xdfff
			) {
				end--;
			}
			if (end === offset) {
				this.flush();
				continue;
			}

			this.buffer += value.slice(offset, end);
			offset = end;
			if (this.buffer.length === MAX_RENDER_WRITE_CHARS) {
				this.flush();
			}
		}
	}

	/** Write the current chunk, if any, and retain only its character count for debug output. */
	flush(): void {
		if (!this.buffer) return;
		this.write(this.buffer);
		this.writtenChars += this.buffer.length;
		this.buffer = "";
	}

	get length(): number {
		return this.writtenChars + this.buffer.length;
	}
}

interface KittyImageHeader {
	ids: number[];
	rows: number;
}

interface ProcessedChildSlice {
	rawLines: readonly string[];
	processedLines: readonly string[];
	showHardwareCursor: boolean;
	kittyImageIds: readonly number[];
}

function parseKittyImageHeader(line: string): KittyImageHeader | undefined {
	const sequenceStart = line.indexOf(KITTY_SEQUENCE_PREFIX);
	if (sequenceStart === -1) return undefined;
	const paramsStart = sequenceStart + KITTY_SEQUENCE_PREFIX.length;
	const paramsEnd = line.indexOf(";", paramsStart);
	if (paramsEnd === -1) return undefined;

	const ids: number[] = [];
	let rows = 1;
	for (const param of line.slice(paramsStart, paramsEnd).split(",")) {
		const [key, value] = param.split("=", 2);
		if (value === undefined) continue;
		const numberValue = Number(value);
		if (!Number.isInteger(numberValue) || numberValue <= 0 || numberValue > 0xffffffff) continue;
		if (key === "i") ids.push(numberValue);
		else if (key === "r") rows = numberValue;
	}
	return { ids, rows };
}

function extractKittyImageIds(line: string): number[] {
	return parseKittyImageHeader(line)?.ids ?? [];
}

function extractKittyImageRows(line: string): number {
	return parseKittyImageHeader(line)?.rows ?? 1;
}

function isTermuxSession(): boolean {
	return Boolean(process.env.TERMUX_VERSION);
}

export interface TuiMainScreenRenderState {
	previousLines: string[];
	previousWidth: number;
	previousHeight: number;
	cursorRow: number;
	hardwareCursorRow: number;
	maxLinesRendered: number;
	previousViewportTop: number;
}

function countSliceLines(slices: readonly Pick<ContainerChildRender, "lines">[]): number {
	let total = 0;
	for (const slice of slices) {
		total += slice.lines.length;
	}
	return total;
}

function extractTailLines(slices: readonly Pick<ContainerChildRender, "lines">[], maxLines: number): string[] {
	let total = 0;
	for (const slice of slices) {
		total += slice.lines.length;
	}
	if (total <= maxLines) {
		const out: string[] = [];
		for (const slice of slices) {
			for (const line of slice.lines) {
				out.push(line);
			}
		}
		return out;
	}
	const start = total - maxLines;
	const out: string[] = new Array(maxLines);
	let outIdx = 0;
	let offset = 0;
	for (const slice of slices) {
		const lines = slice.lines;
		const sliceEnd = offset + lines.length;
		if (sliceEnd > start) {
			const startInSlice = Math.max(0, start - offset);
			for (let j = startInSlice; j < lines.length; j++) {
				out[outIdx++] = lines[j]!;
			}
		}
		offset = sliceEnd;
	}
	return out;
}

interface ResizeReplayState {
	width: number;
	height: number;
	slices: readonly Pick<ContainerChildRender, "lines">[];
	sliceIndex: number;
	processedSlices: ProcessedChildSlice[];
	allLines: string[];
	totalLines: number;
	allLinesLength: number;
	emittedLineCount: number;
	showHardwareCursor: boolean;
}

/** TUI implementation that renders into the terminal's main screen and scrollback. */
export class TuiMainScreen extends TuiBase implements TUI {
	readonly mode = "regular" as const;
	private static readonly RESIZE_CATCHUP_BATCH_SIZE = 128;
	private static readonly RESIZE_REPLAY_MAX_LINES_PER_STEP = 2048;
	private previousLines: string[] = [];
	private previousKittyImageIds = new Set<number>();
	private processedChildSlices: ProcessedChildSlice[] = [];
	private previousCursorMarkerRow = -1;
	private previousHadOverlays = false;
	private previousWidth = 0;
	private previousHeight = 0;
	private cursorRow = 0;
	private hardwareCursorRow = 0;
	private maxLinesRendered = 0;
	private previousViewportTop = 0;
	private pendingResizeWidth: number | undefined;
	private resizeCatchupTimer: NodeJS.Timeout | undefined;
	private resizeReplayState: ResizeReplayState | undefined;

	get hasPendingResizeRender(): boolean {
		return this.pendingResizeWidth !== undefined;
	}

	private cancelResizeCatchup(): void {
		if (this.resizeCatchupTimer) {
			clearTimeout(this.resizeCatchupTimer);
			this.resizeCatchupTimer = undefined;
		}
		this.resizeReplayState = undefined;
		this.pendingResizeWidth = undefined;
	}

	private emitLineRange(
		output: BoundedTerminalWriter,
		lines: readonly string[],
		startIndex: number,
		endIndex: number,
		height: number,
		deferIncompleteImage: boolean,
	): number {
		let i = startIndex;
		for (; i < endIndex; i++) {
			const line = lines[i]!;
			const isImage = isImageLine(line);
			const imageReservedRows = isImage
				? this.getKittyImageReservedRowsFromGetter((idx) => lines[idx], lines.length, i)
				: 1;
			if (
				deferIncompleteImage &&
				isImage &&
				imageReservedRows > 1 &&
				imageReservedRows <= height &&
				i + imageReservedRows > endIndex
			) {
				break;
			}
			if (i > 0) output.append("\r\n");
			if (imageReservedRows > 1 && imageReservedRows <= height) {
				for (let row = 1; row < imageReservedRows; row++) {
					output.append("\r\n");
				}
				output.append(`\x1b[${imageReservedRows - 1}A`);
				output.append(line);
				output.append(`\x1b[${imageReservedRows - 1}B`);
				i += imageReservedRows - 1;
				continue;
			}
			output.append(isImage ? line : this.outputLine(line));
		}
		return i;
	}

	private runResizeReplayStep(targetWidth: number): boolean {
		const height = this.terminal.rows;
		if (
			!this.resizeReplayState ||
			this.resizeReplayState.width !== targetWidth ||
			this.resizeReplayState.height !== height
		) {
			const slices =
				this.render === TuiBase.prototype.render
					? this.renderChildSlices(targetWidth)
					: [{ lines: this.render(targetWidth) }];
			let totalLines = 0;
			for (let i = 0; i < slices.length; i++) {
				totalLines += slices[i]!.lines.length;
			}
			this.resizeReplayState = {
				width: targetWidth,
				height,
				slices,
				sliceIndex: 0,
				processedSlices: new Array(slices.length),
				allLines: new Array(totalLines),
				totalLines,
				allLinesLength: 0,
				emittedLineCount: 0,
				showHardwareCursor: this.getShowHardwareCursor(),
			};
		}

		const state = this.resizeReplayState;
		let slicesInStep = 0;
		let linesInStep = 0;
		while (
			state.sliceIndex < state.slices.length &&
			(slicesInStep === 0 ||
				(slicesInStep < TuiMainScreen.RESIZE_CATCHUP_BATCH_SIZE &&
					linesInStep < TuiMainScreen.RESIZE_REPLAY_MAX_LINES_PER_STEP))
		) {
			const idx = state.sliceIndex++;
			const rawLines = state.slices[idx]!.lines;
			const processedLines = this.resolveFakeCursors(this.stripOsc133Lines(rawLines));
			const kittyImageIds: number[] = [];
			for (const line of processedLines) {
				for (const id of extractKittyImageIds(line)) {
					kittyImageIds.push(id);
				}
			}
			state.processedSlices[idx] = {
				rawLines,
				processedLines,
				showHardwareCursor: state.showHardwareCursor,
				kittyImageIds,
			};
			for (let j = 0; j < processedLines.length; j++) {
				state.allLines[state.allLinesLength++] = processedLines[j]!;
			}
			slicesInStep += 1;
			linesInStep += processedLines.length;
		}

		const isFinalStep = state.sliceIndex >= state.slices.length;
		const cursorViewportTop = Math.max(0, state.totalLines - state.height);

		if (!isFinalStep) {
			const safeEnd = Math.min(state.allLinesLength, cursorViewportTop);
			if (safeEnd > state.emittedLineCount) {
				const output = new BoundedTerminalWriter((data) => this.writeTerminal(data));
				output.append("\x1b[?2026h");
				if (state.emittedLineCount === 0) {
					output.append(this.deleteKittyImages(this.previousKittyImageIds));
					output.append("\x1b[2J\x1b[H\x1b[3J");
				}
				state.emittedLineCount = this.emitLineRange(
					output,
					state.allLines,
					state.emittedLineCount,
					safeEnd,
					state.height,
					true,
				);
				output.append("\x1b[?2026l");
				output.flush();
			}
			return true;
		}

		let finalLines = state.allLines;
		if (this.hasOverlayEntries) {
			finalLines = this.compositeOverlays(finalLines, state.width, state.height);
		}
		const totalLines = finalLines.length;
		const finalCursorViewportTop = Math.max(0, totalLines - state.height);
		let cursorPos: { row: number; col: number } | null = null;
		for (let row = totalLines - 1; row >= finalCursorViewportTop; row--) {
			const line = finalLines[row]!;
			const markerIndex = line.indexOf(CURSOR_MARKER);
			if (markerIndex !== -1) {
				const beforeMarker = line.slice(0, markerIndex);
				const col = visibleWidth(beforeMarker);
				finalLines[row] = line.replaceAll(CURSOR_MARKER, "");
				cursorPos = { row, col };
				break;
			}
		}

		const output = new BoundedTerminalWriter((data) => this.writeTerminal(data));
		output.append("\x1b[?2026h");
		if (state.emittedLineCount === 0) {
			output.append(this.deleteKittyImages(this.previousKittyImageIds));
			output.append("\x1b[2J\x1b[H\x1b[3J");
		}
		this.emitLineRange(output, finalLines, state.emittedLineCount, totalLines, state.height, false);
		output.append("\x1b[?2026l");
		output.flush();

		this.cursorRow = Math.max(0, totalLines - 1);
		this.hardwareCursorRow = this.cursorRow;
		this.maxLinesRendered = totalLines;
		const bufferLength = Math.max(state.height, totalLines);
		this.previousViewportTop = Math.max(0, bufferLength - state.height);
		this.positionHardwareCursor(cursorPos, totalLines);

		this.processedChildSlices = state.processedSlices;
		this.previousLines = finalLines;
		this.previousKittyImageIds = this.hasOverlayEntries
			? this.collectKittyImageIds(this.previousLines)
			: this.collectKittyImageIdsFromSlices();
		this.previousCursorMarkerRow = cursorPos ? cursorPos.row : -1;
		this.previousHadOverlays = this.hasOverlayEntries;
		this.previousWidth = state.width;
		this.previousHeight = state.height;

		this.resizeReplayState = undefined;
		this.pendingResizeWidth = undefined;
		return false;
	}

	private scheduleResizeCatchup(targetWidth: number): void {
		if (this.stopped || this.resizeCatchupTimer || this.pendingResizeWidth !== targetWidth) {
			return;
		}
		this.resizeCatchupTimer = setTimeout(() => {
			this.resizeCatchupTimer = undefined;
			if (this.stopped || this.pendingResizeWidth !== targetWidth || this.terminal.columns !== targetWidth) {
				return;
			}
			if (!this.resizeReplayState) {
				const step = this.renderPendingWidthStep(targetWidth, TuiMainScreen.RESIZE_CATCHUP_BATCH_SIZE);
				if (step.hasPending) {
					this.scheduleResizeCatchup(targetWidth);
					return;
				}
			}
			if (this.runResizeReplayStep(targetWidth)) {
				this.scheduleResizeCatchup(targetWidth);
			}
		}, 0);
	}

	captureRenderState(): TuiMainScreenRenderState {
		return {
			previousLines: [...this.previousLines],
			previousWidth: this.previousWidth,
			previousHeight: this.previousHeight,
			cursorRow: this.cursorRow,
			hardwareCursorRow: this.hardwareCursorRow,
			maxLinesRendered: this.maxLinesRendered,
			previousViewportTop: this.previousViewportTop,
		};
	}

	restoreRenderState(state: TuiMainScreenRenderState): void {
		this.cancelResizeCatchup();
		this.previousLines = state.previousLines.map((line) => (isImageLine(line) ? REDRAW_LINE : line));
		this.previousKittyImageIds = new Set();
		this.processedChildSlices = [];
		this.previousCursorMarkerRow = -1;
		this.previousHadOverlays = false;
		this.previousWidth = state.previousWidth;
		this.previousHeight = state.previousHeight;
		this.cursorRow = state.cursorRow;
		this.hardwareCursorRow = state.hardwareCursorRow;
		this.maxLinesRendered = state.maxLinesRendered;
		this.previousViewportTop = state.previousViewportTop;
	}

	protected override resetRenderState(): void {
		this.cancelResizeCatchup();
		this.previousLines = [];
		this.processedChildSlices = [];
		this.previousCursorMarkerRow = -1;
		this.previousHadOverlays = false;
		this.previousWidth = -1;
		this.previousHeight = -1;
		this.cursorRow = 0;
		this.hardwareCursorRow = 0;
		this.maxLinesRendered = 0;
		this.previousViewportTop = 0;
	}

	protected override beforeTerminalStop(options: TuiStopOptions): void {
		this.cancelResizeCatchup();
		if (options.preserveScreen || this.previousLines.length === 0) return;
		this.terminal.write(" ");
		const targetRow = this.previousLines.length;
		const lineDiff = targetRow - this.hardwareCursorRow;
		if (lineDiff > 0) this.terminal.write(`\x1b[${lineDiff}B`);
		else if (lineDiff < 0) this.terminal.write(`\x1b[${-lineDiff}A`);
		this.terminal.write("\r\n");
	}

	private collectKittyImageIds(lines: string[]): Set<number> {
		const ids = new Set<number>();
		for (const line of lines) {
			for (const id of extractKittyImageIds(line)) {
				ids.add(id);
			}
		}
		return ids;
	}

	private deleteKittyImages(ids: Iterable<number>): string {
		let buffer = "";
		for (const id of ids) {
			buffer += deleteKittyImage(id);
		}
		return buffer;
	}

	protected stripOsc133Lines(lines: readonly string[]): string[] {
		return lines.map((line) => line.replace(OSC133_ZONE_PREFIX, ""));
	}

	protected findChangedLineRange(
		startIndex: number,
		totalLines: number,
		getNewLine: (index: number) => string,
	): { firstChanged: number; lastChanged: number } {
		let firstChanged = -1;
		let lastChanged = -1;
		const maxLines = Math.max(totalLines, this.previousLines.length);
		for (let i = startIndex; i < maxLines; i++) {
			// A missing row differs from an empty row: removal still clears it and commits the shorter frame.
			const oldLine = this.previousLines[i];
			const newLine = i < totalLines ? getNewLine(i) : undefined;

			if (oldLine !== newLine) {
				if (firstChanged === -1) {
					firstChanged = i;
				}
				lastChanged = i;
			}
		}
		return { firstChanged, lastChanged };
	}

	private collectKittyImageIdsFromSlices(): Set<number> {
		const ids = new Set<number>();
		for (const slice of this.processedChildSlices) {
			for (const id of slice.kittyImageIds) {
				ids.add(id);
			}
		}
		return ids;
	}

	private getKittyImageReservedRowsFromGetter(
		getLine: (index: number) => string | undefined,
		length: number,
		index: number,
		maxIndex = length - 1,
	): number {
		const rows = extractKittyImageRows(getLine(index) ?? "");
		if (rows <= 1) return 1;

		const maxRows = Math.min(rows, maxIndex - index + 1, length - index);
		let reservedRows = 1;
		while (reservedRows < maxRows) {
			const line = getLine(index + reservedRows) ?? "";
			if (isImageLine(line) || visibleWidth(line) > 0) break;
			reservedRows++;
		}
		return reservedRows;
	}

	private expandChangedRangeForKittyImages(
		firstChanged: number,
		lastChanged: number,
		getNewLine: (index: number) => string,
		newLineCount: number,
		height: number,
	): { firstChanged: number; lastChanged: number } {
		let expandedFirstChanged = firstChanged;
		let expandedLastChanged = lastChanged;
		// Only an image block that can still be on screen matters to the diff. Scanning the whole
		// transcript for image headers was a per-frame cost proportional to its age.
		const windowStart = Math.max(0, firstChanged - height);
		const expandForLines = (getLine: (index: number) => string | undefined, length: number): void => {
			const end = Math.min(length - 1, lastChanged + height);
			for (let i = windowStart; i <= end; i++) {
				const line = getLine(i);
				if (line === undefined || extractKittyImageIds(line).length === 0) continue;
				const blockEnd = i + this.getKittyImageReservedRowsFromGetter(getLine, length, i) - 1;
				if (i >= firstChanged || (i <= lastChanged && blockEnd >= firstChanged)) {
					expandedFirstChanged = Math.min(expandedFirstChanged, i);
					expandedLastChanged = Math.max(expandedLastChanged, blockEnd);
				}
			}
		};

		expandForLines((i) => this.previousLines[i], this.previousLines.length);
		expandForLines((i) => (i < newLineCount ? getNewLine(i) : undefined), newLineCount);
		return { firstChanged: expandedFirstChanged, lastChanged: expandedLastChanged };
	}

	private deleteChangedKittyImages(firstChanged: number, lastChanged: number): string {
		if (firstChanged < 0 || lastChanged < firstChanged) return "";

		const ids = new Set<number>();
		const maxLine = Math.min(lastChanged, this.previousLines.length - 1);
		for (let i = firstChanged; i <= maxLine; i++) {
			for (const id of extractKittyImageIds(this.previousLines[i] ?? "")) {
				ids.add(id);
			}
		}

		return this.deleteKittyImages(ids);
	}

	protected doRender(): void {
		if (this.stopped) return;
		const width = this.terminal.columns;
		const height = this.terminal.rows;
		const widthChanged = this.previousWidth !== 0 && this.previousWidth !== width;
		const heightChanged = this.previousHeight !== 0 && this.previousHeight !== height;
		const previousBufferLength = this.previousHeight > 0 ? this.previousViewportTop + this.previousHeight : height;
		let prevViewportTop = heightChanged ? Math.max(0, previousBufferLength - height) : this.previousViewportTop;
		let viewportTop = prevViewportTop;
		let hardwareCursorRow = this.hardwareCursorRow;
		const computeLineDiff = (targetRow: number): number => {
			const currentScreenRow = hardwareCursorRow - prevViewportTop;
			const targetScreenRow = targetRow - viewportTop;
			return targetScreenRow - currentScreenRow;
		};

		// Render all components to get per-child slices without flattening unchanged prefixes.
		// Resolve fake cursors before compositing so overlays and line slicing see plain SGR codes.
		// Drop OSC 133 markers: the terminal reads 133;A as a new shell prompt, which ends program status (OSC 7501).
		let rawSlices: readonly Pick<ContainerChildRender, "lines">[];
		let viewportTailOnly = false;
		let forceViewportFullRender = false;
		const viewportHeight = Math.max(1, height);
		if (widthChanged) {
			this.cancelResizeCatchup();
			const tail = this.renderTailSlices(width, viewportHeight);
			rawSlices = tail.slices;
			if (tail.hasPending || countSliceLines(rawSlices) > viewportHeight) {
				viewportTailOnly = true;
				this.pendingResizeWidth = width;
				this.scheduleResizeCatchup(width);
			}
		} else if (this.pendingResizeWidth === width) {
			if (this.resizeReplayState !== undefined) {
				this.resizeReplayState = undefined;
				forceViewportFullRender = true;
			}
			const tail = this.renderTailSlices(width, viewportHeight);
			rawSlices = tail.slices;
			if (tail.hasPending || forceViewportFullRender || countSliceLines(rawSlices) > viewportHeight) {
				viewportTailOnly = true;
				this.scheduleResizeCatchup(width);
			} else {
				this.cancelResizeCatchup();
			}
		} else {
			if (this.pendingResizeWidth !== undefined) {
				this.cancelResizeCatchup();
			}
			rawSlices =
				this.render === TuiBase.prototype.render ? this.renderChildSlices(width) : [{ lines: this.render(width) }];
		}

		if (viewportTailOnly) {
			rawSlices = [{ lines: extractTailLines(rawSlices, viewportHeight) }];
		}

		const showHardwareCursor = this.getShowHardwareCursor();
		const prevSlices = this.processedChildSlices;
		const nextSlices: ProcessedChildSlice[] = new Array(rawSlices.length);
		let unchangedLeadingLines = 0;
		let prefixIntact = true;
		let totalLines = 0;
		for (let i = 0; i < rawSlices.length; i++) {
			const rawLines = rawSlices[i]!.lines;
			const cached = i < prevSlices.length ? prevSlices[i] : undefined;
			if (cached !== undefined && cached.rawLines === rawLines && cached.showHardwareCursor === showHardwareCursor) {
				nextSlices[i] = cached;
				if (prefixIntact) {
					unchangedLeadingLines += cached.processedLines.length;
				}
				totalLines += cached.processedLines.length;
			} else {
				prefixIntact = false;
				const processedLines = this.resolveFakeCursors(this.stripOsc133Lines(rawLines));
				const kittyImageIds: number[] = [];
				for (const line of processedLines) {
					for (const id of extractKittyImageIds(line)) {
						kittyImageIds.push(id);
					}
				}
				nextSlices[i] = { rawLines, processedLines, showHardwareCursor, kittyImageIds };
				totalLines += processedLines.length;
			}
		}
		this.processedChildSlices = nextSlices;

		const canReusePrefix =
			this.previousLines.length > 0 &&
			!widthChanged &&
			!(heightChanged && !isTermuxSession()) &&
			this.previousWidth === width &&
			!this.hasOverlayEntries &&
			!this.previousHadOverlays;
		let prefixLines = canReusePrefix ? Math.min(unchangedLeadingLines, this.previousLines.length) : 0;
		if (prefixLines > 0 && this.previousCursorMarkerRow !== -1 && this.previousCursorMarkerRow < prefixLines) {
			prefixLines = this.previousCursorMarkerRow;
		}

		const buildTailLines = (fromLine: number): string[] => {
			const out: string[] = new Array(Math.max(0, totalLines - fromLine));
			let outIdx = 0;
			let offset = 0;
			for (let i = 0; i < nextSlices.length; i++) {
				const lines = nextSlices[i]!.processedLines;
				const sliceEnd = offset + lines.length;
				if (sliceEnd > fromLine) {
					const startInSlice = Math.max(0, fromLine - offset);
					for (let j = startInSlice; j < lines.length; j++) {
						out[outIdx++] = lines[j]!;
					}
				}
				offset = sliceEnd;
			}
			return out;
		};

		let tailLines = buildTailLines(prefixLines);

		// Composite overlays into the rendered lines (before differential compare)
		if (this.hasOverlayEntries) {
			tailLines = this.compositeOverlays(tailLines, width, height);
			totalLines = tailLines.length;
		}

		// Extract cursor position before output encoding (marker must be found first).
		let cursorPos: { row: number; col: number } | null = null;
		const cursorViewportTop = Math.max(0, totalLines - height);
		for (let row = totalLines - 1; row >= cursorViewportTop; row--) {
			const line = row >= prefixLines ? tailLines[row - prefixLines]! : this.previousLines[row]!;
			const markerIndex = line.indexOf(CURSOR_MARKER);
			if (markerIndex !== -1) {
				const beforeMarker = line.slice(0, markerIndex);
				const col = visibleWidth(beforeMarker);
				if (row < prefixLines) {
					const expandedPrefix = this.previousLines.slice(row, prefixLines);
					tailLines = [...expandedPrefix, ...tailLines];
					prefixLines = row;
				}
				tailLines[row - prefixLines] = line.replaceAll(CURSOR_MARKER, "");
				cursorPos = { row, col };
				break;
			}
		}
		const nextCursorMarkerRow = cursorPos ? cursorPos.row : -1;

		const getNewLine = (index: number): string =>
			index < prefixLines ? this.previousLines[index]! : tailLines[index - prefixLines]!;

		const materializeNewLines = (): string[] => {
			if (prefixLines === 0) return tailLines;
			const full = new Array<string>(totalLines);
			for (let i = 0; i < prefixLines; i++) {
				full[i] = this.previousLines[i]!;
			}
			for (let i = 0; i < tailLines.length; i++) {
				full[prefixLines + i] = tailLines[i]!;
			}
			return full;
		};

		const commitRenderedState = (newLines?: string[]): void => {
			if (newLines !== undefined) {
				this.previousLines = newLines;
			} else {
				this.previousLines.length = totalLines;
				for (let i = 0; i < tailLines.length; i++) {
					this.previousLines[prefixLines + i] = tailLines[i]!;
				}
			}
			this.previousKittyImageIds = this.hasOverlayEntries
				? this.collectKittyImageIds(this.previousLines)
				: this.collectKittyImageIdsFromSlices();
			this.previousCursorMarkerRow = nextCursorMarkerRow;
			this.previousHadOverlays = this.hasOverlayEntries;
			this.previousWidth = width;
			this.previousHeight = height;
		};

		// Helper to clear scrollback and viewport and render all new lines
		const fullRender = (clear: boolean): void => {
			const newLines = materializeNewLines();
			this.fullRedrawCount += 1;
			const output = new BoundedTerminalWriter((data) => this.writeTerminal(data));
			output.append("\x1b[?2026h"); // Begin synchronized output
			if (clear) {
				output.append(this.deleteKittyImages(this.previousKittyImageIds));
				output.append("\x1b[2J\x1b[H\x1b[3J"); // Clear screen, home, then clear scrollback
			}
			this.emitLineRange(output, newLines, 0, newLines.length, height, false);
			output.append("\x1b[?2026l"); // End synchronized output
			output.flush();
			this.cursorRow = Math.max(0, newLines.length - 1);
			this.hardwareCursorRow = this.cursorRow;
			// Reset max lines when clearing, otherwise track growth
			if (clear) {
				this.maxLinesRendered = newLines.length;
			} else {
				this.maxLinesRendered = Math.max(this.maxLinesRendered, newLines.length);
			}
			const bufferLength = Math.max(height, newLines.length);
			this.previousViewportTop = Math.max(0, bufferLength - height);
			this.positionHardwareCursor(cursorPos, newLines.length);
			commitRenderedState(newLines);
		};

		const redrawLogDirectory = process.env.PI_TUI_DEBUG_REDRAW === "1" ? this.logDirectory : undefined;
		const logRedraw = (reason: string): void => {
			if (redrawLogDirectory === undefined) return;
			const logPath = path.join(redrawLogDirectory, "pi-tui-debug.log");
			const msg = `[${new Date().toISOString()}] fullRender: ${reason} (prev=${this.previousLines.length}, new=${totalLines}, height=${height})\n`;
			fs.mkdirSync(path.dirname(logPath), { recursive: true });
			fs.appendFileSync(logPath, msg);
		};

		// First render - just output everything without clearing (assumes clean screen)
		if (this.previousLines.length === 0 && !widthChanged && !heightChanged) {
			logRedraw("first render");
			fullRender(false);
			return;
		}

		// Width changes always need a full re-render because wrapping changes.
		if (widthChanged) {
			logRedraw(`terminal width changed (${this.previousWidth} -> ${width})`);
			fullRender(true);
			return;
		}

		if (forceViewportFullRender) {
			logRedraw("resize replay interrupted");
			fullRender(true);
			return;
		}

		// Height changes normally need a full re-render to keep the visible viewport aligned,
		// but Termux changes height when the software keyboard shows or hides.
		// In that environment, a full redraw causes the entire history to replay on every toggle.
		if (heightChanged && !isTermuxSession()) {
			logRedraw(`terminal height changed (${this.previousHeight} -> ${height})`);
			fullRender(true);
			return;
		}

		// Content shrunk below the working area and no overlays - re-render to clear empty rows
		// (overlays need the padding, so only do this when no overlays are active)
		// Configurable via setClearOnShrink()
		if (this.getClearOnShrink() && totalLines < this.maxLinesRendered && !this.hasOverlayEntries) {
			logRedraw(`clearOnShrink (maxLinesRendered=${this.maxLinesRendered})`);
			fullRender(true);
			return;
		}

		// Find first and last changed lines (skipping unchanged leading children)
		let { firstChanged, lastChanged } = this.findChangedLineRange(prefixLines, totalLines, getNewLine);
		const appendedLines = totalLines > this.previousLines.length;
		if (appendedLines) {
			if (firstChanged === -1) {
				firstChanged = this.previousLines.length;
			}
			lastChanged = totalLines - 1;
		}
		if (firstChanged !== -1) {
			const expandedRange = this.expandChangedRangeForKittyImages(
				firstChanged,
				lastChanged,
				getNewLine,
				totalLines,
				height,
			);
			firstChanged = expandedRange.firstChanged;
			lastChanged = expandedRange.lastChanged;
		}
		const appendStart = appendedLines && firstChanged === this.previousLines.length && firstChanged > 0;

		// No changes - but still need to update hardware cursor position if it moved
		if (firstChanged === -1) {
			this.positionHardwareCursor(cursorPos, totalLines);
			this.previousViewportTop = prevViewportTop;
			this.previousHeight = height;
			return;
		}

		// All changes are in deleted lines (nothing to render, just clear)
		if (firstChanged >= totalLines) {
			if (this.previousLines.length > totalLines) {
				const output = new BoundedTerminalWriter((data) => this.writeTerminal(data));
				output.append("\x1b[?2026h");
				output.append(this.deleteChangedKittyImages(firstChanged, lastChanged));
				// Move to end of new content (clamp to 0 for empty content)
				const targetRow = Math.max(0, totalLines - 1);
				if (targetRow < prevViewportTop) {
					logRedraw(`deleted lines moved viewport up (${targetRow} < ${prevViewportTop})`);
					fullRender(true);
					return;
				}
				const lineDiff = computeLineDiff(targetRow);
				if (lineDiff > 0) output.append(`\x1b[${lineDiff}B`);
				else if (lineDiff < 0) output.append(`\x1b[${-lineDiff}A`);
				output.append("\r");
				// Clear extra lines without scrolling
				const extraLines = this.previousLines.length - totalLines;
				if (extraLines > height) {
					logRedraw(`extraLines > height (${extraLines} > ${height})`);
					fullRender(true);
					return;
				}
				const clearStartOffset = totalLines === 0 ? 0 : 1;
				if (extraLines > 0 && clearStartOffset > 0) {
					output.append(`\x1b[${clearStartOffset}B`);
				}
				for (let i = 0; i < extraLines; i++) {
					output.append("\r\x1b[2K");
					if (i < extraLines - 1) output.append("\x1b[1B");
				}
				const moveBack = Math.max(0, extraLines - 1 + clearStartOffset);
				if (moveBack > 0) {
					output.append(`\x1b[${moveBack}A`);
				}
				output.append("\x1b[?2026l");
				output.flush();
				this.cursorRow = targetRow;
				this.hardwareCursorRow = targetRow;
			}
			this.positionHardwareCursor(cursorPos, totalLines);
			this.previousViewportTop = prevViewportTop;
			commitRenderedState();
			return;
		}

		// Differential rendering can only touch what was actually visible.
		// If the first changed line is above the previous viewport, we need a full redraw.
		if (firstChanged < prevViewportTop) {
			logRedraw(`firstChanged < viewportTop (${firstChanged} < ${prevViewportTop})`);
			fullRender(true);
			return;
		}

		// Render from first changed line to end
		// Keep updates wrapped in synchronized output while writing bounded chunks.
		const output = new BoundedTerminalWriter((data) => this.writeTerminal(data));
		output.append("\x1b[?2026h"); // Begin synchronized output
		output.append(this.deleteChangedKittyImages(firstChanged, lastChanged));
		const prevViewportBottom = prevViewportTop + height - 1;
		const moveTargetRow = appendStart ? firstChanged - 1 : firstChanged;
		if (moveTargetRow > prevViewportBottom) {
			const currentScreenRow = Math.max(0, Math.min(height - 1, hardwareCursorRow - prevViewportTop));
			const moveToBottom = height - 1 - currentScreenRow;
			if (moveToBottom > 0) {
				output.append(`\x1b[${moveToBottom}B`);
			}
			const scroll = moveTargetRow - prevViewportBottom;
			output.append("\r\n".repeat(scroll));
			prevViewportTop += scroll;
			viewportTop += scroll;
			hardwareCursorRow = moveTargetRow;
		}

		// Move cursor to first changed line (use hardwareCursorRow for actual position)
		const lineDiff = computeLineDiff(moveTargetRow);
		if (lineDiff > 0) {
			output.append(`\x1b[${lineDiff}B`); // Move down
		} else if (lineDiff < 0) {
			output.append(`\x1b[${-lineDiff}A`); // Move up
		}

		output.append(appendStart ? "\r\n" : "\r"); // Move to column 0

		// Only render changed lines (firstChanged to lastChanged), not all lines to end
		// This reduces flicker when only a single line changes (e.g., spinner animation)
		const renderEnd = Math.min(lastChanged, totalLines - 1);
		for (let i = firstChanged; i <= renderEnd; i++) {
			if (i > firstChanged) output.append("\r\n");
			const line = getNewLine(i);
			const isImage = isImageLine(line);
			const rendered = isImage ? line : this.outputLine(line);
			const imageReservedRows = isImage
				? this.getKittyImageReservedRowsFromGetter(getNewLine, totalLines, i, renderEnd)
				: 1;
			if (imageReservedRows > 1) {
				// Pre-clearing may scroll the screen when the image is appended at the bottom, like any appended line.
				// Moving back up to the image's first row only fails when the image is taller than the screen.
				if (imageReservedRows > height) {
					logRedraw(`kitty image taller than screen (${imageReservedRows} > ${height})`);
					fullRender(true);
					return;
				}

				output.append("\x1b[2K");
				for (let row = 1; row < imageReservedRows; row++) {
					output.append("\r\n\x1b[2K");
				}
				output.append(`\x1b[${imageReservedRows - 1}A`);
				output.append(line);
				output.append(`\x1b[${imageReservedRows - 1}B`);
				i += imageReservedRows - 1;
				continue;
			}

			output.append("\x1b[2K"); // Clear current line
			if (!isImage && visibleWidth(rendered) > width) {
				// Log all lines to crash file for debugging
				const crashLogPath = path.join(this.logDirectory ?? os.tmpdir(), "pi-tui-crash.log");
				const crashData = [
					`Crash at ${new Date().toISOString()}`,
					`Terminal width: ${width}`,
					`Line ${i} visible width: ${visibleWidth(line)}`,
					"",
					"=== All rendered lines ===",
					...materializeNewLines().map((l, idx) => `[${idx}] (w=${visibleWidth(l)}) ${l}`),
					"",
				].join("\n");
				// A failed write (full or unwritable temp dir) must not hide the width error or skip `stop()`.
				let crashLogStatus = `Debug log written to: ${crashLogPath}`;
				try {
					fs.mkdirSync(path.dirname(crashLogPath), { recursive: true });
					fs.writeFileSync(crashLogPath, crashData);
				} catch (error) {
					crashLogStatus = `Could not write debug log to ${crashLogPath}: ${error instanceof Error ? error.message : String(error)}`;
				}

				// Clean up terminal state before throwing
				this.stop();

				const errorMsg = [
					`Rendered line ${i} exceeds terminal width (${visibleWidth(line)} > ${width}).`,
					"",
					"This is likely caused by a custom TUI component not truncating its output.",
					"Use visibleWidth() to measure and truncateToWidth() to truncate lines.",
					"",
					crashLogStatus,
				].join("\n");
				throw new Error(errorMsg);
			}
			output.append(rendered);
		}

		// Track where cursor ended up after rendering
		let finalCursorRow = renderEnd;

		// If we had more lines before, clear them and move cursor back
		if (this.previousLines.length > totalLines) {
			// Move to end of new content first if we stopped before it
			if (renderEnd < totalLines - 1) {
				const moveDown = totalLines - 1 - renderEnd;
				output.append(`\x1b[${moveDown}B`);
				finalCursorRow = totalLines - 1;
			}
			const extraLines = this.previousLines.length - totalLines;
			for (let i = totalLines; i < this.previousLines.length; i++) {
				output.append("\r\n\x1b[2K");
			}
			// Move cursor back to end of new content
			output.append(`\x1b[${extraLines}A`);
		}

		output.append("\x1b[?2026l"); // End synchronized output

		if (process.env.PI_TUI_DEBUG === "1") {
			const debugDir = "/tmp/tui";
			const newLines = materializeNewLines();
			fs.mkdirSync(debugDir, { recursive: true });
			const debugPath = path.join(debugDir, `render-${Date.now()}-${Math.random().toString(36).slice(2)}.log`);
			const debugData = [
				`firstChanged: ${firstChanged}`,
				`viewportTop: ${viewportTop}`,
				`cursorRow: ${this.cursorRow}`,
				`height: ${height}`,
				`lineDiff: ${lineDiff}`,
				`hardwareCursorRow: ${hardwareCursorRow}`,
				`renderEnd: ${renderEnd}`,
				`finalCursorRow: ${finalCursorRow}`,
				`cursorPos: ${JSON.stringify(cursorPos)}`,
				`newLines.length: ${newLines.length}`,
				`previousLines.length: ${this.previousLines.length}`,
				"",
				"=== newLines ===",
				JSON.stringify(newLines, null, 2),
				"",
				"=== previousLines ===",
				JSON.stringify(this.previousLines, null, 2),
				"",
				"=== buffer ===",
				`[${output.length} chars written in bounded chunks]`,
			].join("\n");
			fs.writeFileSync(debugPath, debugData);
		}

		output.flush();

		// Track cursor position for next render
		// cursorRow tracks end of content (for viewport calculation)
		// hardwareCursorRow tracks actual terminal cursor position (for movement)
		this.cursorRow = Math.max(0, totalLines - 1);
		this.hardwareCursorRow = finalCursorRow;
		// Track terminal's working area (grows but doesn't shrink unless cleared)
		this.maxLinesRendered = Math.max(this.maxLinesRendered, totalLines);
		this.previousViewportTop = Math.max(prevViewportTop, finalCursorRow - height + 1);

		// Position hardware cursor for IME
		this.positionHardwareCursor(cursorPos, totalLines);

		commitRenderedState();
	}

	/**
	 * Position the hardware cursor for IME candidate window.
	 * @param cursorPos The cursor position extracted from rendered output, or null
	 * @param totalLines Total number of rendered lines
	 */
	private positionHardwareCursor(cursorPos: { row: number; col: number } | null, totalLines: number): void {
		if (!cursorPos || totalLines <= 0) {
			this.terminal.hideCursor();
			return;
		}

		// Clamp cursor position to valid range
		const targetRow = Math.max(0, Math.min(cursorPos.row, totalLines - 1));
		const targetCol = Math.max(0, cursorPos.col);

		// Move cursor from current position to target
		const rowDelta = targetRow - this.hardwareCursorRow;
		let buffer = "";
		if (rowDelta > 0) {
			buffer += `\x1b[${rowDelta}B`; // Move down
		} else if (rowDelta < 0) {
			buffer += `\x1b[${-rowDelta}A`; // Move up
		}
		// Move to absolute column (1-indexed)
		buffer += `\x1b[${targetCol + 1}G`;

		if (buffer) {
			this.writeTerminal(buffer);
		}

		this.hardwareCursorRow = targetRow;
		if (this.getShowHardwareCursor()) {
			this.terminal.showCursor();
		} else {
			this.terminal.hideCursor();
		}
	}
}
