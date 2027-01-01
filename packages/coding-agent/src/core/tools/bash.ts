import { constants } from "node:fs";
import { access as fsAccess } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { type ChildProcess, spawn } from "child_process";
import { type Static, Type } from "typebox";
import { waitForChildProcess } from "../../utils/child-process.ts";
import {
	cacheShellConfig,
	getShellConfig,
	getShellEnv,
	killProcessTree,
	SHELL_COMMAND_ENV_VAR,
	type ShellConfig,
	trackDetachedChildPid,
	untrackDetachedChildPid,
} from "../../utils/shell.ts";
import type { ExtensionContext, ToolDefinition } from "../extensions/types.ts";
import { OutputAccumulator, type OutputSnapshot } from "./output-accumulator.ts";
import { BASH_UPDATE_THROTTLE_MS, createShellRenderers } from "./renderers/bash.ts";
import { type TypeBoxAgentTool, wrapToolDefinition } from "./tool-definition-wrapper.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, type TruncationResult } from "./truncate.ts";

const MAX_TIMEOUT_MS = 2_147_483_647;
/** Output limit of `structuredContent.output`, which programmatic callers such as codemode scripts receive. */
const STRUCTURED_OUTPUT_MAX_BYTES = 1024 * 1024;
const MAX_TIMEOUT_SECONDS = MAX_TIMEOUT_MS / 1000;

/**
 * The wall-clock bound a shell command gets when the caller names none.
 *
 * A command with no bound holds the turn open until it returns, and nothing else in the session can
 * interrupt it: a provider stream has its own idle timeout, a tool call has none. Ten minutes is
 * longer than any ordinary command and far shorter than the stall this bound exists to end, and a
 * command that genuinely needs longer says so with an explicit `timeout`. See
 * `docs/pi/tool-call-bounds.md`.
 */
export const DEFAULT_TIMEOUT_SECONDS = 600;

