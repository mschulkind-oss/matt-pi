import type * as NativeFs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fs from "fs";
import { afterEach, expect, test, vi } from "vitest";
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
		expect(() => m.appendMessage({ role: "user", content: "PHYSICALLY WRITTEN UNKNOWN", timestamp: 2 })).toThrow(
			primary,
		);
		expect(graph(m)).toBe(before);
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
		before = graph(m);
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
		original = m._persist.bind(m);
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
	expect(SessionManager.open(m.getSessionFile()!).getBranch()).toEqual(m.getBranch());
});

test("error observers cannot replace original IO error or get re-acknowledged", () => {
	const m = manager(),
		primary = new Error("original IO");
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
});
