import type * as NativeFs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fs from "fs";
import { afterEach, expect, test, vi } from "vitest";
import { createCoreTelemetry } from "../../src/core/core-telemetry.ts";
import { SessionManager } from "../../src/core/session-manager.ts";

// Pre-mock individual native references are required: the spy factory mutates fs itself.
const nativeFs = await vi.hoisted(async () => {
	const { createRequire } = await import("node:module");
	const fs = createRequire(import.meta.url)("node:fs") as typeof NativeFs;
	const { closeSync, appendFileSync, openSync } = fs;
	if (vi.isMockFunction(closeSync) || vi.isMockFunction(appendFileSync) || vi.isMockFunction(openSync))
		throw new Error("Native fs capture is mocked");
	return { closeSync, appendFileSync, openSync };
});
vi.mock("fs", { spy: true });
expect(vi.isMockFunction(nativeFs.closeSync)).toBe(false);
expect(vi.isMockFunction(nativeFs.appendFileSync)).toBe(false);
expect(vi.isMockFunction(nativeFs.openSync)).toBe(false);
const temporary: string[] = [];
afterEach(() => {
	vi.resetAllMocks();
	vi.restoreAllMocks();
	vi.clearAllMocks();
	expect(typeof nativeFs.closeSync).toBe("function");
	expect(typeof nativeFs.appendFileSync).toBe("function");
	expect(vi.isMockFunction(nativeFs.closeSync)).toBe(false);
	expect(vi.isMockFunction(nativeFs.appendFileSync)).toBe(false);
	expect(typeof nativeFs.openSync).toBe("function");
	expect(vi.isMockFunction(nativeFs.openSync)).toBe(false);
	for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function manager(first = true) {
	const dir = mkdtempSync(join(tmpdir(), "pi-append-io-"));
	temporary.push(dir);
	const m = SessionManager.create(dir, dir);
	if (first) m.appendMessage({ role: "user", content: "ORIGINAL", timestamp: 1 });
	return m;
}
function graph(m: SessionManager) {
	return JSON.stringify({
		entries: m.getEntries(),
		leaf: m.getLeafId(),
		tree: m.getTree(),
		context: m.buildSessionContext(),
		name: m.getSessionName(),
	});
}

test.each(["prefix", "midrow", "midUTF8", "full"] as const)(
	"ordinary unknown %s write retains true bytes and primary error and blocks unsafe continuation",
	(cut) => {
		const m = manager(),
			file = m.getSessionFile()!,
			before = graph(m),
			bytes = fs.readFileSync(file);
		const complete = vi.fn();
		m.bufferCoreTelemetry({ window: 1 }, complete);
		const primary = new Error(`primary-${cut}`);
		let written = Buffer.alloc(0);
		const append = vi.spyOn(fs, "appendFileSync").mockImplementationOnce((path, data) => {
			const all = Buffer.from(String(data));
			const end =
				cut === "prefix"
					? all.indexOf(10) + 1
					: cut === "midrow"
						? all.indexOf(Buffer.from("candidate")) + 3
						: cut === "midUTF8"
							? all.indexOf(Buffer.from("😀")) + 1
							: all.length;
			written = all.subarray(0, end);
			const fd = typeof path === "number" ? path : fs.openSync(path, "a");
			try {
				fs.writeSync(fd, written);
			} finally {
				if (typeof path !== "number") fs.closeSync(fd);
			}
			throw primary;
		});
		let error: unknown;
		try {
			m.appendCustomEntry("candidate", { body: "😀 OPAQUE" });
		} catch (e) {
			error = e;
		}
		expect(error).toBe(primary);
		expect.soft(graph(m)).toBe(before);
		expect(complete.mock.calls).toEqual([["error"]]);
		expect(fs.readFileSync(file)).toEqual(Buffer.concat([bytes, written]));
		const after = fs.readFileSync(file);
		const calls = append.mock.calls.length;
		expect.soft(() => m.appendCustomEntry("unsafe-retry", {})).toThrow(/unknown persistence outcome/i);
		expect.soft(append.mock.calls.length).toBe(calls);
		expect.soft(fs.readFileSync(file)).toEqual(after);
		expect
			.soft(() =>
				m._persist({
					type: "custom",
					customType: "raw-bypass",
					id: "raw",
					parentId: m.getLeafId(),
					timestamp: "time",
				}),
			)
			.toThrow(/unknown persistence outcome/i);
		const alias = join(m.getSessionDir(), "alias.jsonl");
		fs.linkSync(file, alias);
		expect.soft(() => m.setSessionFile(alias)).toThrow(/unknown persistence outcome/i);
		expect.soft(() => m.setSessionFile(file)).toThrow(/unknown persistence outcome/i);
		m.newSession();
		const id = m.appendMessage({ role: "user", content: "DELIBERATE NEW SESSION", timestamp: 2 });
		expect(m.getLeafId()).toBe(id);
	},
);

test.each(["write", "close"] as const)(
	"first exclusive flush %s failure retains unknown created file without publishing candidate",
	(phase) => {
		const m = manager(false);
		m.appendThinkingLevelChange("high");
		const before = graph(m),
			primary = new Error(`first-${phase}`);
		const close = nativeFs.closeSync;
		if (phase === "write")
			vi.spyOn(fs, "writeFileSync").mockImplementationOnce((path, data) => {
				const fd = typeof path === "number" ? path : fs.openSync(path, "a");
				fs.writeSync(fd, String(data).slice(0, 9));
				if (typeof path !== "number") fs.closeSync(fd);
				throw primary;
			});
		else
			vi.spyOn(fs, "closeSync").mockImplementationOnce((fd) => {
				close(fd);
				throw primary;
			});
		let error: unknown;
		try {
			m.appendMessage({ role: "user", content: "FIRST CANDIDATE", timestamp: 1 });
		} catch (e) {
			error = e;
		}
		expect(error).toBe(primary);
		expect.soft(graph(m)).toBe(before);
		const file = m.getSessionFile()!;
		expect(fs.existsSync(file)).toBe(true);
		const bytes = fs.readFileSync(file);
		expect
			.soft(() => m.appendMessage({ role: "user", content: "UNSAFE", timestamp: 2 }))
			.toThrow(/unknown persistence outcome/i);
		expect.soft(fs.readFileSync(file)).toEqual(bytes);
	},
);

test("ordinary primary write fault is not replaced by secondary close fault; fd closes once", () => {
	const m = manager(),
		before = graph(m),
		primary = new Error("write primary"),
		secondary = new Error("close secondary");
	const realClose = nativeFs.closeSync;
	vi.spyOn(fs, "appendFileSync").mockImplementationOnce(() => {
		throw primary;
	});
	const close = vi
		.spyOn(fs, "closeSync")
		.mockClear()
		.mockImplementationOnce((fd) => {
			realClose(fd);
			throw secondary;
		});
	let error: unknown;
	try {
		m.appendCustomEntry("candidate", {});
	} catch (e) {
		error = e;
	}
	expect(error).toBe(primary);
	expect.soft(graph(m)).toBe(before);
	expect(close).toHaveBeenCalledTimes(1);
});

test.each([false, true])(
	"public call-through override throwing after IO retains old graph and blocks known aliases (first=%s)",
	(first) => {
		const m = manager(!first);
		if (first) m.appendThinkingLevelChange("high");
		const before = graph(m),
			original = m._persist.bind(m),
			primary = new Error("override after actual IO");
		vi.spyOn(m, "_persist").mockImplementationOnce((entry, prefix) => {
			original(entry, prefix);
			throw primary;
		});
		const complete = vi.fn();
		m.bufferCoreTelemetry({}, complete);
		expect(() => m.appendMessage({ role: "user", content: "PHYSICALLY WRITTEN UNKNOWN", timestamp: 2 })).toThrow(
			primary,
		);
		expect(graph(m)).toBe(before);
		expect(complete.mock.calls).toEqual([["error"]]);
		const file = m.getSessionFile()!,
			bytes = fs.readFileSync(file);
		expect(bytes.toString()).toContain("PHYSICALLY WRITTEN UNKNOWN");
		const alias = join(m.getSessionDir(), "call-through-alias.jsonl");
		fs.linkSync(file, alias);
		expect(() => m.setSessionFile(alias)).toThrow(/unknown persistence outcome/i);
		expect(() => m.appendCustomEntry("unsafe", {})).toThrow(/unknown persistence outcome/i);
		expect(fs.readFileSync(file)).toEqual(bytes);
	},
);

test("IO observes old published graph; healthy ordinary append keeps one combined fd write", () => {
	const m = manager(),
		before = graph(m);
	const append = nativeFs.appendFileSync;
	const calls: unknown[] = [];
	vi.spyOn(fs, "appendFileSync").mockImplementation((path, data, options) => {
		expect(graph(m)).toBe(before);
		expect(typeof path).toBe("number");
		calls.push(data);
		append(path, data, options);
	});
	m.bufferCoreTelemetry({ ready: 1 }, () => {});
	const id = m.appendCustomEntry("ordinary", {});
	expect(calls).toHaveLength(1);
	expect(SessionManager.open(m.getSessionFile()!).getLeafId()).toBe(id);
});

test.each(["append", "branch", "reset", "newSession", "switch", "fork"] as const)(
	"serialization rejects nested %s mutation before nested graph changes",
	(action) => {
		const m = manager(),
			before = graph(m),
			leaf = m.getLeafId()!;
		let observed: unknown;
		const data = {
			toJSON() {
				try {
					if (action === "append") m.appendCustomEntry("nested", {});
					else if (action === "branch") m.branch(leaf);
					else if (action === "reset") m.resetLeaf();
					else if (action === "newSession") m.newSession();
					else if (action === "switch") m.setSessionFile(m.getSessionFile()!);
					else m.createBranchedSession(leaf);
				} catch (error) {
					observed = error;
				}
				expect(graph(m)).toBe(before);
				return { opaque: "unchanged" };
			},
		};
		const id = m.appendCustomEntry("outer", data);
		expect(observed).toBeInstanceOf(Error);
		expect(String(observed)).toMatch(/staging/i);
		expect(m.getLeafId()).toBe(id);
		expect(m.getEntries()).toHaveLength(2);
	},
);

test("completion exceptions cannot fail committed journal or acknowledge twice; whole label batch is visible and reentry leaf survives", () => {
	const m = manager(),
		target = m.getLeafId()!;
	const first = vi.fn((result: string) => {
		expect(result).toBe("persisted");
		expect(m.getLabel(target)).toBe("NEW LABEL");
		expect(m.getBranch().filter((e) => e.type === "custom")).toHaveLength(2);
		m.appendCustomEntry("reentrant", {});
		throw new Error("PRIVATE OBSERVER DATA");
	});
	const second = vi.fn();
	const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	m.bufferCoreTelemetry({ ready: 1 }, first);
	m.bufferCoreTelemetry({ ready: 2 }, second);
	expect(() => m.appendLabelChange(target, "NEW LABEL")).not.toThrow();
	expect(first).toHaveBeenCalledTimes(1);
	expect(second.mock.calls).toEqual([["persisted"]]);
	expect(m.getLeafEntry()).toMatchObject({ type: "custom", customType: "reentrant" });
	expect(stderr.mock.calls.flat().join("")).not.toContain("PRIVATE OBSERVER DATA");
	expect(SessionManager.open(m.getSessionFile()!).getBranch()).toEqual(m.getBranch());
});

test.each([true, false])(
	"final telemetry publishes whole batch before at-most-once observers (persistent=%s)",
	(persistent) => {
		const m = persistent ? manager() : SessionManager.inMemory();
		const first = vi.fn(() => {
			expect(m.getEntries().filter((e) => e.type === "custom")).toHaveLength(2);
			m.appendCustomEntry("reentrant", {});
			throw new Error("observer");
		});
		const second = vi.fn();
		vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		m.bufferCoreTelemetry({ ready: 1 }, first);
		m.bufferCoreTelemetry({ ready: 2 }, second);
		expect(() => m.flushCoreTelemetry()).not.toThrow();
		expect(first).toHaveBeenCalledTimes(1);
		expect(second.mock.calls).toEqual([[persistent ? "persisted" : "memory"]]);
		expect(m.getLeafEntry()).toMatchObject({ customType: "reentrant" });
	},
);

test("second unknown file failure terminally blocks this manager without replacing first poisoned identity", () => {
	const m = manager();
	const firstFile = m.getSessionFile()!;
	const first = new Error("first unknown"),
		second = new Error("second unknown");
	const fail = (error: Error) =>
		vi.spyOn(fs, "appendFileSync").mockImplementationOnce((path, data, options) => {
			nativeFs.appendFileSync(path, String(data).slice(0, 13), options);
			throw error;
		});
	fail(first);
	let caught: unknown;
	try {
		m.appendCustomEntry("first", {});
	} catch (error) {
		caught = error;
	}
	expect(caught).toBe(first);
	m.newSession();
	m.appendMessage({ role: "user", content: "DELIBERATE HEALTHY ESCAPE", timestamp: 2 });
	const secondFile = m.getSessionFile()!;
	expect.soft(() => m.setSessionFile(firstFile)).toThrow(/unknown persistence outcome/i);
	m.setSessionFile(secondFile);
	const before = graph(m);
	fail(second);
	try {
		m.appendCustomEntry("second", {});
	} catch (error) {
		caught = error;
	}
	expect(caught).toBe(second);
	expect.soft(graph(m)).toBe(before);
	const firstBytes = fs.readFileSync(firstFile),
		secondBytes = fs.readFileSync(secondFile);
	const append = vi.mocked(fs.appendFileSync),
		calls = append.mock.calls.length;
	for (const path of [firstFile, secondFile, join(m.getSessionDir(), "third.jsonl")])
		expect.soft(() => m.setSessionFile(path)).toThrow(/unknown persistence outcome.*independent manager/i);
	expect.soft(() => m.newSession()).toThrow(/unknown persistence outcome.*independent manager/i);
	expect.soft(() => m.branch(m.getLeafId()!)).toThrow(/unknown persistence outcome/i);
	expect.soft(() => m.resetLeaf()).toThrow(/unknown persistence outcome/i);
	expect.soft(() => m.createBranchedSession(m.getLeafId()!)).toThrow(/unknown persistence outcome/i);
	expect.soft(() => m.flushCoreTelemetry()).not.toThrow();
	expect.soft(() => m.appendCustomEntry("third", {})).toThrow(/unknown persistence outcome/i);
	expect
		.soft(() => m._persist({ type: "custom", customType: "bypass", id: "raw", parentId: null, timestamp: "time" }))
		.toThrow(/unknown persistence outcome/i);
	expect.soft(append.mock.calls.length).toBe(calls);
	expect.soft(fs.readFileSync(firstFile)).toEqual(firstBytes);
	expect.soft(fs.readFileSync(secondFile)).toEqual(secondBytes);
	expect.soft(fs.existsSync(join(m.getSessionDir(), "third.jsonl"))).toBe(false);
	const memory = SessionManager.inMemory();
	expect(() => memory.appendCustomEntry("healthy", {})).not.toThrow();
});

test.each([false, true])(
	"poisoned raw writer final telemetry settles error once without IO or serialization (terminal=%s)",
	(terminal) => {
		const m = manager();
		const poison = () => {
			const original = new Error("actual partial raw write");
			vi.spyOn(fs, "appendFileSync").mockImplementationOnce((path, data, options) => {
				nativeFs.appendFileSync(path, String(data).slice(0, 11), options);
				throw original;
			});
			expect(() =>
				m._persist({ type: "custom", customType: "raw", id: "raw", parentId: m.getLeafId(), timestamp: "time" }),
			).toThrow(original);
		};
		if (terminal) {
			poison();
			m.newSession();
			m.appendMessage({ role: "user", content: "HEALTHY B", timestamp: 2 });
		}
		const encode = vi.fn(() => ({ window: 1 })),
			complete = vi.fn();
		m.bufferCoreTelemetry({ toJSON: encode }, complete);
		poison();
		const before = graph(m),
			file = m.getSessionFile()!,
			bytes = fs.readFileSync(file);
		encode.mockClear();
		const io = [
			vi.spyOn(fs, "openSync"),
			vi.spyOn(fs, "appendFileSync"),
			vi.spyOn(fs, "writeFileSync"),
			vi.spyOn(fs, "closeSync"),
			vi.spyOn(fs, "statSync"),
			vi.spyOn(fs, "fstatSync"),
		];
		for (const spy of io) spy.mockClear();
		expect(() => m.flushCoreTelemetry()).not.toThrow();
		expect(() => m.flushCoreTelemetry()).not.toThrow();
		for (const spy of io) expect(spy).not.toHaveBeenCalled();
		expect(encode).not.toHaveBeenCalled();
		expect(complete.mock.calls).toEqual([["error"]]);
		expect(graph(m)).toBe(before);
		expect(fs.readFileSync(file)).toEqual(bytes);
		expect(() => m.appendCustomEntry("unsafe", {})).toThrow(/unknown persistence outcome/i);
		expect(complete).toHaveBeenCalledTimes(1);
	},
);

test("first poisoned identity still allows healthy destination telemetry flushing", () => {
	const m = manager(),
		firstFile = m.getSessionFile()!,
		first = new Error("unknown A");
	vi.spyOn(fs, "appendFileSync").mockImplementationOnce((path, data, options) => {
		nativeFs.appendFileSync(path, String(data).slice(0, 11), options);
		throw first;
	});
	expect(() => m.appendCustomEntry("A", {})).toThrow(first);
	m.newSession();
	m.appendMessage({ role: "user", content: "HEALTHY B", timestamp: 2 });
	const complete = vi.fn();
	m.bufferCoreTelemetry({ window: 1 }, complete);
	m.flushCoreTelemetry();
	expect(complete.mock.calls).toEqual([["persisted"]]);
	expect(SessionManager.open(m.getSessionFile()!).getBranch()).toEqual(m.getBranch());
	let blocked: unknown;
	try {
		m.setSessionFile(firstFile);
	} catch (error) {
		blocked = error;
	}
	expect(blocked).toMatchObject({ cause: first });
});

test.each(["oversize", "capacity", "prepare", "discard"] as const)(
	"%s telemetry observers cannot throw into settlement or get acknowledged twice",
	(mode) => {
		const m = manager(),
			complete = vi.fn(() => {
				throw new Error("private observer");
			});
		vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		if (mode === "oversize") expect(() => m.bufferCoreTelemetry({ body: "x".repeat(9000) }, complete)).not.toThrow();
		else if (mode === "capacity") {
			m.bufferCoreTelemetry({}, () => {});
			m.bufferCoreTelemetry({}, () => {});
			expect(() => m.bufferCoreTelemetry({}, complete)).not.toThrow();
		} else if (mode === "prepare") {
			let invalid = false;
			m.bufferCoreTelemetry(
				{
					toJSON() {
						if (invalid) throw new Error("opaque preparation");
						return {};
					},
				},
				complete,
			);
			invalid = true;
			expect(() => m.appendCustomEntry("ordinary", {})).not.toThrow();
		} else {
			m.bufferCoreTelemetry({}, complete);
			expect(() => m.newSession()).not.toThrow();
		}
		expect(complete.mock.calls).toEqual([[mode === "prepare" ? "error" : "dropped"]]);
	},
);

test.each(["current", "terminal", "healthyB"] as const)(
	"buffer-only %s uncertainty owns error callbacks and performs no filesystem IO",
	(mode) => {
		const m = manager(),
			firstFile = m.getSessionFile()!;
		const poison = () => {
			const primary = new Error("real raw partial");
			vi.spyOn(fs, "appendFileSync").mockImplementationOnce((path, data, options) => {
				nativeFs.appendFileSync(path, String(data).slice(0, 11), options);
				throw primary;
			});
			expect(() =>
				m._persist({ type: "custom", customType: "raw", id: "raw", parentId: m.getLeafId(), timestamp: "time" }),
			).toThrow(primary);
		};
		poison();
		if (mode !== "current") {
			m.newSession();
			m.appendMessage({ role: "user", content: "HEALTHY B", timestamp: 2 });
			if (mode === "terminal") poison();
		}
		const before = graph(m),
			file = m.getSessionFile()!,
			bytes = fs.readFileSync(file),
			encode = vi.fn(() => ({}));
		const complete = vi.fn(() => {
			throw new Error("PRIVATE BUFFER OBSERVER");
		});
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const io = [
			vi.spyOn(fs, "statSync"),
			vi.spyOn(fs, "fstatSync"),
			vi.spyOn(fs, "readFileSync"),
			vi.spyOn(fs, "lstatSync"),
			vi.spyOn(fs, "realpathSync"),
			vi.spyOn(fs, "accessSync"),
			vi.spyOn(fs, "openSync"),
			vi.spyOn(fs, "readSync"),
			vi.spyOn(fs, "appendFileSync"),
			vi.spyOn(fs, "writeFileSync"),
			vi.spyOn(fs, "closeSync"),
		];
		for (const spy of io) spy.mockClear();
		expect.soft(() => m.bufferCoreTelemetry({ toJSON: encode }, complete)).not.toThrow();
		for (const spy of io) expect.soft(spy).not.toHaveBeenCalled();
		expect.soft(encode.mock.calls.length).toBe(mode === "healthyB" ? 1 : 0);
		expect.soft(complete.mock.calls).toEqual(mode === "healthyB" ? [] : [["error"]]);
		expect.soft(graph(m)).toBe(before);
		if (mode === "healthyB") {
			m.flushCoreTelemetry();
			expect(complete.mock.calls).toEqual([["persisted"]]);
			expect(() => m.setSessionFile(firstFile)).toThrow(/unknown persistence outcome/i);
			fs.unlinkSync(file);
			fs.linkSync(firstFile, file);
			const aliasBytes = fs.readFileSync(file),
				aliasBefore = graph(m),
				aliasComplete = vi.fn();
			for (const spy of io) spy.mockClear();
			expect(() => m.bufferCoreTelemetry({}, aliasComplete)).not.toThrow();
			for (const spy of io) expect(spy).not.toHaveBeenCalled();
			expect(aliasComplete).not.toHaveBeenCalled();
			m.flushCoreTelemetry();
			expect(aliasComplete.mock.calls).toEqual([["error"]]);
			expect(graph(m)).toBe(aliasBefore);
			expect(fs.readFileSync(file)).toEqual(aliasBytes);
			expect(() => m.appendCustomEntry("unsafe-alias", {})).toThrow(/unknown persistence outcome/i);
		} else {
			m.flushCoreTelemetry();
			m.flushCoreTelemetry();
			expect.soft(graph(m)).toBe(before);
			expect(() => m.appendCustomEntry("unsafe", {})).toThrow(/unknown persistence outcome/i);
		}
		expect(complete).toHaveBeenCalledTimes(1);
		expect(stderr.mock.calls.flat().join("")).not.toContain("PRIVATE BUFFER OBSERVER");
		if (mode !== "healthyB") expect(fs.readFileSync(file)).toEqual(bytes);
	},
);

test("actual CoreTelemetry sample settles a poisoned window without leaking buffered health", () => {
	const m = manager(),
		primary = new Error("actual ordinary unknown");
	vi.spyOn(fs, "appendFileSync").mockImplementationOnce((path, data, options) => {
		nativeFs.appendFileSync(path, String(data).slice(0, 11), options);
		throw primary;
	});
	expect(() => m.appendCustomEntry("failed", {})).toThrow(primary);
	let now = 0;
	const histogram = {
		count: 1,
		min: 20e6,
		max: 20e6,
		mean: 20e6,
		percentile: () => 20e6,
		enable() {},
		disable() {},
		reset() {
			histogram.count = 0;
		},
	};
	const owner = createCoreTelemetry(m, {}, { now: () => now, monitor: () => histogram })!;
	try {
		now = 60000;
		owner.sample();
		expect(owner.status()).toMatchObject({
			live: true,
			health: {
				bufferedRecords: 0,
				windowsObserved: 1,
				droppedRecords: 1,
				writeErrors: 1,
				recordsPersisted: 0,
				recordsInMemory: 0,
			},
		});
		expect(m.getEntries()).toHaveLength(1);
	} finally {
		owner.close(false);
	}
});

test("reentrant buffer rejection defers error completion until the complete outer append is published", () => {
	const m = manager(),
		encode = vi.fn(() => ({})),
		complete = vi.fn((result: string) => {
			expect(result).toBe("error");
			expect(m.getLeafEntry()).toMatchObject({ customType: "outer" });
			m.appendCustomEntry("legitimate-after-settlement", {});
			throw new Error("PRIVATE NESTED OBSERVER");
		});
	const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	const data = {
		toJSON() {
			m.bufferCoreTelemetry({ toJSON: encode }, complete);
			expect(complete).not.toHaveBeenCalled();
			return {};
		},
	};
	expect(() => m.appendCustomEntry("outer", data)).not.toThrow();
	expect(encode).not.toHaveBeenCalled();
	expect(complete.mock.calls).toEqual([["error"]]);
	expect(m.getLeafEntry()).toMatchObject({ customType: "legitimate-after-settlement" });
	expect(m.getEntries()).toHaveLength(3);
	expect(stderr.mock.calls.flat().join("")).not.toContain("PRIVATE NESTED OBSERVER");
});

test.each(["ordinary", "metadata"] as const)(
	"acquired poisoned FD refuses %s after encoding or open-time caller path swap",
	(mode) => {
		const m = manager(),
			firstFile = m.getSessionFile()!,
			first = new Error("first actual partial");
		vi.spyOn(fs, "appendFileSync").mockImplementationOnce((path, data, options) => {
			nativeFs.appendFileSync(path, String(data).slice(0, 11), options);
			throw first;
		});
		expect(() => m.appendCustomEntry("first", {})).toThrow(first);
		m.newSession();
		m.appendMessage({ role: "user", content: "HEALTHY B", timestamp: 2 });
		const file = m.getSessionFile()!,
			originalA = fs.readFileSync(firstFile),
			originalB = fs.readFileSync(file);
		let encodes = 0;
		const swap = () => {
			fs.renameSync(file, `${file}.retained-B`);
			fs.linkSync(firstFile, file);
		};
		const data = {
			toJSON() {
				encodes++;
				if (mode === "metadata" && encodes === 2) swap();
				return {};
			},
		};
		const complete = vi.fn();
		m.bufferCoreTelemetry(mode === "metadata" ? data : {}, complete);
		const before = graph(m),
			append = vi.spyOn(fs, "appendFileSync").mockClear(),
			write = vi.spyOn(fs, "writeFileSync").mockClear(),
			close = vi.spyOn(fs, "closeSync").mockClear(),
			probe = vi.spyOn(fs, "fstatSync").mockClear();
		if (mode === "ordinary")
			vi.spyOn(fs, "openSync").mockImplementationOnce((path, flags, permissions) => {
				expect(path).toBe(file);
				swap();
				return nativeFs.openSync(path, flags, permissions);
			});
		if (mode === "metadata") expect(() => m.flushCoreTelemetry()).not.toThrow();
		else expect(() => m.appendCustomEntry("attempt", data)).toThrow(/unknown persistence outcome/i);
		expect.soft(probe).toHaveBeenCalledTimes(1);
		expect.soft(close).toHaveBeenCalledTimes(1);
		expect.soft(append).not.toHaveBeenCalled();
		expect.soft(write).not.toHaveBeenCalled();
		expect.soft(complete.mock.calls).toEqual([["error"]]);
		expect.soft(graph(m)).toBe(before);
		expect.soft(fs.readFileSync(firstFile)).toEqual(originalA);
		expect(fs.readFileSync(`${file}.retained-B`)).toEqual(originalB);
		expect(encodes).toBe(mode === "metadata" ? 2 : 1);
		expect(fs.statSync(file).ino).toBe(fs.statSync(firstFile).ino);
	},
);

test.each(["ordinary", "metadata"] as const)(
	"unreadable acquired FD denies %s before any write and closes once preserving primary",
	(mode) => {
		const m = manager(),
			first = new Error("first actual partial");
		vi.spyOn(fs, "appendFileSync").mockImplementationOnce((path, data, options) => {
			nativeFs.appendFileSync(path, String(data).slice(0, 11), options);
			throw first;
		});
		expect(() => m.appendCustomEntry("first", {})).toThrow(first);
		m.newSession();
		m.appendMessage({ role: "user", content: "HEALTHY B", timestamp: 2 });
		const file = m.getSessionFile()!,
			bytes = fs.readFileSync(file),
			before = graph(m),
			complete = vi.fn();
		m.bufferCoreTelemetry({}, complete);
		const primary = new Error("verification unavailable"),
			secondary = new Error("secondary close");
		const probe = vi
				.spyOn(fs, "fstatSync")
				.mockImplementationOnce(() => {
					throw primary;
				})
				.mockClear(),
			append = vi.spyOn(fs, "appendFileSync").mockClear(),
			write = vi.spyOn(fs, "writeFileSync").mockClear(),
			close = vi
				.spyOn(fs, "closeSync")
				.mockClear()
				.mockImplementationOnce((fd) => {
					nativeFs.closeSync(fd);
					throw secondary;
				});
		let caught: unknown;
		if (mode === "metadata") expect(() => m.flushCoreTelemetry()).not.toThrow();
		else {
			try {
				m.appendCustomEntry("attempt", {});
			} catch (error) {
				caught = error;
			}
			expect.soft(caught).toBe(primary);
		}
		expect.soft(probe).toHaveBeenCalledTimes(1);
		expect.soft(close).toHaveBeenCalledTimes(1);
		expect.soft(append).not.toHaveBeenCalled();
		expect.soft(write).not.toHaveBeenCalled();
		expect.soft(complete.mock.calls).toEqual([["error"]]);
		expect.soft(graph(m)).toBe(before);
		expect.soft(fs.readFileSync(file)).toEqual(bytes);
		expect.soft(() => m.appendCustomEntry("explicit-healthy-after-prewrite-refusal", {})).not.toThrow();
	},
);

test("optional initial identity capture failure retains path-only poison and original write error", () => {
	const m = manager(),
		before = graph(m),
		file = m.getSessionFile()!,
		primary = new Error("actual partial write");
	const probe = vi
		.spyOn(fs, "fstatSync")
		.mockImplementationOnce(() => {
			throw new Error("original inode unavailable");
		})
		.mockClear();
	vi.spyOn(fs, "appendFileSync").mockImplementationOnce((path, data, options) => {
		nativeFs.appendFileSync(path, String(data).slice(0, 11), options);
		throw primary;
	});
	expect(() => m.appendCustomEntry("first", {})).toThrow(primary);
	expect(probe).toHaveBeenCalledTimes(1);
	expect(graph(m)).toBe(before);
	const bytes = fs.readFileSync(file);
	expect(() => m.setSessionFile(file)).toThrow(/unknown persistence outcome/i);
	expect(() => m.appendCustomEntry("same-path", {})).toThrow(/unknown persistence outcome/i);
	expect(fs.readFileSync(file)).toEqual(bytes);
	m.newSession();
	expect(() => m.appendMessage({ role: "user", content: "EXPLICIT HEALTHY DESTINATION", timestamp: 2 })).not.toThrow();
});

test("default prewrite alias refusal does not invent a second unknown outcome", () => {
	const m = manager(),
		firstFile = m.getSessionFile()!,
		first = new Error("first actual partial");
	vi.spyOn(fs, "appendFileSync").mockImplementationOnce((path, data, options) => {
		nativeFs.appendFileSync(path, String(data).slice(0, 11), options);
		throw first;
	});
	expect(() => m.appendCustomEntry("first", {})).toThrow(first);
	m.newSession();
	m.appendMessage({ role: "user", content: "HEALTHY B", timestamp: 2 });
	const file = m.getSessionFile()!,
		aBytes = fs.readFileSync(firstFile),
		bBytes = fs.readFileSync(file),
		before = graph(m),
		complete = vi.fn();
	m.bufferCoreTelemetry({}, complete);
	const io = [
		vi.spyOn(fs, "openSync"),
		vi.spyOn(fs, "appendFileSync"),
		vi.spyOn(fs, "writeFileSync"),
		vi.spyOn(fs, "closeSync"),
	];
	for (const spy of io) spy.mockClear();
	let caught: unknown;
	try {
		m.appendCustomEntry("attempt", {
			toJSON() {
				fs.renameSync(file, `${file}.retained-B`);
				fs.linkSync(firstFile, file);
				return {};
			},
		});
	} catch (error) {
		caught = error;
	}
	expect(caught).toMatchObject({ cause: first });
	for (const spy of io) expect(spy).not.toHaveBeenCalled();
	expect(graph(m)).toBe(before);
	expect(complete.mock.calls).toEqual([["error"]]);
	expect(fs.readFileSync(firstFile)).toEqual(aBytes);
	expect(fs.readFileSync(`${file}.retained-B`)).toEqual(bBytes);
	expect(() => m.setSessionFile(`${file}.retained-B`)).not.toThrow();
	expect(() => m.appendCustomEntry("explicit-healthy", {})).not.toThrow();
});

test("nested raw dispatch during healthy escape encoding rejects before all filesystem checks", () => {
	const m = manager(),
		first = new Error("first actual partial");
	vi.spyOn(fs, "appendFileSync").mockImplementationOnce((path, data, options) => {
		nativeFs.appendFileSync(path, String(data).slice(0, 11), options);
		throw first;
	});
	expect(() => m.appendCustomEntry("first", {})).toThrow(first);
	m.newSession();
	m.appendMessage({ role: "user", content: "HEALTHY B", timestamp: 2 });
	const before = graph(m),
		io = [
			vi.spyOn(fs, "statSync"),
			vi.spyOn(fs, "fstatSync"),
			vi.spyOn(fs, "openSync"),
			vi.spyOn(fs, "appendFileSync"),
			vi.spyOn(fs, "writeFileSync"),
			vi.spyOn(fs, "closeSync"),
		];
	const id = m.appendCustomEntry("outer", {
		toJSON() {
			for (const spy of io) spy.mockClear();
			expect(() =>
				m._persist({
					type: "custom",
					customType: "nested",
					id: "nested",
					parentId: m.getLeafId(),
					timestamp: "time",
				}),
			).toThrow(/staging/i);
			for (const spy of io) expect.soft(spy).not.toHaveBeenCalled();
			expect(graph(m)).toBe(before);
			return {};
		},
	});
	expect(m.getLeafId()).toBe(id);
	expect(m.getEntries()).toHaveLength(2);
	expect(m.getEntry("nested")).toBeUndefined();
});

test("owned prefix and entered default dispatch cannot be forged or dispatched twice", () => {
	const m = manager(),
		original = m._persist.bind(m),
		complete = vi.fn();
	m.bufferCoreTelemetry({}, complete);
	const io = [
		vi.spyOn(fs, "statSync"),
		vi.spyOn(fs, "fstatSync"),
		vi.spyOn(fs, "openSync"),
		vi.spyOn(fs, "appendFileSync"),
		vi.spyOn(fs, "writeFileSync"),
		vi.spyOn(fs, "closeSync"),
	];
	vi.spyOn(m, "_persist").mockImplementationOnce((entry, prefix = "") => {
		for (const spy of io) spy.mockClear();
		expect(() => original(entry, `${prefix}FORGED`)).toThrow(/staging/i);
		for (const spy of io) expect(spy).not.toHaveBeenCalled();
		original(entry, prefix);
		const calls = io.map((spy) => spy.mock.calls.length);
		expect(() => original(entry, prefix)).toThrow(/staging/i);
		expect(io.map((spy) => spy.mock.calls.length)).toEqual(calls);
	});
	const id = m.appendCustomEntry("legitimate", {});
	expect(m.getLeafId()).toBe(id);
	expect(complete.mock.calls).toEqual([["persisted"]]);
	expect(SessionManager.open(m.getSessionFile()!).getBranch()).toEqual(m.getBranch());
});

test("error observers cannot replace original IO error or get re-acknowledged", () => {
	const m = manager(),
		primary = new Error("original IO");
	const callback = vi.fn(() => {
		throw new Error("private callback");
	});
	vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	m.bufferCoreTelemetry({}, callback);
	vi.spyOn(m, "_persist").mockImplementationOnce(() => {
		throw primary;
	});
	let error: unknown;
	try {
		m.appendCustomEntry("candidate", {});
	} catch (e) {
		error = e;
	}
	expect(error).toBe(primary);
	expect(callback.mock.calls).toEqual([["error"]]);
});
