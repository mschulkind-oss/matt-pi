import type { AssistantMessage, AssistantMessageEvent } from "../types.ts";

class FifoQueue<T> {
	private incoming: T[] = [];
	private outgoing: T[] = [];

	get length(): number {
		return this.incoming.length + this.outgoing.length;
	}

	enqueue(value: T): void {
		this.incoming.push(value);
	}

	dequeue(): T | undefined {
		if (this.outgoing.length === 0) {
			while (this.incoming.length > 0) {
				this.outgoing.push(this.incoming.pop()!);
			}
		}
		return this.outgoing.pop();
	}
}

// Generic event stream class for async iteration
export class EventStream<T, R = T> implements AsyncIterable<T> {
	private queue = new FifoQueue<T>();
	private waiting = new FifoQueue<(value: IteratorResult<T>) => void>();
	protected done = false;
	private finalResultPromise: Promise<R>;
	private resolveFinalResult!: (result: R) => void;
	private isComplete: (event: T) => boolean;
	private extractResult: (event: T) => R;

	constructor(isComplete: (event: T) => boolean, extractResult: (event: T) => R) {
		this.isComplete = isComplete;
		this.extractResult = extractResult;
		this.finalResultPromise = new Promise((resolve) => {
			this.resolveFinalResult = resolve;
		});
	}

	push(event: T): void {
		if (this.done) return;

		if (this.isComplete(event)) {
			this.done = true;
			this.resolveFinalResult(this.extractResult(event));
		}

		// Deliver to waiting consumer or queue it
		const waiter = this.waiting.dequeue();
		if (waiter) {
			waiter({ value: event, done: false });
		} else {
			this.queue.enqueue(event);
		}
	}

	end(result?: R): void {
		this.done = true;
		if (result !== undefined) {
			this.resolveFinalResult(result);
		}
		// Notify all waiting consumers that we're done
		while (this.waiting.length > 0) {
			const waiter = this.waiting.dequeue()!;
			waiter({ value: undefined as any, done: true });
		}
	}

	async *[Symbol.asyncIterator](): AsyncIterator<T> {
		while (true) {
			if (this.queue.length > 0) {
				yield this.queue.dequeue()!;
			} else if (this.done) {
				return;
			} else {
				const result = await new Promise<IteratorResult<T>>((resolve) => this.waiting.enqueue(resolve));
				if (result.done) return;
				yield result.value;
			}
		}
	}

	result(): Promise<R> {
		return this.finalResultPromise;
	}
}

/**
 * Event stream of one assistant response. It also times the response: the final message (`done` or `error` event, or
 * the result passed to `end()`) gets `durationMs`, measured with a monotonic clock from the stream's creation, unless
 * the message already has one or its `timestamp` predates the stream. A stream that forwards a response which started
 * elsewhere, such as a deferred result fetched later, therefore leaves it untimed.
 */
export class AssistantMessageEventStream extends EventStream<AssistantMessageEvent, AssistantMessage> {
	readonly #startedAt = Date.now();
	readonly #startedAtMonotonic = performance.now();

	constructor() {
		super(
			(event) => event.type === "done" || event.type === "error",
			(event) => {
				if (event.type === "done") {
					return event.message;
				} else if (event.type === "error") {
					return event.error;
				}
				throw new Error("Unexpected event type for final result");
			},
		);
	}

	override push(event: AssistantMessageEvent): void {
		if (event.type === "done") this.#time(event.message);
		else if (event.type === "error") this.#time(event.error);
		super.push(event);
	}

	override end(result?: AssistantMessage): void {
		if (result !== undefined) this.#time(result);
		super.end(result);
	}

