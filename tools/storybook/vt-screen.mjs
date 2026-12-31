// Minimal xterm screen model shared by the PTY capture tools: raw terminal bytes in,
// Frame (styled cell grid) out. Extracted from tools/native-tui-qa.mjs.
//
// Cell model: every grid cell carries `w` (display width). A wide glyph (w=2) is
// followed by a continuation cell (w=0, ch=""), so column indexes match the terminal.
// Colors are canonical lowercase "#rrggbb" (truecolor SGR 38;2 / 48;2 is converted).
// DEC private mode ?2026h/l (synchronized output) sets `synchronized` and bumps `syncEnds`
// when a batch closes; the model does not buffer output while synchronized.

import { graphemeWidth } from "./frame-to-svg.mjs";

const ANSI16 = [
	"#1f2335", "#f7768e", "#9ece6a", "#e0af68",
	"#7aa2f7", "#bb9af7", "#7dcfff", "#c0caf5",
	"#414868", "#f7768e", "#9ece6a", "#e0af68",
	"#7aa2f7", "#bb9af7", "#7dcfff", "#ffffff",
];

function ansi256ToHex(n) {
	if (n < 16) return ANSI16[n] || "#c0caf5";
	if (n >= 232) {
		const v = 8 + (n - 232) * 10;
		const h = v.toString(16).padStart(2, "0");
		return `#${h}${h}${h}`;
	}
	const idx = n - 16;
	const r = Math.floor(idx / 36);
	const g = Math.floor((idx % 36) / 6);
	const b = idx % 6;
	const vals = [0, 95, 135, 175, 215, 255];
	return `#${vals[r].toString(16).padStart(2, "0")}${vals[g].toString(16).padStart(2, "0")}${vals[b].toString(16).padStart(2, "0")}`;
}

function hexByte(n) {
	return Math.max(0, Math.min(255, n | 0)).toString(16).padStart(2, "0");
}

function rgbHex(r, g, b) {
	return `#${hexByte(r)}${hexByte(g)}${hexByte(b)}`;
}

export class VTScreen {
	constructor(cols, rows) {
		this.cols = cols;
		this.rows = rows;
		this.synchronized = false;
		this.syncEnds = 0;
		this.pending = "";
		this.reset();
	}

	reset() {
		this.cx = 0;
		this.cy = 0;
		this.savedCx = 0;
		this.savedCy = 0;
		this.scrollTop = 0;
		this.scrollBottom = this.rows - 1;
		this.autowrap = true;
		this.style = { fg: "", bg: "", bold: false, dim: false, italic: false, underline: false, inverse: false };
		this.grid = Array.from({ length: this.rows }, () => this._blankRow());
	}

	_blankCell(useBg = false) {
		return { ch: " ", w: 1, fg: "", bg: useBg ? this.style.bg : "", bold: false, dim: false, italic: false, underline: false, inverse: false };
	}

	_blankRow() {
		return Array.from({ length: this.cols }, () => this._blankCell());
	}

	_scrollUp(n = 1, top = this.scrollTop, bottom = this.scrollBottom) {
		for (let i = 0; i < n; i++) {
			this.grid.splice(top, 1);
			this.grid.splice(bottom, 0, this._blankRow());
		}
	}

	_scrollDown(n = 1, top = this.scrollTop, bottom = this.scrollBottom) {
		for (let i = 0; i < n; i++) {
			this.grid.splice(bottom, 1);
			this.grid.splice(top, 0, this._blankRow());
		}
	}

	/** Blanks the other half of a wide glyph when one of its two cells is overwritten. */
	_breakWidePair(col) {
		const row = this.grid[this.cy];
		const cell = row?.[col];
		if (!cell) return;
		if (cell.w === 0 && col > 0) row[col - 1] = this._blankCell();
		if (cell.w === 2 && col + 1 < this.cols) row[col + 1] = this._blankCell();
	}

