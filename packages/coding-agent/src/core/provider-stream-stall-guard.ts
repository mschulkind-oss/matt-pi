import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEvent,
	type AssistantMessageEventStream,
	createAssistantMessageEventStream,
	inheritStreamBodyCompletion,
	type Model,
} from "@earendil-works/pi-ai";
import { MAX_HTTP_IDLE_TIMEOUT_MS } from "@earendil-works/pi-ai/utils/http-idle-timeout";

/** Longest wait for a model response's first event, in milliseconds. */
export const DEFAULT_STREAM_FIRST_BYTE_TIMEOUT_MS = 45_000;
/** Longest silence between a model response's events after the first, in milliseconds. */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 60_000;

/**
 * The two stall limits for one provider response. A limit of `0` is disabled.
 *
 * "First byte" is approximated by the first normalized event the adapter emits. Adapters do not
 * yet report raw transport bytes, so a keepalive that carries no event does not reset the idle
 * limit.
 */
export interface StreamStallLimits {
	firstByteTimeoutMs: number;
	idleTimeoutMs: number;
}

export const DEFAULT_STREAM_STALL_LIMITS: StreamStallLimits = {
	firstByteTimeoutMs: DEFAULT_STREAM_FIRST_BYTE_TIMEOUT_MS,
	idleTimeoutMs: DEFAULT_STREAM_IDLE_TIMEOUT_MS,
};

export interface StreamStallGuardOptions {
	model: Model<Api>;
	limits: StreamStallLimits;
	/** Aborts the provider request, so its connection closes. */
	abortProvider: () => void;
}

type StallLabel = "first" | "idle";

function stallErrorText(label: StallLabel, timeoutMs: number): string {
	return label === "first"
		? `Provider stream timed out: no response after ${timeoutMs}ms (streamFirstByteTimeoutMs)`
		: `Provider stream timed out: no data for ${timeoutMs}ms (streamIdleTimeoutMs)`;
}

function emptyAssistantMessage(model: Model<Api>): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

/**
 * Wrap a provider's response stream so a silent response ends with a retryable error.
 *
 * The wrapper times the gap before the first event and the gap between later events. When a gap
 * passes the limit, it ends the response with an `error` event whose text contains "timed out" (the
 * retryable pattern in `retry.ts`) and keeps the partial message received so far. It then calls
 * `abortProvider` so the connection closes. The provider's own report afterward is discarded.
 *
 * The provider's abort signal is not used for this, because an adapter may report a stall as
 * `aborted`, and an aborted response is not retried.
 */
export function guardProviderStream(
	inner: AssistantMessageEventStream,
	options: StreamStallGuardOptions,
): AssistantMessageEventStream {
	const out = createAssistantMessageEventStream();
	// The caller reads body-completion state from the stream it was given. Pass that state through
	// to the wrapper, so wrapping does not change what the caller sees.
	void inheritStreamBodyCompletion(out, inner as object);
	const { limits } = options;
	let partial = emptyAssistantMessage(options.model);
	let timer: ReturnType<typeof setTimeout> | undefined;
	let finished = false;
	let label: StallLabel = "first";
	// Counts events, so a timer that fires after a late event can tell it is stale.
	let activity = 0;

	const clear = (): void => {
		if (timer !== undefined) clearTimeout(timer);
		timer = undefined;
	};

	const arm = (ms: number, next: StallLabel): void => {
		clear();
		label = next;
		if (ms <= 0 || finished) return;
		const seen = activity;
		timer = setTimeout(
			() => {
				timer = undefined;
				if (finished) return;
				// A timer can fire after the event loop stalls, while a response was delivered in
				// the meantime. Let pending I/O run once and check again before ending the response.
				setImmediate(() => {
					if (finished) return;
					if (activity !== seen) {
						arm(ms, label);
						return;
					}
					finished = true;
					out.push({
						type: "error",
						reason: "error",
						error: {
							...partial,
							stopReason: "error",
							errorMessage: stallErrorText(label, ms),
							timestamp: Date.now(),
						},
					});
					options.abortProvider();
				});
			},
			Math.min(ms, MAX_HTTP_IDLE_TIMEOUT_MS),
		);
	};

	const finish = (event: AssistantMessageEvent): void => {
		finished = true;
		clear();
		out.push(event);
	};

	arm(limits.firstByteTimeoutMs, "first");

	void (async () => {
		try {
			for await (const event of inner) {
				if (finished) break;
				activity++;
				switch (event.type) {
					case "done":
					case "error":
						finish(event);
						return;
					default:
						partial = event.partial;
						arm(limits.idleTimeoutMs, "idle");
						out.push(event);
				}
			}
			if (!finished) {
				finished = true;
				clear();
				// A provider may end with a result and no final event, as `forwardStream` in lazy.ts allows.
				out.end(await inner.result());
			}
		} catch (error) {
			if (finished) return;
			finished = true;
			clear();
			out.push({
				type: "error",
				reason: "error",
				error: { ...partial, stopReason: "error", errorMessage: String(error), timestamp: Date.now() },
			});
		}
	})();

	return out;
}
