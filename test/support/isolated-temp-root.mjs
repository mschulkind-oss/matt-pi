import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// The root test process starts with no inherited Pi runtime env: a host Pi shell (PI_PACKAGE_DIR, ...) or a
// pi-subagents child shell (PI_SUBAGENT_CHILD, ...) would otherwise change what the tests exercise.
// Kept: harness inputs that CI or a developer passes in on purpose. Nested test processes inherit the cleaned env.
const harnessInput = /^PI_SUBAGENTS_(TEMP_ROOT|TERMINAL_EVIDENCE_DIR|NATIVE_PI_ROOT|NATIVE_SDK|\w+_SMOKE(_\w+)?)$/;
if (process.env.PI_SUBAGENTS_TEST_LOADER === undefined) {
	for (const name of Object.keys(process.env)) if (name.startsWith("PI_") && !harnessInput.test(name)) delete process.env[name];
}

// A nested process (one this loader already started) shares the root chosen here. An outermost
// process honors an explicit PI_SUBAGENTS_TEMP_ROOT only when it is test scratch: the jail exports
// YOLO_DURABLE_DIR and points a suite's root inside it, and writing there put fixture results and
// run directories into the live runtime (async-subagent-results/, async-subagent-runs/).
const loaderState = process.env.PI_SUBAGENTS_TEST_LOADER;
const nestedTestProcess = loaderState !== undefined;
const ambientTempRoot = process.env.PI_SUBAGENTS_TEMP_ROOT?.trim();
const durableDir = process.env.YOLO_DURABLE_DIR?.trim();
const durableRealRoot = durableDir && path.isAbsolute(durableDir) ? path.resolve(durableDir) : undefined;
const ambientIsRuntime = durableRealRoot !== undefined && ambientTempRoot !== undefined
	? path.resolve(ambientTempRoot) === durableRealRoot || path.resolve(ambientTempRoot).startsWith(`${durableRealRoot}${path.sep}`)
	: false;
const inheritedTempRoot = nestedTestProcess || !ambientIsRuntime ? ambientTempRoot : undefined;
const tempRoot = inheritedTempRoot
	? path.resolve(inheritedTempRoot)

	// Short on purpose: under macOS's /var/folders/<hash>/T/, a longer name pushes nested Unix socket
	// paths past the 104-byte limit. Shared /tmp is no alternative; its stray package.json and .pi leak into ancestor walks.
	: fs.mkdtempSync(path.join(os.tmpdir(), "pst-"));
fs.mkdirSync(tempRoot, { recursive: true });
if (process.platform === "darwin") fs.closeSync(fs.openSync(path.join(tempRoot, ".metadata_never_index"), "a"));
process.env.PI_SUBAGENTS_TEMP_ROOT = tempRoot;
process.env.TMPDIR = tempRoot;
process.env.TMP = tempRoot;
process.env.TEMP = tempRoot;

const testFileProcess = process.env.NODE_TEST_CONTEXT !== undefined && loaderState !== "test-file";
if (!nestedTestProcess || testFileProcess) process.env.PI_SUBAGENTS_TEST_PARENT_PID = String(process.pid);
const isolatedHome = path.join(tempRoot, "home");
process.env.HOME = isolatedHome;
process.env.USERPROFILE = isolatedHome;
process.env.PI_SUBAGENTS_TEST_LOADER = testFileProcess ? "test-file" : "loaded";

if (inheritedTempRoot === undefined) {
	// Housekeeping for a root no other process shares: a Windows handle or a leftover
	// descendant must not turn a test file whose tests all passed into a failed file.
	process.on("exit", () => {
		try {
			fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		} catch (error) {
			try {
				fs.writeSync(2, `warning: test temp root not removed: ${tempRoot} (${error?.code ?? error})\n`);
			} catch {}
		}
	});
}