function resolveTimeoutMs(timeout: number | undefined, defaultTimeoutSeconds: number): number {
	const seconds = timeout ?? defaultTimeoutSeconds;
	if (!Number.isFinite(seconds) || seconds <= 0) {
		throw new Error("Invalid timeout: must be a finite number of seconds");
	}

	const timeoutMs = seconds * 1000;
	if (timeoutMs > MAX_TIMEOUT_MS) {
		throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_SECONDS} seconds`);
	}
	return timeoutMs;
}

const bashSchema = Type.Object({
	command: Type.String({ description: "Shell command to execute" }),
	timeout: Type.Optional(
		Type.Number({
			description: `Timeout in seconds. Defaults to ${DEFAULT_TIMEOUT_SECONDS}; a command that needs longer must say so.`,
		}),
	),
});

export const bashToolSystemPromptContribution = {
	snippet: "Execute bash commands (ls, grep, find, etc.)",
	guidelines: ["You can inspect PI_* environment variables for current model and session details."],
} as const;

export type BashToolInput = Static<typeof bashSchema>;

/**
 * Result for programmatic callers such as codemode scripts. A non-zero exit code is an error result for the model, but scripts still resolve to this value.
 * `output` is not limited like the model-facing output: callers decide how much of it reaches the model.
 */
const bashOutputSchema = Type.Object({
	output: Type.String({ description: "Combined stdout and stderr, possibly truncated" }),
	truncated: Type.Boolean(),
	full_output_path: Type.Optional(Type.String({ description: "Full output, when truncated" })),
	full_output_error: Type.Optional(
		Type.String({ description: "Why the full output could not be saved, when truncated and saving failed" }),
	),
	exit_code: Type.Number(),
	wall_time_seconds: Type.Number(),
});

export type BashToolOutput = Static<typeof bashOutputSchema>;

export interface BashToolDetails {
	truncation?: TruncationResult;
	fullOutputPath?: string;
	/** Why the full output could not be saved to a temp file, when it could not. */
	fullOutputError?: string;
}

/**
 * Pluggable operations for the bash tool.
 * Override these to delegate command execution to remote systems (for example SSH).
 */
export interface BashOperations {
	/**
	 * Execute a command and stream output.
	 * @param command The command to execute
	 * @param cwd Working directory
	 * @param options Execution options
	 * @returns Promise resolving to the exit code. Report signal terminations as 128 + signal number;
	 * a null exit code is treated as a failed command.
	 */
	exec: (
		command: string,
		cwd: string,
		options: {
			onData: (data: Buffer) => void;
			signal?: AbortSignal;
			timeout?: number;
			env?: NodeJS.ProcessEnv;
		},
	) => Promise<{ exitCode: number | null; handoff?: ForegroundBashHandoff }>;
}

/**
 * Timeout of the local shell backend. Its message keeps the `timeout:<seconds>` form custom operations throw.
 * `shellExit` is set when the shell itself exited before the deadline, so the tool was only still waiting
 * because background processes kept writing to the inherited stdout/stderr pipes (#11613).
 */
class ShellTimeoutError extends Error {
	readonly shellExit: { exitCode: number; afterSeconds: number } | undefined;

	constructor(timeout: number | undefined, shellExit: { exitCode: number; afterSeconds: number } | undefined) {
		super(`timeout:${timeout}`);
		this.shellExit = shellExit;
	}
}

/** Characters of the output tail kept for a yielded foreground command's partial-output report. */
const FOREGROUND_TAIL_MAX_CHARS = 8 * 1024;

/** What a yielded foreground command hands back to its foreground tool call. */
export interface ForegroundBashHandoff {
	taskId: string;
	pid: number | undefined;
	/** Bounded tail of the output the foreground call had read when it yielded. */
	partialOutput: string;
}

/** A live foreground shell child, as passed to the registered adopter. */
export interface ForegroundBashProcess {
	readonly command: string;
	readonly cwd: string;
	readonly pid: number | undefined;
	readonly child: ChildProcess;
	/** Bounded tail of the output read so far. */
	readonly partialOutput: string;
}

/**
 * Takes ownership of a live foreground child without killing it. It must attach its own stdout and
 * stderr listeners synchronously before returning, so no output is dropped between the hand-off and
 * the foreground call letting go. Returns the id of the background task it created.
 */
export type ForegroundBashAdopter = (process: ForegroundBashProcess) => { taskId: string };

export type ForegroundBashYieldResult =
	| { backgrounded: true; taskId: string; pid: number | undefined; command: string; partialOutput: string }
	| { backgrounded: false; reason: string };

interface ActiveForegroundBash {
	readonly command: string;
	readonly cwd: string;
	readonly child: ChildProcess;
	readonly startedAt: number;
	tail(): string;
	handOff(handoff: ForegroundBashHandoff): void;
}

interface ForegroundBashHook {
	adopter: ForegroundBashAdopter | undefined;
	active: ActiveForegroundBash[];
	onChange: (() => void) | undefined;
}

// Keyed on the global registry so every loaded copy of this module shares one adopter and one list.
const FOREGROUND_BASH_HOOK_KEY = Symbol.for("pi.coding-agent.foreground-bash");

function foregroundBashHook(): ForegroundBashHook {
	const holder = globalThis as typeof globalThis & { [FOREGROUND_BASH_HOOK_KEY]?: ForegroundBashHook };
	holder[FOREGROUND_BASH_HOOK_KEY] ??= { adopter: undefined, active: [], onChange: undefined };
	return holder[FOREGROUND_BASH_HOOK_KEY];
}

/** Register the owner that adopts yielded foreground commands. Pass undefined to unregister. */
export function setForegroundBashAdopter(adopter: ForegroundBashAdopter | undefined): void {
	foregroundBashHook().adopter = adopter;
}

/** Register a listener told whenever a foreground bash command starts or stops. Pass undefined to unregister. */
export function setForegroundBashChangeListener(listener: (() => void) | undefined): void {
	foregroundBashHook().onChange = listener;
}

/** True while a foreground bash command is running and a background owner can adopt it (Ctrl+B target). */
export function isForegroundBashBackgroundable(): boolean {
	const hook = foregroundBashHook();
	return hook.adopter !== undefined && hook.active.length > 0;
}

/** Epoch ms when the most recent backgroundable foreground bash command started, or undefined. */
export function getForegroundBashStartedAt(): number | undefined {
	const hook = foregroundBashHook();
	if (hook.adopter === undefined) return undefined;
	return hook.active.at(-1)?.startedAt;
}

/**
 * Detach the most recent running foreground bash command into the registered adopter without killing
 * it. The foreground tool call resolves at once with the task id and the partial output.
 */
export function yieldForegroundBash(): ForegroundBashYieldResult {
	const hook = foregroundBashHook();
	const entry = hook.active.at(-1);
	if (!entry) {
		return { backgrounded: false, reason: "no foreground bash command is running" };
	}
	if (!hook.adopter) {
		return { backgrounded: false, reason: "no background task owner is registered" };
	}
	const { child } = entry;
	if (child.exitCode !== null || child.signalCode !== null) {
		return { backgrounded: false, reason: "the foreground command has already exited" };
	}
	const partialOutput = entry.tail();
	let taskId: string;
	try {
		({ taskId } = hook.adopter({ command: entry.command, cwd: entry.cwd, child, pid: child.pid, partialOutput }));
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { backgrounded: false, reason: `background task adopter failed: ${message}` };
	}
	entry.handOff({ taskId, pid: child.pid, partialOutput });
	return { backgrounded: true, taskId, pid: child.pid, command: entry.command, partialOutput };
}

/** Shared process execution used by the built-in shell tools. */
export function createLocalShellOperations(
	shellName: string,
	resolveShellConfig: () => ShellConfig,
	options?: { defaultTimeoutSeconds?: number },
): BashOperations {
	const defaultTimeoutSeconds = options?.defaultTimeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
	return {
		exec: async (command, cwd, { onData, signal, timeout, env }) => {
			// Every command is bounded: a caller that names no timeout gets the default, so no
			// shell command can hold a turn open indefinitely.
			const timeoutMs = resolveTimeoutMs(timeout, defaultTimeoutSeconds);
			if (signal?.aborted) {
				throw new Error("aborted");
			}
			const shellConfig = resolveShellConfig();
			try {
				await fsAccess(cwd, constants.F_OK);
			} catch {
				throw new Error(`Working directory does not exist: ${cwd}\nCannot execute ${shellName} commands.`);
			}

			const transport = shellConfig.commandTransport ?? "argv";
			const commandFromStdin = transport === "stdin";
			const shellEnv = env ?? getShellEnv();
			const child = spawn(
				shellConfig.shell,
				transport === "argv" ? [...shellConfig.args, command] : shellConfig.args,
				{
					cwd,
					detached: process.platform !== "win32",
					env: transport === "env" ? { ...shellEnv, [SHELL_COMMAND_ENV_VAR]: command } : shellEnv,
					stdio: [commandFromStdin ? "pipe" : "ignore", "pipe", "pipe"],
					windowsHide: true,
				},
			);
			// The shell runs once spawn() returns: its run time and the deadline count from here, not from after the
			// setup below, and not the work of spawn() itself.
			const startedAt = performance.now();
			if (commandFromStdin) {
				child.stdin?.on("error", () => {});
				child.stdin?.end(command);
			}
			if (child.pid) trackDetachedChildPid(child.pid);
			let shellExitedAfterMs: number | undefined;
			child.once("exit", () => {
				shellExitedAfterMs = performance.now() - startedAt;
			});
			let timedOut = false;
			let exitedBeforeDeadlineAfterMs: number | undefined;
			let timeoutHandle: NodeJS.Timeout | undefined;
			let tail = "";
			const onChunk = (data: Buffer) => {
				tail += data.toString("utf-8");
				if (tail.length > 2 * FOREGROUND_TAIL_MAX_CHARS) {
					tail = tail.slice(-FOREGROUND_TAIL_MAX_CHARS);
				}
				onData(data);
			};
			let handedOffSync = false;
			const onAbort = () => {
				if (handedOffSync) return;
				if (child.pid) killProcessTree(child.pid);
			};
			let handOff: (handoff: ForegroundBashHandoff) => void = () => {};
			const handedOff = new Promise<ForegroundBashHandoff>((resolve) => {
				handOff = resolve;
			});
			let cleaned = false;
			let entry!: ActiveForegroundBash;
			// Releases this call's listeners and timers. A yielded child keeps running: nothing here kills it.
			const cleanup = () => {
				if (cleaned) return;
				cleaned = true;
				if (child.pid) untrackDetachedChildPid(child.pid);
				if (timeoutHandle) clearTimeout(timeoutHandle);
				if (signal) signal.removeEventListener("abort", onAbort);
				child.stdout?.off("data", onChunk);
				child.stderr?.off("data", onChunk);
				const hook = foregroundBashHook();
				hook.active = hook.active.filter((active) => active !== entry);
				hook.onChange?.();
			};
			entry = {
				command,
				cwd,
				child,
				startedAt: Date.now(),
				tail: () => tail,
				handOff: (h) => {
					// Detach abort/timeout/stdio synchronously before yieldForegroundBash() returns so an
					// immediate abort (such as Ctrl+Enter steering) cannot SIGKILL the adopted child.
					handedOffSync = true;
					cleanup();
					handOff(h);
				},
			};

			try {
				// Set timeout if provided.
				if (timeoutMs !== undefined) {
					timeoutHandle = setTimeout(
						() => {
							timedOut = true;
							exitedBeforeDeadlineAfterMs = shellExitedAfterMs;
							// Also when the shell already exited: on Unix the group kill still reaches background
							// processes holding the pipes. Windows cannot find them once the shell pid is gone.
							if (child.pid) killProcessTree(child.pid);
						},
						timeoutMs - (performance.now() - startedAt),
					);
				}
				// Stream stdout and stderr.
				child.stdout?.on("data", onChunk);
				child.stderr?.on("data", onChunk);
				// Handle abort signal by killing the entire process tree.
				if (signal) {
					if (signal.aborted) onAbort();
					else signal.addEventListener("abort", onAbort, { once: true });
				}
				const startedHook = foregroundBashHook();
				startedHook.active.push(entry);
				startedHook.onChange?.();
				// Handle shell spawn errors and wait for the process to terminate without hanging
				// on inherited stdio handles held by detached descendants. A yield wins the race and
				// leaves the child running under its adopter.
				const outcome = await Promise.race([
					waitForChildProcess(child).then((exitCode) => ({ exitCode, handoff: undefined })),
					handedOff.then((handoff) => ({ exitCode: null as number | null, handoff })),
				]);
				if (outcome.handoff) {
					return { exitCode: null, handoff: outcome.handoff };
				}
				const exitCode = outcome.exitCode;
				if (signal?.aborted) {
					throw new Error("aborted");
				}
				// A signal-killed shell has no exit code. Use the standard shell convention so
				// callers do not mistake the termination for a successful command.
				const signalCode = child.signalCode;
				const resolvedExitCode = exitCode ?? (signalCode ? 128 + (osConstants.signals[signalCode] ?? 0) : 1);
				if (timedOut) {
					throw new ShellTimeoutError(
						timeout ?? defaultTimeoutSeconds,
						exitedBeforeDeadlineAfterMs !== undefined
							? { exitCode: resolvedExitCode, afterSeconds: Math.round(exitedBeforeDeadlineAfterMs / 100) / 10 }
							: undefined,
					);
				}
				return { exitCode: resolvedExitCode };
			} finally {
				cleanup();
			}
		},
	};
}

/**
 * Create bash operations using pi's built-in local shell execution backend.
 *
 * This is useful for extensions that intercept user_bash and still want pi's
 * standard local shell behavior while wrapping or rewriting commands.
 */
export function createLocalBashOperations(options?: {
	shellPath?: string;
	/** Bound for a command that names no timeout, in seconds. Default: {@link DEFAULT_TIMEOUT_SECONDS}. */
	defaultTimeoutSeconds?: number;
}): BashOperations {
	return createLocalShellOperations(
		"bash",
		cacheShellConfig(() => getShellConfig(options?.shellPath)),
		{
			defaultTimeoutSeconds: options?.defaultTimeoutSeconds,
		},
	);
}

export interface BashSpawnContext {
	command: string;
	cwd: string;
	env: NodeJS.ProcessEnv;
}

export type BashSpawnHook = (context: BashSpawnContext) => BashSpawnContext;

function resolveSpawnContext(
	command: string,
	cwd: string,
	spawnHook: BashSpawnHook | undefined,
	exposeSessionEnvironment: boolean,
	ctx: ExtensionContext | undefined,
): BashSpawnContext {
	const env = { ...getShellEnv() };
	delete env.PI_SESSION_ID;
	delete env.PI_SESSION_FILE;
	delete env.PI_PROVIDER;
	delete env.PI_MODEL;
	delete env.PI_REASONING_LEVEL;
	if (exposeSessionEnvironment && ctx) {
		const model = ctx.model;
		env.PI_SESSION_ID = ctx.sessionManager.getSessionId();
		const sessionFile = ctx.sessionManager.getSessionFile();
		if (sessionFile) env.PI_SESSION_FILE = sessionFile;
		if (model) {
			env.PI_PROVIDER = model.provider;
			env.PI_MODEL = model.id;
		}
		if (ctx.thinkingLevel) env.PI_REASONING_LEVEL = ctx.thinkingLevel;
	}
	const baseContext: BashSpawnContext = { command, cwd, env };
	return spawnHook ? spawnHook(baseContext) : baseContext;
}

export interface BashToolOptions {
	/** Custom operations for command execution. Default: local shell */
	operations?: BashOperations;
	/** Command prefix prepended to every command (for example shell setup commands) */
	commandPrefix?: string;
	/** Optional explicit shell path from settings */
	shellPath?: string;
	/** Expose current Pi session metadata as PI_* environment variables. Default: true */
	exposeSessionEnvironment?: boolean;
	/** Hook to adjust command, cwd, or env before execution */
	spawnHook?: BashSpawnHook;
	/**
	 * Bound for a call that names no `timeout`, in seconds. Default: {@link DEFAULT_TIMEOUT_SECONDS}.
	 * A test or an embedder sets it to observe the bound without waiting ten minutes.
	 */
	defaultTimeoutSeconds?: number;
}

export type BashRenderState = {
	startedAt: number | undefined;
	endedAt: number | undefined;
	interval: NodeJS.Timeout | undefined;
};

export interface ShellToolConfig {
	name: string;
	label: string;
	shellName: string;
	prompt: string;
	promptSnippet: string;
	promptGuidelines?: readonly string[];
	tempFilePrefix: string;
}

export function createShellToolDefinition(
	cwd: string,
	config: ShellToolConfig,
	options?: BashToolOptions,
): ToolDefinition<typeof bashSchema, BashToolDetails | undefined, BashRenderState> {
	const defaultTimeoutSeconds = options?.defaultTimeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
	const ops =
		options?.operations ?? createLocalBashOperations({ shellPath: options?.shellPath, defaultTimeoutSeconds });
	const commandPrefix = options?.commandPrefix;
	const exposeSessionEnvironment = options?.exposeSessionEnvironment ?? true;
	const spawnHook = options?.spawnHook;
	return {
		name: config.name,
		label: config.label,
		description: `Execute a ${config.shellName} command in the current working directory. Returns stdout and stderr. Output is truncated to last ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). If truncated, full output is saved to a temp file. A command is killed and reported as timed out at its timeout, which defaults to ${defaultTimeoutSeconds} seconds; pass a longer timeout for a command that needs one.`,
		promptSnippet: config.promptSnippet,
		promptGuidelines: exposeSessionEnvironment && config.promptGuidelines ? [...config.promptGuidelines] : undefined,
		parameters: bashSchema,
		outputSchema: bashOutputSchema,
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		async execute(
			_toolCallId,
			{ command, timeout }: { command: string; timeout?: number },
			signal?: AbortSignal,
			onUpdate?,
			ctx?: ExtensionContext,
		) {
			// The bound this call runs under. Resolved here, not inside the operations, so the report
			// can say whether the model chose it or the default applied.
			const timeoutSeconds = timeout ?? defaultTimeoutSeconds;
			const resolvedCommand = commandPrefix ? `${commandPrefix}\n${command}` : command;
			const spawnContext = resolveSpawnContext(
				resolvedCommand,
				ctx?.cwd || cwd,
				spawnHook,
				exposeSessionEnvironment,
				ctx,
			);
			const output = new OutputAccumulator({ tempFilePrefix: config.tempFilePrefix });
			let acceptingOutput = true;
			let updateTimer: NodeJS.Timeout | undefined;
			let updateDirty = false;
			let lastUpdateAt = 0;

			const emitOutputUpdate = () => {
				if (!onUpdate || !updateDirty) return;
				updateDirty = false;
				lastUpdateAt = Date.now();
				const snapshot = output.snapshot({ persistIfTruncated: true });
				onUpdate({
					content: [{ type: "text", text: snapshot.content || "" }],
					details: {
						truncation: snapshot.truncation.truncated ? snapshot.truncation : undefined,
						...outputFileDetails(snapshot),
					},
				});
			};

			const clearUpdateTimer = () => {
				if (updateTimer) {
					clearTimeout(updateTimer);
					updateTimer = undefined;
				}
			};

			const scheduleOutputUpdate = () => {
				if (!onUpdate) return;
				updateDirty = true;
				const delay = BASH_UPDATE_THROTTLE_MS - (Date.now() - lastUpdateAt);
				if (delay <= 0) {
					clearUpdateTimer();
					emitOutputUpdate();
					return;
				}
				updateTimer ??= setTimeout(() => {
					updateTimer = undefined;
					emitOutputUpdate();
				}, delay);
			};

			if (onUpdate) {
				onUpdate({ content: [], details: undefined });
			}

			const handleData = (data: Buffer) => {
				if (!acceptingOutput) return;
				output.append(data);
				scheduleOutputUpdate();
			};

			const finishOutput = async () => {
				acceptingOutput = false;
				output.finish();
				clearUpdateTimer();
				emitOutputUpdate();
				// The file path is only final after closing: a write can still fail while the file flushes.
				await output.closeTempFile();
				return output.snapshot({ persistIfTruncated: true });
			};

			const formatOutput = (snapshot: OutputSnapshot, emptyText = "(no output)") => {
				const truncation = snapshot.truncation;
				let text = snapshot.content || emptyText;
				let details: BashToolDetails | undefined;
				if (truncation.truncated) {
					details = { truncation, ...outputFileDetails(snapshot) };
					const file = snapshot.fullOutputFile;
					const fullOutput =
						file?.kind === "failed"
							? `Could not save the full output: ${file.error}`
							: `Full output: ${file?.path}`;
					const startLine = truncation.totalLines - truncation.outputLines + 1;
					const endLine = truncation.totalLines;
					if (truncation.lastLinePartial) {
						const lastLineSize = formatSize(output.getLastLineBytes());
						text += `\n\n[Showing last ${formatSize(truncation.outputBytes)} of line ${startLine} (line is ${lastLineSize}). ${fullOutput}]`;
					} else if (truncation.truncatedBy === "lines") {
						text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines}. ${fullOutput}]`;
					} else {
						text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines} (${formatSize(DEFAULT_MAX_BYTES)} limit). ${fullOutput}]`;
					}
				}
				return { text, details };
			};

			const appendStatus = (text: string, status: string) => `${text ? `${text}\n\n` : ""}${status}`;
			const startedAt = performance.now();

			try {
				let exitCode: number | null;
				try {
					const result = await ops.exec(spawnContext.command, spawnContext.cwd, {
						onData: handleData,
						signal,
						timeout: timeoutSeconds,
						env: spawnContext.env,
					});
					if (result.handoff) {
						// The command runs on under its adopter; this call answers now with where it went.
						clearUpdateTimer();
						await finishOutput();
						const { taskId, pid, partialOutput } = result.handoff;
						return {
							content: [
								{
									type: "text",
									text: `Moved to background task ${taskId} (PID ${pid ?? "unknown"}, still running; will wake when complete).\nOutput so far:\n${partialOutput}`,
								},
							],
							details: undefined,
						};
					}
					exitCode = result.exitCode;
				} catch (err) {
					const snapshot = await finishOutput();
					const { text } = formatOutput(snapshot, "");
					if (err instanceof Error && err.message === "aborted") {
						throw new Error(appendStatus(text, "Command aborted"));
					}
					if (err instanceof Error && err.message.startsWith("timeout:")) {
						const timeoutSecs = err.message.split(":")[1];
						const bound =
							timeout === undefined ? " (the default bound; pass an explicit timeout for a longer one)" : "";
						let status = `Command timed out after ${timeoutSecs} seconds${bound}`;
						if (err instanceof ShellTimeoutError && err.shellExit) {
							// Both facts matter: the command's real result, and that its background processes
							// were still writing output when the timeout hit (#11613).
							status += `. The shell exited with code ${err.shellExit.exitCode} after ${err.shellExit.afterSeconds} seconds, but background processes it started kept writing output until the timeout.`;
						}
						throw new Error(appendStatus(text, status));
					}
					throw err;
				}

				const snapshot = await finishOutput();
				const { text: outputText, details } = formatOutput(snapshot);
				if (exitCode === null) {
					throw new Error(appendStatus(outputText, "Command terminated without an exit code"));
				}
				const wallTimeSeconds = Math.round((performance.now() - startedAt) / 100) / 10;
				const fullOutput = await output.readFullOutput(STRUCTURED_OUTPUT_MAX_BYTES);
				const structuredContent: BashToolOutput = {
					output: fullOutput.content,
					truncated: fullOutput.truncated,
					...(fullOutput.truncated && snapshot.fullOutputFile?.kind === "saved"
						? { full_output_path: snapshot.fullOutputFile.path }
						: {}),
					...(fullOutput.truncated && snapshot.fullOutputFile?.kind === "failed"
						? { full_output_error: snapshot.fullOutputFile.error }
						: {}),
					exit_code: exitCode,
					wall_time_seconds: wallTimeSeconds,
				};
				if (exitCode !== 0) {
					return {
						content: [{ type: "text", text: appendStatus(outputText, `Command exited with code ${exitCode}`) }],
						details,
						structuredContent,
						isError: true,
					};
				}
				return { content: [{ type: "text", text: outputText }], details, structuredContent };
			} finally {
				clearUpdateTimer();
			}
		},
		...createShellRenderers(config.prompt),
	};
}

/** Where a snapshot's full output went: its file, or why it could not be saved. */
function outputFileDetails(snapshot: OutputSnapshot): Pick<BashToolDetails, "fullOutputPath" | "fullOutputError"> {
	const file = snapshot.fullOutputFile;
	if (file === undefined) return {};
	return file.kind === "saved" ? { fullOutputPath: file.path } : { fullOutputError: file.error };
}

const bashToolConfig: ShellToolConfig = {
	name: "bash",
	label: "bash",
	shellName: "bash",
	prompt: "$",
	promptSnippet: bashToolSystemPromptContribution.snippet,
	promptGuidelines: bashToolSystemPromptContribution.guidelines,
	tempFilePrefix: "pi-bash",
};

export function createBashToolDefinition(
	cwd: string,
	options?: BashToolOptions,
): ToolDefinition<typeof bashSchema, BashToolDetails | undefined, BashRenderState> {
	return createShellToolDefinition(cwd, bashToolConfig, options);
}

export function createBashTool(cwd: string, options?: BashToolOptions): TypeBoxAgentTool<typeof bashSchema> {
	const definition = createBashToolDefinition(cwd, options);
	const tool = wrapToolDefinition(definition);
	Object.assign(tool, {
		promptSnippet: definition.promptSnippet,
		promptGuidelines: definition.promptGuidelines,
	});
	return tool;
}
