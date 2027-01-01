import type { AssistantMessage, ImageContent } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionShutdownEvent } from "../src/index.ts";
import { runPrintMode } from "../src/modes/print-mode.ts";

type EmitEvent = SessionShutdownEvent;

type FakeExtensionRunner = {
	hasHandlers: (eventType: string) => boolean;
	emit: ReturnType<typeof vi.fn<(event: EmitEvent) => Promise<void>>>;
	hasSessionHolds: () => boolean;
	waitForSessionHolds: () => Promise<void>;
};

type FakeSession = {
	sessionManager: { getHeader: () => object | undefined; setDehydrateOnCompaction: ReturnType<typeof vi.fn> };
	agent: { waitForIdle: () => Promise<void>; subscribe: ReturnType<typeof vi.fn> };
	state: { messages: AssistantMessage[] };
	extensionRunner: FakeExtensionRunner;
	bindExtensions: ReturnType<typeof vi.fn>;
	subscribe: ReturnType<typeof vi.fn>;
	prompt: ReturnType<typeof vi.fn>;
	reload: ReturnType<typeof vi.fn>;
	waitForIdle: () => Promise<void>;
	isIdle: boolean;
};

type FakeRuntimeHost = {
	session: FakeSession;
	holds: Set<{ promise: Promise<void>; release: () => void }>;
	newSession: ReturnType<typeof vi.fn>;
	fork: ReturnType<typeof vi.fn>;
	switchSession: ReturnType<typeof vi.fn>;
	dispose: ReturnType<typeof vi.fn>;
	setRebindSession: ReturnType<typeof vi.fn>;
};

function createAssistantMessage(options?: {
	text?: string;
	stopReason?: AssistantMessage["stopReason"];
	errorMessage?: string;
}): AssistantMessage {
	return {
		role: "assistant",
		content: options?.text ? [{ type: "text", text: options.text }] : [],
		api: "openai-responses",
		provider: "openai",
		model: "gpt-4o-mini",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: options?.stopReason ?? "stop",
		errorMessage: options?.errorMessage,
		timestamp: Date.now(),
	};
}