	#time(message: AssistantMessage): void {
		if (this.done || message.durationMs !== undefined || message.timestamp < this.#startedAt) return;
		message.durationMs = Math.max(0, Math.round(performance.now() - this.#startedAtMonotonic));
	}
}

/** Factory function for AssistantMessageEventStream (for use in extensions) */
export function createAssistantMessageEventStream(): AssistantMessageEventStream {
	return new AssistantMessageEventStream();
}

export interface RegisteredStreamBodyCompletionV1 {
	readonly state: "registered";
	readonly version: 1;
	readonly body: Promise<unknown>;
	readonly settled: Promise<void>;
}

export type ResolvedStreamBodyAssociation =
	| RegisteredStreamBodyCompletionV1
	| UnsupportedStreamBodyCompletion
	| FailedStreamBodySetup;

export interface PendingStreamBodyCompletion {
	readonly state: "pending";
	readonly ready: Promise<ResolvedStreamBodyAssociation>;
}

export interface UnsupportedStreamBodyCompletion {
	readonly state: "unsupported";
}

export interface FailedStreamBodySetup {
	readonly state: "setup-failed";
}

export type StreamBodyCompletionState = ResolvedStreamBodyAssociation | PendingStreamBodyCompletion;

type StoredStreamBodyCompletion = ResolvedStreamBodyAssociation | { state: "pending" };

interface CompletionCell {
	state: StoredStreamBodyCompletion;
	ready: Promise<ResolvedStreamBodyAssociation>;
	resolveReady: (state: ResolvedStreamBodyAssociation) => void;
}

const bodyCompletions = new WeakMap<object, CompletionCell>();

function createPendingCell(): CompletionCell {
	let resolveReady!: (state: ResolvedStreamBodyAssociation) => void;
	const ready = new Promise<ResolvedStreamBodyAssociation>((resolve) => {
		resolveReady = resolve;
	});
	return { state: { state: "pending" }, ready, resolveReady };
}

function cellFor(stream: object): CompletionCell {
	let cell = bodyCompletions.get(stream);
	if (!cell) {
		cell = createPendingCell();
		bodyCompletions.set(stream, cell);
	}
	return cell;
}

function settle(cell: CompletionCell, state: ResolvedStreamBodyAssociation): void {
	if (cell.state.state !== "pending") return;
	const immutable = Object.freeze(state);
	cell.state = immutable;
	cell.resolveReady(immutable);
}

/** Associates an adapter's returned stream with its actual body and awaited cleanup. */
export function registerStreamBodyCompletion(
	stream: AssistantMessageEventStream,
	body: Promise<unknown>,
	settled: Promise<void>,
): boolean {
	if (!(body instanceof Promise) || !(settled instanceof Promise)) {
		finishStreamBodySetup(stream, "unsupported");
		return false;
	}
	const cell = cellFor(stream);
	if (cell.state.state !== "pending") {
		if (cell.state.state === "registered") cell.state = Object.freeze({ state: "unsupported" });
		return false;
	}
	settle(cell, { state: "registered", version: 1, body, settled });
	return true;
}

/** Returns the current association without treating an unregistered stream as settled. */
export function getStreamBodyCompletion(stream: object): StreamBodyCompletionState {
	const cell = bodyCompletions.get(stream);
	return cell?.state.state === "pending"
		? Object.freeze({ ...cell.state, ready: cell.ready })
		: (cell?.state ?? Object.freeze({ state: "unsupported" }));
}

export function beginStreamBodySetup(stream: object): void {
	cellFor(stream);
}

export function finishStreamBodySetup(stream: object, state: "unsupported" | "setup-failed"): void {
	settle(cellFor(stream), { state });
}

export async function inheritStreamBodyCompletion(target: object, source: object): Promise<void> {
	const sourceCell = bodyCompletions.get(source);
	if (!sourceCell) {
		finishStreamBodySetup(target, "unsupported");
		return;
	}
	const sourceState = sourceCell.state.state === "pending" ? await sourceCell.ready : sourceCell.state;
	if (sourceState.state === "registered") {
		const targetCell = cellFor(target);
		if (targetCell.state.state === "pending") settle(targetCell, sourceState);
	} else {
		finishStreamBodySetup(target, sourceState.state);
	}
}
