import assert from "node:assert/strict";
import test from "node:test";
import { PtyHandle, spawnPty } from "../../tools/storybook/pty-bridge.mjs";

const SH = "/bin/sh";

test("waitFor resolves once the screen shows the pattern", async () => {
	const pty = spawnPty({ binary: SH, args: ["-c", "printf 'ready\\n'; cat"], cols: 40, rows: 5 });
	try {
		const text = await pty.waitFor("ready", { timeoutMs: 5000 });
		assert.match(text, /ready/);
	} finally {
		pty.kill();
	}
});

test("send writes to the child and the echo reaches the screen", async () => {
	const pty = spawnPty({ binary: SH, args: ["-c", "printf 'ready\\n'; cat"], cols: 40, rows: 5 });
	try {
		await pty.waitFor("ready", { timeoutMs: 5000 });
		pty.send("hello-lockstep\n");
		await pty.waitFor(/hello-lockstep/, { timeoutMs: 5000 });
		assert.ok(pty.raw.includes("hello-lockstep"));
	} finally {
		pty.kill();
	}
});

test("waitFor rejects with a labelled timeout when the pattern never appears", async () => {
	const pty = spawnPty({ binary: SH, args: ["-c", "printf 'quiet\\n'; cat"], cols: 40, rows: 5 });
	try {
		await assert.rejects(pty.waitFor("never-shown", { timeoutMs: 200, label: "the marker" }), /timed out waiting for "the marker"/);
	} finally {
		pty.kill();
	}
});

test("waitFor rejects when the child exits before the pattern appears", async () => {
	const pty = spawnPty({ binary: SH, args: ["-c", "printf 'bye\\n'; exit 3"], cols: 40, rows: 5 });
	await assert.rejects(pty.waitFor("never-shown", { timeoutMs: 5000 }), /exited \(3\) before/);
	assert.equal(pty.exited, true);
	assert.equal(pty.exitCode, 3);
});

test("settle waits for the given quiet period without throwing", async () => {
	const pty = spawnPty({ binary: SH, args: ["-c", "cat"], cols: 40, rows: 5 });
	try {
		const started = Date.now();
		await pty.settle(50);
		assert.ok(Date.now() - started >= 40);
	} finally {
		pty.kill();
	}
});

test("kill terminates the child and marks the handle exited", async () => {
	const pty = spawnPty({ binary: SH, args: ["-c", "printf 'up\\n'; sleep 30"], cols: 40, rows: 5 });
	await pty.waitFor("up", { timeoutMs: 5000 });
	pty.kill();
	await pty.exitPromise;
	assert.equal(pty.exited, true);
	assert.ok(pty.exitCode !== null);
	// Killing again after exit must be a no-op, not a throw.
	pty.kill();
});

test("spawnPty returns a PtyHandle with a VT screen", () => {
	const pty = spawnPty({ binary: SH, args: ["-c", "cat"], cols: 12, rows: 3 });
	try {
		assert.ok(pty instanceof PtyHandle);
		assert.equal(pty.screen.cols, 12);
		assert.equal(pty.screen.rows, 3);
	} finally {
		pty.kill();
	}
});

test("spawnPty defaults TERM and COLORTERM for truecolor and clears NO_COLOR", async () => {
	const script = "console.log('ENV:' + JSON.stringify({ TERM: process.env.TERM, COLORTERM: process.env.COLORTERM, NO_COLOR: process.env.NO_COLOR ?? null }))";
	const pty = spawnPty({ binary: process.execPath, args: ["-e", script], cols: 120, rows: 5 });
	try {
		const text = await pty.waitFor(/ENV:\{[^\n]+\}/, { timeoutMs: 5000 });
		const match = text.match(/ENV:(\{[^\n]+\})/);
		assert.ok(match);
		assert.deepEqual(JSON.parse(match[1]), {
			TERM: "xterm-256color",
			COLORTERM: "truecolor",
			NO_COLOR: null,
		});
	} finally {
		pty.kill();
	}
});

test("spawnPty allows explicit env overrides including unsetting keys", async () => {
	const script = "console.log('ENV:' + JSON.stringify({ TERM: process.env.TERM, COLORTERM: process.env.COLORTERM ?? null, NO_COLOR: process.env.NO_COLOR ?? null }))";
	const pty = spawnPty({
		binary: process.execPath,
		args: ["-e", script],
		env: { TERM: "vt100", COLORTERM: null, NO_COLOR: "1" },
		cols: 120,
		rows: 5,
	});
	try {
		const text = await pty.waitFor(/ENV:\{[^\n]+\}/, { timeoutMs: 5000 });
		const match = text.match(/ENV:(\{[^\n]+\})/);
		assert.ok(match);
		assert.deepEqual(JSON.parse(match[1]), {
			TERM: "vt100",
			COLORTERM: null,
			NO_COLOR: "1",
		});
	} finally {
		pty.kill();
	}
});