function createRuntimeHost(assistantMessage: AssistantMessage): FakeRuntimeHost {
	const holds = new Set<{ promise: Promise<void>; release: () => void }>();
	const extensionRunner: FakeExtensionRunner = {
		hasHandlers: (eventType: string) => eventType === "session_shutdown",
		emit: vi.fn(async () => {}),
		hasSessionHolds: () => holds.size > 0,
		waitForSessionHolds: async () => {
			while (holds.size > 0) {
				await Promise.all([...holds].map((hold) => hold.promise));
			}
		},
	};

	const state = { messages: [assistantMessage] };

	const session: FakeSession = {
		sessionManager: { getHeader: () => undefined, setDehydrateOnCompaction: vi.fn() },
		agent: { waitForIdle: async () => {}, subscribe: vi.fn(() => () => {}) },
		state,
		extensionRunner,
		bindExtensions: vi.fn(async () => {}),
		subscribe: vi.fn(() => () => {}),
		prompt: vi.fn(async () => {}),
		reload: vi.fn(async () => {}),
		waitForIdle: async () => {},
		isIdle: true,
	};

	return {
		session,
		holds,
		newSession: vi.fn(async () => undefined),
		fork: vi.fn(async () => ({ selectedText: "" })),
		switchSession: vi.fn(async () => undefined),
		dispose: vi.fn(async () => {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		}),
		setRebindSession: vi.fn(),
	};
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("runPrintMode", () => {
	it("emits session_shutdown in text mode", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "done" }));
		const { session } = runtimeHost;
		const images: ImageContent[] = [{ type: "image", mimeType: "image/png", data: "abc" }];

		const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "text",
			initialMessage: "Say done",
			initialImages: images,
		});

		expect(exitCode).toBe(0);
		expect(session.prompt).toHaveBeenCalledWith("Say done", { images });
		expect(session.extensionRunner.emit).toHaveBeenCalledTimes(1);
		expect(session.extensionRunner.emit).toHaveBeenCalledWith({ type: "session_shutdown", reason: "quit" });
	});

	it("emits session_shutdown in json mode", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "done" }));
		const { session } = runtimeHost;

		const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "json",
			messages: ["hello"],
		});

		expect(exitCode).toBe(0);
		expect(session.prompt).toHaveBeenCalledWith("hello");
		expect(session.extensionRunner.emit).toHaveBeenCalledTimes(1);
		expect(session.extensionRunner.emit).toHaveBeenCalledWith({ type: "session_shutdown", reason: "quit" });
	});

	it("emits session_shutdown and returns non-zero on assistant error", async () => {
		const runtimeHost = createRuntimeHost(
			createAssistantMessage({ stopReason: "error", errorMessage: "provider failure" }),
		);
		const { session } = runtimeHost;
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "text",
		});

		expect(exitCode).toBe(1);
		expect(errorSpy).toHaveBeenCalledWith("provider failure");
		expect(session.extensionRunner.emit).toHaveBeenCalledTimes(1);
		expect(session.extensionRunner.emit).toHaveBeenCalledWith({ type: "session_shutdown", reason: "quit" });
	});

	it("returns non-zero in json mode when terminal assistant message has stopReason error", async () => {
		const runtimeHost = createRuntimeHost(
			createAssistantMessage({ stopReason: "error", errorMessage: "400 invalid_request_body" }),
		);
		const { session } = runtimeHost;
		session.sessionManager.getHeader = () => ({ type: "session", version: 3, id: "s1" });
		const stdoutChunks: string[] = [];
		vi.spyOn(process.stdout, "write").mockImplementation(((
			chunk: string | Uint8Array,
			encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
			cb?: (err?: Error | null) => void,
		) => {
			stdoutChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
			const done = typeof encodingOrCb === "function" ? encodingOrCb : cb;
			done?.(null);
			return true;
		}) as never);
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "json",
			messages: ["hello"],
		});

		expect(exitCode).toBe(1);
		expect(errorSpy).not.toHaveBeenCalled();
		const lines = stdoutChunks.join("").trim().split("\n").filter(Boolean);
		expect(lines.length).toBeGreaterThan(0);
		for (const line of lines) {
			expect(() => JSON.parse(line)).not.toThrow();
		}
		expect(session.extensionRunner.emit).toHaveBeenCalledWith({ type: "session_shutdown", reason: "quit" });
	});

	it("returns non-zero in json mode when terminal assistant message has stopReason aborted", async () => {
		const runtimeHost = createRuntimeHost(
			createAssistantMessage({ stopReason: "aborted", errorMessage: "Request was aborted" }),
		);
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "json",
			messages: ["hello"],
		});

		expect(exitCode).toBe(1);
		expect(errorSpy).not.toHaveBeenCalled();
	});

	it("returns non-zero in json mode when session.prompt throws", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "unused" }));
		runtimeHost.session.prompt.mockRejectedValueOnce(new Error("boom"));
		const stdoutChunks: string[] = [];
		vi.spyOn(process.stdout, "write").mockImplementation(((
			chunk: string | Uint8Array,
			encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
			cb?: (err?: Error | null) => void,
		) => {
			stdoutChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
			const done = typeof encodingOrCb === "function" ? encodingOrCb : cb;
			done?.(null);
			return true;
		}) as never);

		const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "json",
			messages: ["hello"],
		});

		expect(exitCode).toBe(1);
		const lines = stdoutChunks.join("").trim().split("\n").filter(Boolean);
		expect(lines.map((line) => JSON.parse(line))).toContainEqual({ type: "error", message: "boom" });
	});

	it("waits for an extension hold before printing and exiting", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "first turn" }));
		const { session, holds } = runtimeHost;

		// A tool call inside the turn took a hold: the extension still owes the session a turn.
		let release!: () => void;
		const promise = new Promise<void>((resolve) => {
			release = resolve;
		});
		const hold = { promise, release: () => {} };
		holds.add(hold);

		let settled = false;
		const run = runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "text",
			initialMessage: "start",
		}).finally(() => {
			settled = true;
		});

		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(settled).toBe(false);
		expect(session.extensionRunner.emit).not.toHaveBeenCalled();

		holds.delete(hold);
		release();
		expect(await run).toBe(0);
		expect(session.extensionRunner.emit).toHaveBeenCalledTimes(1);
	});

	// #10799
	it("warns on stderr and returns non-zero when the response was truncated", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ stopReason: "length" }));
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "text",
		});

		expect(exitCode).toBe(1);
		expect(errorSpy).toHaveBeenCalled();
	});

	// A signal during the final disposal used to hit no handler and kill pi mid-dispose.
	it("waits for the final disposal when SIGTERM arrives during it, and exits on a repeated SIGTERM", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "done" }));
		let finishDispose = () => {};
		runtimeHost.dispose.mockImplementation(
			() =>
				new Promise<void>((resolve) => {
					finishDispose = resolve;
				}),
		);
		const listenersBefore = process.listenerCount("SIGTERM");

		const run = runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "text",
			initialMessage: "Say done",
		});
		await vi.waitFor(() => expect(runtimeHost.dispose).toHaveBeenCalledTimes(1));
		expect(process.listenerCount("SIGTERM")).toBe(listenersBefore + 1);

		process.emit("SIGTERM");
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(exitSpy).not.toHaveBeenCalled();
		expect(runtimeHost.dispose).toHaveBeenCalledTimes(1);

		process.emit("SIGTERM");
		expect(exitSpy).toHaveBeenCalledWith(143);

		finishDispose();
		await run;
		expect(process.listenerCount("SIGTERM")).toBe(listenersBefore);
	});

	// Windows emits SIGHUP when the console window is closed. pi used to listen for it only on POSIX,
	// so closing the window skipped session_shutdown and left the bash tool's processes running.
	it("disposes and exits on SIGHUP on Windows", async () => {
		const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
		Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
		try {
			const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
			const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "done" }));
			let finishPrompt = () => {};
			runtimeHost.session.prompt.mockImplementation(
				() =>
					new Promise<void>((resolve) => {
						finishPrompt = resolve;
					}),
			);
			const listenersBefore = process.listenerCount("SIGHUP");

			const run = runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
				mode: "text",
				initialMessage: "Say done",
			});
			await vi.waitFor(() => expect(runtimeHost.session.prompt).toHaveBeenCalledTimes(1));
			expect(process.listenerCount("SIGHUP")).toBe(listenersBefore + 1);

			process.emit("SIGHUP");
			await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(129));
			expect(runtimeHost.session.extensionRunner.emit).toHaveBeenCalledWith({
				type: "session_shutdown",
				reason: "quit",
			});

			finishPrompt();
			await run;
			expect(process.listenerCount("SIGHUP")).toBe(listenersBefore);
		} finally {
			if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
		}
	});
});