	_putChar(ch) {
		let w = Math.min(2, graphemeWidth(ch));
		if (w === 0) {
			// Combining mark: attach to the previous cell (or its wide lead cell) instead of taking a column.
			let targetCol = this.cx - 1;
			if (targetCol > 0 && this.grid[this.cy]?.[targetCol]?.w === 0) {
				targetCol -= 1;
			}
			const prev = this.grid[this.cy]?.[targetCol];
			if (prev && prev.w !== 0) prev.ch += ch;
			return;
		}
		if (this.cols < 2) w = 1;
		if (this.cx + w > this.cols) {
			if (!this.autowrap) {
				this.cx = this.cols - w;
			} else {
				this.cx = 0;
				if (this.cy === this.scrollBottom) {
					this._scrollUp(1, this.scrollTop, this.scrollBottom);
				} else if (this.cy < this.rows - 1) {
					this.cy++;
				} else {
					this._scrollUp(1);
					this.cy = this.rows - 1;
				}
			}
		}
		if (this.cy >= 0 && this.cy < this.rows && this.cx >= 0 && this.cx + w <= this.cols) {
			this._breakWidePair(this.cx);
			if (w === 2) this._breakWidePair(this.cx + 1);
			const s = this.style;
			this.grid[this.cy][this.cx] = {
				ch,
				w,
				fg: s.fg,
				bg: s.bg,
				bold: s.bold,
				dim: s.dim,
				italic: s.italic,
				underline: s.underline,
				inverse: s.inverse,
			};
			if (w === 2) {
				this.grid[this.cy][this.cx + 1] = { ...this._blankCell(), ch: "", w: 0, fg: s.fg, bg: s.bg };
			}
		}
		this.cx += w;
	}

	_applySGR(params) {
		const nums = params === "" ? [0] : params.split(/[;:]/).map((x) => (x === "" ? 0 : Number.parseInt(x, 10)));
		for (let i = 0; i < nums.length; i++) {
			const n = nums[i];
			if (n === 0) {
				this.style = { fg: "", bg: "", bold: false, dim: false, italic: false, underline: false, inverse: false };
			} else if (n === 1) this.style.bold = true;
			else if (n === 2) this.style.dim = true;
			else if (n === 3) this.style.italic = true;
			else if (n === 4) this.style.underline = true;
			else if (n === 7) this.style.inverse = true;
			else if (n === 27) this.style.inverse = false;
			else if (n === 22) {
				this.style.bold = false;
				this.style.dim = false;
			} else if (n === 23) this.style.italic = false;
			else if (n === 24) this.style.underline = false;
			else if (n === 39) this.style.fg = "";
			else if (n === 49) this.style.bg = "";
			else if (n === 38 && nums[i + 1] === 2 && i + 4 < nums.length) {
				this.style.fg = rgbHex(nums[i + 2], nums[i + 3], nums[i + 4]);
				i += 4;
			} else if (n === 48 && nums[i + 1] === 2 && i + 4 < nums.length) {
				this.style.bg = rgbHex(nums[i + 2], nums[i + 3], nums[i + 4]);
				i += 4;
			} else if (n === 38 && nums[i + 1] === 5 && i + 2 < nums.length) {
				this.style.fg = ansi256ToHex(nums[i + 2]);
				i += 2;
			} else if (n === 48 && nums[i + 1] === 5 && i + 2 < nums.length) {
				this.style.bg = ansi256ToHex(nums[i + 2]);
				i += 2;
			} else if (n >= 30 && n <= 37) {
				this.style.fg = ANSI16[n - 30];
			} else if (n >= 90 && n <= 97) {
				this.style.fg = ANSI16[n - 90 + 8];
			} else if (n >= 40 && n <= 47) {
				this.style.bg = ANSI16[n - 40];
			} else if (n >= 100 && n <= 107) {
				this.style.bg = ANSI16[n - 100 + 8];
			}
		}
	}

