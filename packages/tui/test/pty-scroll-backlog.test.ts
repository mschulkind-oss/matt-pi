import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const tuiDir = join(here, "..");

const PYTHON_PTY_HARNESS = `
import fcntl, os, pty, select, signal, struct, subprocess, sys, termios, time

master, slave = pty.openpty()
# Set 80x24 winsize and raw-ish slave tty without echo so DSR replies don't echo back.
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 0, 0))
attrs = termios.tcgetattr(slave)
attrs[3] &= ~(termios.ECHO | termios.ICANON)
termios.tcsetattr(slave, termios.TCSANOW, attrs)

child_code = sys.argv[1]
proc = subprocess.Popen(
    [sys.executable and "${process.execPath}", "--input-type=module", "-e", child_code],
    stdin=slave,
    stdout=slave,
    stderr=subprocess.PIPE,
    close_fds=True,
)
os.close(slave)

buf = b""
pending_ack_at = None
frame_times = {}
ack_delay_s = 0.040

try:
    while True:
        now = time.monotonic()
        timeout = 0.005
        if pending_ack_at is not None:
            rem = pending_ack_at - now
            if rem <= 0:
                os.write(master, b"\\x1b[0n")
                pending_ack_at = None
            else:
                timeout = min(timeout, rem)
        rlist, _, _ = select.select([master], [], [], timeout)
        if master in rlist:
            try:
                chunk = os.read(master, 65536)
            except OSError:
                break
            if not chunk:
                break
            buf += chunk
            if b"\\x1b[5n" in chunk and pending_ack_at is None:
                pending_ack_at = time.monotonic() + ack_delay_s
            # Record latest frame marker seen by the slow reader
            text = chunk.decode("utf-8", "ignore")
            pos = 0
            while True:
                idx = text.find("FRAME:", pos)
                if idx == -1:
                    break
                end = idx + 6
                while end < len(text) and text[end].isdigit():
                    end += 1
                if end > idx + 6:
                    frame_times[int(text[idx + 6:end])] = time.monotonic()
                pos = end
        if proc.poll() is not None:
            # Drain remaining bytes briefly
            while True:
                rlist, _, _ = select.select([master], [], [], 0.01)
                if not rlist:
                    break
                try:
                    chunk = os.read(master, 65536)
                except OSError:
                    break
                if not chunk:
                    break
                text = chunk.decode("utf-8", "ignore")
                pos = 0
                while True:
                    idx = text.find("FRAME:", pos)
                    if idx == -1:
                        break
                    end = idx + 6
                    while end < len(text) and text[end].isdigit():
                        end += 1
                    if end > idx + 6:
                        frame_times[int(text[idx + 6:end])] = time.monotonic()
                    pos = end
            break
finally:
    try:
        os.close(master)
    except OSError:
        pass
    if proc.poll() is None:
        proc.kill()
        proc.wait()

stderr_data = proc.stderr.read().decode("utf-8", "ignore")
import json
print(json.dumps({
    "rc": proc.returncode,
    "frames": frame_times,
    "stderr": stderr_data,
}))
`;

test("TuiAltScreen bounds scroll backlog on a slow real PTY (< 250ms tail lag)", async () => {
	const childScript = `
import { ProcessTerminal } from ${JSON.stringify(join(tuiDir, "src/terminal.ts"))};
import { TuiAltScreen } from ${JSON.stringify(join(tuiDir, "src/tui-alt-screen.ts"))};
import { subscribeTuiResponsiveness } from ${JSON.stringify(join(tuiDir, "src/responsiveness.ts"))};

const terminal = new ProcessTerminal();
const ui = new TuiAltScreen(terminal);
let currentFrame = 0;
let coalesced = 0;
let frameAcks = 0;
const off = subscribeTuiResponsiveness((kind) => {
	if (kind === "frame_paced_coalesced") coalesced++;
	if (kind === "frame_ack") frameAcks++;
}, ui);

ui.addChild({
	render: (w) => {
		const lines = [];
		for (let i = 0; i < 20; i++) {
			lines.push(("line " + i + " FRAME:" + currentFrame).slice(0, w));
		}
		return lines;
	},
	invalidate() {},
});

ui.start();
// Trigger initial render so DSR probe establishes frameAckSupported.
ui.renderNow();
await new Promise((r) => setTimeout(r, 80));

const totalUpdates = 50;
for (let i = 1; i <= totalUpdates; i++) {
	currentFrame = i;
	ui.requestRender();
	await new Promise((r) => setTimeout(r, 5));
}
const producerDoneAt = Date.now();
await new Promise((r) => setTimeout(r, 150));
off();
ui.stop({ preserveScreen: false });
process.stderr.write(JSON.stringify({ coalesced, frameAcks, producerDoneAt }) + "\\n");
process.exit(0);
`;

	const result = await new Promise<{ stdout: string; stderr: string; code: number | null }>((resolve, reject) => {
		const child = spawn(
			"python3",
			["-c", PYTHON_PTY_HARNESS.replace("$" + "{process.execPath}", process.execPath), childScript],
			{
				cwd: tuiDir,
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		let stdout = "";
		let stderr = "";
		const killTimer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error("PTY scroll backlog test timed out"));
		}, 10_000);
		child.stdout.on("data", (d) => {
			stdout += d.toString();
		});
		child.stderr.on("data", (d) => {
			stderr += d.toString();
		});
		child.on("error", (err) => {
			clearTimeout(killTimer);
			reject(err);
		});
		child.on("close", (code) => {
			clearTimeout(killTimer);
			resolve({ stdout, stderr, code });
		});
	});

	assert.equal(result.code, 0, `python PTY harness exited ${result.code}: ${result.stderr}`);
	const payload = JSON.parse(result.stdout.trim()) as {
		rc: number;
		frames: Record<string, number>;
		stderr: string;
	};
	assert.equal(payload.rc, 0, `child node exited ${payload.rc}: ${payload.stderr}`);
	const meta = JSON.parse(payload.stderr.trim()) as { coalesced: number; frameAcks: number };
	const seenFrameIds = Object.keys(payload.frames)
		.map(Number)
		.sort((a, b) => a - b);
	assert.ok(seenFrameIds.length >= 2, `expected at least 2 rendered frames, saw ${seenFrameIds.length}`);
	assert.ok(seenFrameIds.length < 30, `expected frame pacing to coalesce frames, saw ${seenFrameIds.length}/51`);
	assert.equal(seenFrameIds.at(-1), 50, `expected final frame 50 to arrive, saw ${seenFrameIds.at(-1)}`);
	assert.ok(meta.frameAcks >= 1, `expected >= 1 frame_ack on real PTY, saw ${meta.frameAcks}`);
	assert.ok(meta.coalesced >= 1, `expected >= 1 frame_paced_coalesced on slow PTY, saw ${meta.coalesced}`);

	// Verify tail lag between the second-to-last and final frame is well under 250 ms.
	const times = seenFrameIds.map((id) => payload.frames[String(id)]!);
	const lastGapMs = (times.at(-1)! - times.at(-2)!) * 1000;
	assert.ok(lastGapMs < 250, `expected tail lag < 250ms, got ${lastGapMs.toFixed(1)}ms`);
});
