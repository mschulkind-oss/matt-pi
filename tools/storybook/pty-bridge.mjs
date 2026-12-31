// Shared pseudo-terminal bridge for the lockstep harness and the PTY capture tools.
//
// A PtyHandle runs one program inside a real pty (via a small python3 bridge, since
// Node has no built-in pty), feeds every output byte into a VTScreen, and offers
// waitFor / settle / kill for driving the program. The bridge runs in its own process
// group so kill() also takes down the program's own children.

import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { VTScreen } from "./vt-screen.mjs";

// python3 side: opens a pty, runs the program on its slave end, relays bytes between
// our stdio and the master end, and exits with the program's exit code (128+N on signal N).
const PY_BRIDGE = String.raw`
import fcntl, json, os, pty, select, struct, subprocess, sys, termios

binary, cols, rows, cwd = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4]
args = json.loads(sys.argv[5])
env = json.loads(sys.argv[6])
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
proc = subprocess.Popen([binary] + args, stdin=slave, stdout=slave, stderr=slave,
                        cwd=cwd, env=env, close_fds=True)
os.close(slave)
stdin_fd = sys.stdin.fileno()
stdout_fd = sys.stdout.fileno()
def write_all(fd, data):
    view = memoryview(data)
    while view:
        written = os.write(fd, view)
        if written <= 0:
            raise OSError("short write")
        view = view[written:]
try:
    while True:
        ready, _, _ = select.select([master, stdin_fd], [], [], 0.1)
        if master in ready:
            try:
                data = os.read(master, 65536)
            except OSError:
                break
            if not data:
                break
            try:
                write_all(stdout_fd, data)
            except OSError:
                break
        if stdin_fd in ready:
            try:
                data = os.read(stdin_fd, 65536)
            except OSError:
                break
            if not data:
                break
            try:
                write_all(master, data)
            except OSError:
                break
        if proc.poll() is not None and master not in ready:
            break
finally:
    if proc.poll() is None:
        proc.kill()
    rc = proc.wait()
    sys.exit(128 - rc if rc < 0 else rc)
`;

export class PtyHandle {
	/**
	 * @param {object} opts
	 * @param {string} opts.binary  program to run (absolute path or PATH name)
	 * @param {string[]} [opts.args]
	 * @param {string} [opts.cwd]
	 * @param {Record<string, string>} [opts.env]  merged over process.env
	 * @param {number} [opts.cols=120]
	 * @param {number} [opts.rows=36]
	 */
	constructor({ binary, args = [], cwd = process.cwd(), env = {}, cols = 120, rows = 36 }) {
		this.cols = cols;
		this.rows = rows;
		this.screen = new VTScreen(cols, rows);
		this.raw = "";
		this.exited = false;
		this.exitCode = null;
		this.stderr = "";
		this._waiters = new Set();
		const decoder = new StringDecoder("utf8");

		const childEnv = { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor" };
		delete childEnv.NO_COLOR;
		for (const [k, v] of Object.entries(env)) {
			if (v == null) delete childEnv[k];
			else childEnv[k] = v;
		}
		this.child = spawn(
			"python3",
			["-c", PY_BRIDGE, binary, String(cols), String(rows), cwd, JSON.stringify(args), JSON.stringify(childEnv)],
			{ stdio: ["pipe", "pipe", "pipe"], detached: true },
		);
		this.child.stdin.on("error", () => { /* child already exited; writes are dropped */ });
		this.child.stderr.on("data", (d) => { this.stderr += d.toString("utf8"); });
		this.child.stdout.on("data", (d) => {
			const s = decoder.write(d);
			this.raw += s;
			this.screen.feed(s);
			this._notify();
		});
		this.exitPromise = new Promise((resolve) => {
			this.child.on("close", (code, signal) => {
				const tail = decoder.end();
				if (tail) {
					this.raw += tail;
					this.screen.feed(tail);
				}
				this.exited = true;
				this.exitCode = code ?? `signal ${signal}`;
				resolve();
				this._notify();
			});
		});
	}

	/** Plain-text view of the current screen. */
	text() {
		return this.screen.toText();
	}

	/** Writes raw bytes (keystrokes, escape sequences) to the program. */
	send(data) {
		if (!this.exited) this.child.stdin.write(data);
	}

	/**
	 * Resolves with the screen text once it matches `pattern` (string or RegExp).
	 * Rejects on timeout, or when the program exits first.
	 */
	waitFor(pattern, { timeoutMs = 15_000, label = String(pattern) } = {}) {
		return new Promise((resolve, reject) => {
			let timer = null;
			const waiter = () => {
				const text = this.text();
				if (typeof pattern === "string" ? text.includes(pattern) : (pattern.lastIndex = 0, pattern.test(text))) {
					finish(() => resolve(text));
					return true;
				}
				if (this.exited) {
					finish(() => reject(new Error(`pty child exited (${this.exitCode}) before "${label}" appeared`)));
					return true;
				}
				return false;
			};
			const finish = (settleFn) => {
				clearTimeout(timer);
				this._waiters.delete(waiter);
				settleFn();
			};
			if (waiter()) return;
			this._waiters.add(waiter);
			timer = setTimeout(() => {
				finish(() => reject(new Error(`timed out waiting for "${label}"`)));
			}, timeoutMs);
		});
	}

	/** Gives the program a fixed quiet period to repaint before the next read. */
	settle(ms = 400) {
		return new Promise((resolve) => setTimeout(resolve, ms));
	}

	/** Kills the whole process group (bridge, program, and its children). Safe to call repeatedly. */
	kill() {
		if (this.child.pid && !this.exited) {
			try {
				process.kill(-this.child.pid, "SIGKILL");
			} catch {
				/* already gone */
			}
		}
	}

	_notify() {
		for (const waiter of [...this._waiters]) waiter();
	}
}

/** Starts `binary` in a new pty and returns its PtyHandle. */
export function spawnPty(opts) {
	return new PtyHandle(opts);
}