	_applyCSI(params, cmd) {
		const prefix = params[0];
		const isPrivate = prefix === "?" || prefix === "=" || prefix === ">" || prefix === "<";
		const clean = isPrivate ? params.slice(1) : params;
		const p = clean === "" ? [] : clean.split(";").map((x) => (x === "" ? 0 : Number.parseInt(x, 10)));
		const p0 = p[0] || 0;

		if (isPrivate) {
			if (prefix === "?" && (cmd === "h" || cmd === "l")) {
				for (const mode of p) {
					if (mode === 1049 || mode === 1047 || mode === 47) {
						this.reset();
					} else if (mode === 7) {
						this.autowrap = cmd === "h";
					} else if (mode === 2026) {
						this.synchronized = cmd === "h";
						if (cmd === "l") this.syncEnds++;
					}
				}
			}
			return;
		}

		switch (cmd) {
			case "m":
				this._applySGR(clean);
				break;
			case "H":
			case "f": {
				const r = (p[0] || 1) - 1;
				const c = (p[1] || 1) - 1;
				this.cy = Math.max(0, Math.min(this.rows - 1, r));
				this.cx = Math.max(0, Math.min(this.cols - 1, c));
				break;
			}
			case "A":
				this.cy = Math.max(0, this.cy - (p0 || 1));
				break;
			case "B":
				this.cy = Math.min(this.rows - 1, this.cy + (p0 || 1));
				break;
			case "C":
				this.cx = Math.min(this.cols - 1, this.cx + (p0 || 1));
				break;
			case "D":
				this.cx = Math.max(0, this.cx - (p0 || 1));
				break;
			case "G":
			case "`":
				this.cx = Math.max(0, Math.min(this.cols - 1, (p0 || 1) - 1));
				break;
			case "d":
				this.cy = Math.max(0, Math.min(this.rows - 1, (p0 || 1) - 1));
				break;
			case "E":
				this.cy = Math.min(this.rows - 1, this.cy + (p0 || 1));
				this.cx = 0;
				break;
			case "F":
				this.cy = Math.max(0, this.cy - (p0 || 1));
				this.cx = 0;
				break;
			case "J": {
				if (p0 === 2 || p0 === 3) {
					this.grid = Array.from({ length: this.rows }, () => this._blankRow());
				} else if (p0 === 0) {
					for (let c = this.cx; c < this.cols; c++) {
						this._breakWidePair(c);
						this.grid[this.cy][c] = this._blankCell(true);
					}
					for (let r = this.cy + 1; r < this.rows; r++) this.grid[r] = this._blankRow();
				} else if (p0 === 1) {
					for (let r = 0; r < this.cy; r++) this.grid[r] = this._blankRow();
					for (let c = 0; c <= this.cx && c < this.cols; c++) {
						this._breakWidePair(c);
						this.grid[this.cy][c] = this._blankCell(true);
					}
				}
				break;
			}
			case "K": {
				if (p0 === 0) {
					for (let c = this.cx; c < this.cols; c++) {
						this._breakWidePair(c);
						this.grid[this.cy][c] = this._blankCell(true);
					}
				} else if (p0 === 1) {
					for (let c = 0; c <= this.cx && c < this.cols; c++) {
						this._breakWidePair(c);
						this.grid[this.cy][c] = this._blankCell(true);
					}
				} else if (p0 === 2) {
					for (let c = 0; c < this.cols; c++) {
						this._breakWidePair(c);
						this.grid[this.cy][c] = this._blankCell(true);
					}
				}
				break;
			}
			case "X": {
				const n = p0 || 1;
				for (let c = this.cx; c < Math.min(this.cols, this.cx + n); c++) {
					this._breakWidePair(c);
					this.grid[this.cy][c] = this._blankCell(true);
				}
				break;
			}
			case "L": {
				const n = p0 || 1;
				if (this.cy >= this.scrollTop && this.cy <= this.scrollBottom) {
					this._scrollDown(n, this.cy, this.scrollBottom);
				}
				break;
			}
			case "M": {
				const n = p0 || 1;
				if (this.cy >= this.scrollTop && this.cy <= this.scrollBottom) {
					this._scrollUp(n, this.cy, this.scrollBottom);
				}
				break;
			}
			case "S":
				this._scrollUp(p0 || 1);
				break;
			case "T":
				this._scrollDown(p0 || 1);
				break;
			case "r": {
				const top = (p[0] || 1) - 1;
				const bot = (p[1] || this.rows) - 1;
				this.scrollTop = Math.max(0, Math.min(this.rows - 1, top));
				this.scrollBottom = Math.max(this.scrollTop, Math.min(this.rows - 1, bot));
				this.cx = 0;
				this.cy = 0;
				break;
			}
			case "P": {
				const n = p0 || 1;
				const row = this.grid[this.cy];
				this._breakWidePair(this.cx);
				if (this.cx + n - 1 < this.cols) this._breakWidePair(this.cx + n - 1);
				row.splice(this.cx, n);
				while (row.length < this.cols) row.push(this._blankCell());
				break;
			}
			case "@": {
				const n = p0 || 1;
				const row = this.grid[this.cy];
				this._breakWidePair(this.cx);
				for (let k = 0; k < n; k++) row.splice(this.cx, 0, this._blankCell());
				row.length = this.cols;
				break;
			}
			case "I": {
				const n = p0 || 1;
				for (let k = 0; k < n; k++) this.cx = Math.min(this.cols - 1, (Math.floor(this.cx / 8) + 1) * 8);
				break;
			}
			case "Z": {
				const n = p0 || 1;
				for (let k = 0; k < n; k++) this.cx = Math.max(0, (Math.ceil(this.cx / 8) - 1) * 8);
				break;
			}
			case "b": {
				const n = p0 || 1;
				let prevCol = this.cx - 1;
				if (prevCol > 0 && this.grid[this.cy][prevCol]?.w === 0) prevCol -= 1;
				const prev = prevCol >= 0 ? this.grid[this.cy][prevCol]?.ch || " " : " ";
				for (let k = 0; k < n; k++) this._putChar(prev);
				break;
			}
			case "s":
				this.savedCx = this.cx;
				this.savedCy = this.cy;
				break;
			case "u":
				this.cx = this.savedCx;
				this.cy = this.savedCy;
				break;
		}
	}

	/**
	 * Applies terminal output. An escape sequence cut off at the end of `chunk` is kept and finished by
	 * the next call, because a PTY read can end anywhere.
	 */
	feed(chunk) {
		const str = this.pending + chunk;
		this.pending = "";
		for (let i = 0; i < str.length; ) {
			const code = str.codePointAt(i);
			const ch = String.fromCodePoint(code);
			const step = ch.length;

			if (ch === "\x1b") {
				const next = str[i + 1];
				if (next === undefined) {
					this.pending = str.slice(i);
					return;
				}
				if (next === "[") {
					let j = i + 2;
					while (j < str.length && (str.charCodeAt(j) < 0x40 || str.charCodeAt(j) > 0x7e)) j++;
					if (j < str.length) {
						this._applyCSI(str.slice(i + 2, j), str[j]);
						i = j + 1;
						continue;
					}
					this.pending = str.slice(i);
					return;
				} else if (next === "(" || next === ")" || next === "*" || next === "+" || next === "-" || next === "." || next === "/") {
					if (i + 2 >= str.length) {
						this.pending = str.slice(i);
						return;
					}
					i += 3;
					continue;
				} else if (next === "]") {
					let j = i + 2;
					let closed = false;
					while (j < str.length) {
						if (str[j] === "\x07") {
							j++;
							closed = true;
							break;
						}
						if (str[j] === "\x1b" && str[j + 1] === "\\") {
							j += 2;
							closed = true;
							break;
						}
						j++;
					}
					if (!closed) {
						this.pending = str.slice(i);
						return;
					}
					i = j;
					continue;
				} else if (next === "M") {
					if (this.cy === this.scrollTop) {
						this._scrollDown(1, this.scrollTop, this.scrollBottom);
					} else if (this.cy > 0) {
						this.cy--;
					}
					i += 2;
					continue;
				} else if (next) {
					i += 2;
					continue;
				}
			}

			if (ch === "\r") {
				this.cx = 0;
			} else if (ch === "\n") {
				if (this.cy === this.scrollBottom) {
					this._scrollUp(1, this.scrollTop, this.scrollBottom);
				} else if (this.cy < this.rows - 1) {
					this.cy++;
				} else {
					this._scrollUp(1);
					this.cy = this.rows - 1;
				}
			} else if (ch === "\b") {
				this.cx = Math.max(0, this.cx - 1);
			} else if (ch === "\t") {
				this.cx = Math.min(this.cols - 1, (Math.floor(this.cx / 8) + 1) * 8);
			} else if (code >= 0x20) {
				this._putChar(ch);
			}
			i += step;
		}
	}

	toText() {
		return this.grid
			.map((row) => row.filter((c) => c.w !== 0).map((c) => c.ch).join("").replace(/\s+$/, ""))
			.join("\n");
	}

	toFrame(id, title) {
		return {
			id,
			title,
			surface: "native-tui",
			width: this.cols,
			height: this.rows,
			rows: this.grid.map((row) => ({
				cells: row.map((c) => ({
					ch: c.ch,
					w: c.w === 1 ? undefined : c.w,
					fg: c.fg || undefined,
					bg: c.bg || undefined,
					bold: c.bold || undefined,
					dim: c.dim || undefined,
					italic: c.italic || undefined,
					underline: c.underline || undefined,
					inverse: c.inverse || undefined,
				})),
			})),
		};
	}
}

