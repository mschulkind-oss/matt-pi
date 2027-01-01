import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	MessageBilling,
	Model,
	ProviderRawUsage,
	ProviderStreams,
	StreamOptions,
} from "../types.ts";
import {
	AssistantMessageEventStream,
	beginStreamBodySetup,
	finishStreamBodySetup,
	inheritStreamBodyCompletion,
} from "../utils/event-stream.ts";
import type { AnthropicOptions } from "./anthropic-messages.ts";

function createSetupErrorMessage(
	model: Model<Api>,
	error: unknown,
	timestamp: number,
	stopReason: "error" | "aborted",
): AssistantMessage {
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
		stopReason,
		errorMessage: error instanceof Error ? error.message : String(error),
		timestamp,
	};
}

function hasResult(
	source: AsyncIterable<AssistantMessageEvent>,
): source is AsyncIterable<AssistantMessageEvent> & { result(): Promise<AssistantMessage> } {
	return typeof (source as { result?: unknown }).result === "function";
}

/** Synchronous, read-only observation of the stream's existing forwarding path. */
export interface LazyStreamObserver {
	onEvent?(event: AssistantMessageEvent): void;
	onResult?(result: AssistantMessage | undefined): void;
}

async function forwardStream(
	target: AssistantMessageEventStream,
	source: AsyncIterable<AssistantMessageEvent>,
	observer: LazyStreamObserver | undefined,
	observeResult: (result: AssistantMessage | undefined) => void,
): Promise<void> {
	let result: AssistantMessage | undefined;
	for await (const event of source) {
		target.push(event);
		observer?.onEvent?.(event);
		if (event.type === "done") result = event.message;
		else if (event.type === "error") result = event.error;
	}
	if (hasResult(source)) result = await source.result();
	target.end(result);
	observeResult(result);
}

/**
 * Returns a stream synchronously while running async setup (auth resolution,
 * lazy module loading) behind it. Setup failures terminate the stream with an
 * error event.
 */
export function lazyStream(
	model: Model<Api>,
	setup: () => Promise<AsyncIterable<AssistantMessageEvent>>,
	observer?: LazyStreamObserver,
	signal?: AbortSignal,
): AssistantMessageEventStream {
	const startedAt = Date.now();
	const outer = new AssistantMessageEventStream();
	beginStreamBodySetup(outer);
	let setupCompleted = false;
	let observedResult = false;
	const observeResult = (result: AssistantMessage | undefined): void => {
		if (observedResult) return;
		observedResult = true;
		observer?.onResult?.(result);
	};

	setup()
		.then((inner) => {
			setupCompleted = true;
			void inheritStreamBodyCompletion(outer, inner as object);
			return forwardStream(outer, inner, observer, observeResult);
		})
		.catch((error) => {
			if (!setupCompleted) finishStreamBodySetup(outer, "setup-failed");
			const reason = signal?.aborted ? "aborted" : "error";
			const message = createSetupErrorMessage(model, error, startedAt, reason);
			const event: AssistantMessageEvent = { type: "error", reason, error: message };
			outer.push(event);
			observer?.onEvent?.(event);
			outer.end(message);
			observeResult(message);
		});

	return outer;
}

/**
 * Wraps a dynamically imported API implementation module as `ProviderStreams`.
 * The module loads on first stream call; the host's import cache deduplicates
 * loads. Load failures terminate the returned stream with an error event.
 */
export interface LazyApiCapabilities {
	fetchDeferred?: boolean;
	cancelDeferred?: boolean;
}

function billingStream<T extends StreamOptions>(
	model: Model<Api>,
	options: T | undefined,
	setup: (options: T) => Promise<AsyncIterable<AssistantMessageEvent>>,
): AssistantMessageEventStream {
	const capture = new BillingCapture(model, options);
	return lazyStream(
		model,
		() => setup(capture.options(options)),
		{
			onEvent(event) {
				if (event.type === "done") capture.finish(event.message);
				else if (event.type === "error") capture.finish(event.error);
			},
		},
		options?.signal,
	);
}

export function lazyApi(load: () => Promise<ProviderStreams>, capabilities?: LazyApiCapabilities): ProviderStreams {
	const api: ProviderStreams = {
		stream: (model, context, options) =>
			billingStream(model, options, async (wrapped) => (await load()).stream(model, context, wrapped)),
		streamSimple: (model, context, options) =>
			billingStream(model, options, async (wrapped) => (await load()).streamSimple(model, context, wrapped)),
	};

	if (capabilities?.fetchDeferred) {
		api.fetchDeferred = (model, handle, options) =>
			billingStream(model, options, async (wrapped) => {
				const implementation = await load();
				if (!implementation.fetchDeferred) throw new Error("API does not support deferred responses");
				return implementation.fetchDeferred(model, handle, wrapped);
			});
	}
	if (capabilities?.cancelDeferred) {
		api.cancelDeferred = async (model, handle, options) => {
			const implementation = await load();
			if (!implementation.cancelDeferred) throw new Error("API cannot cancel deferred responses");
			await implementation.cancelDeferred(model, handle, options);
		};
	}

	return api;
}

const captures = new WeakMap<NonNullable<StreamOptions["onPayload"]>, BillingCapture>();

/** Captures request-scoped facts without changing provider events or existing message fields. */
export class BillingCapture {
	readonly billing: MessageBilling;
	private readonly secrets: string[] = [];
	private readonly accounts: string[] = [];
	private rawUsage: unknown = null;
	private readonly api: Api;

	constructor(model: Model<Api>, options?: StreamOptions) {
		this.api = model.api;
		this.noteAccount(model.id);
		const requested = modelId(model.id);
		this.billing = {
			responseId: null,
			// Only an adapter's instrumented send can supply an observed count.
			attempt: null,
			awsRequestId: null,
			tierRequested: null,
			tierApplied: null,
			cacheWrites: null,
			rawUsage: null,
			rawUsageWithheld: false,
			modelRequested: requested,
			modelId: null,
			inferenceProfile: null,
			region: null,
			endpoint: model.api === "bedrock-converse-stream" ? "bedrock" : model.provider,
			startedAt: new Date(Date.now()).toISOString(),
			endedAt: null,
		};
		// The API discriminator determines the option type; StreamOptions erases API-specific fields.
		const client = model.api === "anthropic-messages" ? (options as AnthropicOptions | undefined)?.client : undefined;
		this.addSecrets(client ? [client.apiKey, client.authToken] : [options?.apiKey]);
		for (const [name, value] of Object.entries(options?.headers ?? {})) {
			if (/^(authorization|x-api-key|api-key|cf-aig-authorization)$/i.test(name)) {
				this.addSecrets([value, value?.replace(/^Bearer\s+/i, "")]);
			}
		}
	}

	/** Wraps existing hooks, observing the effective body only after the caller finishes transforming it. */
	options<T extends StreamOptions>(options?: T): T {
		const wrapped = {
			...options,
			onPayload: async (payload: unknown, model: Model<Api>) => {
				const replacement = await options?.onPayload?.(payload, model);
				this.request(replacement === undefined ? payload : replacement);
				return replacement;
			},
			onProviderStreamEvent: async (event: unknown, model: Model<Api>) => {
				this.observe(event);
				await options?.onProviderStreamEvent?.(event, model);
			},
		};
		captures.set(wrapped.onPayload, this);
		// Only shared hook fields are replaced; all API-specific options are retained.
		return wrapped as T;
	}

	private noteAccount(id: string): void {
		const account = /^arn:[^:]+:[^:]*:[^:]*:(\d{12}):/.exec(id)?.[1];
		if (account && !this.accounts.includes(account)) this.accounts.push(account);
	}

	/** Registers credential values actually resolved for this request, without persisting them. */
	addSecrets(values: (string | null | undefined)[]): void {
		for (const value of values) if (value && !this.secrets.includes(value)) this.secrets.push(value);
	}

	/** Adds only the resolved routing region and credential values needed for the privacy check. */
	bedrockContext(region: string | undefined, credentials: unknown, bearerToken?: string): void {
		this.billing.region = region ?? null;
		const identity = object(credentials);
		this.addSecrets([
			string(identity.accessKeyId),
			string(identity.secretAccessKey),
			string(identity.sessionToken),
			bearerToken,
		]);
	}

	/** Records the SDK's header-derived id, including an exception before the stream opened. */
	bedrockRequestId(requestId: string | undefined): void {
		this.billing.awsRequestId = requestId ?? null;
	}

	/** Counts a provider-adapter send at its invocation, never during preparation. */
	send(): void {
		this.billing.attempt = (this.billing.attempt ?? 0) + 1;
	}

	private request(value: unknown): void {
		const body = object(value);
		const id = string(this.api === "bedrock-converse-stream" ? body.modelId : body.model);
		this.billing.modelId = id ? modelId(id) : null;
		this.billing.inferenceProfile = profile(this.billing.modelId);
		this.billing.tierRequested =
			string(body.service_tier) ?? string(object(body.serviceTier).type) ?? string(body.serviceTier);
	}

	private observe(value: unknown): void {
		// Provider event input is a wire boundary; unfamiliar shapes mean unknown, not inferred facts.
		const event = object(value);
		let usage: unknown;
		let applied: unknown;
		switch (this.api) {
			case "bedrock-converse-stream": {
				const metadata = object(event.metadata);
				usage = metadata.usage;
				applied = object(metadata.serviceTier).type;
				break;
			}
			case "anthropic-messages": {
				const message = object(event.message);
				usage =
					event.type === "message_start"
						? message.usage
						: event.type === "message_delta"
							? event.usage
							: undefined;
				applied = object(usage).service_tier;
				break;
			}
			case "openai-completions":
				usage = event.usage ?? object(Array.isArray(event.choices) ? event.choices[0] : undefined).usage;
				applied = event.service_tier;
				break;
			case "openai-responses":
			case "azure-openai-responses":
			case "openai-codex-responses": {
				const response = object(event.response);
				usage = response.usage;
				applied = response.service_tier;
				break;
			}
			case "google-generative-ai":
			case "google-vertex":
				usage = event.usageMetadata;
				break;
			case "mistral-conversations":
				usage = event.usage;
				break;
			// pi-messages transports normalized Pi messages, not a provider usage object.
			default:
				break;
		}
		if (string(applied) !== null) this.billing.tierApplied = string(applied);
		if (usage === undefined || usage === null) return;
		this.billing.endedAt = new Date(Date.now()).toISOString();
		this.rawUsage = structuredClone(usage);
		const split = cacheWrites(usage);
		if (split !== null) this.billing.cacheWrites = split;
	}

	/** Attaches only new facts, withholding a private usage object whole rather than modifying it. */
	finish(message: AssistantMessage): void {
		this.billing.responseId = message.responseId ?? null;
		const privateString = (value: string) =>
			/arn:[^:\s]+:[^:\s]*:[^:\s]*:\d{12}:/.test(value) ||
			/(?:AKIA|ASIA)[A-Z0-9]{16}/.test(value) ||
			this.accounts.some((account) => value.includes(account)) ||
			this.secrets.some((secret) => value.includes(secret));
		const withheld = containsPrivate(this.rawUsage, privateString);
		this.billing.rawUsage = withheld ? null : (this.rawUsage as ProviderRawUsage);
		this.billing.rawUsageWithheld = withheld;
		// Provider strings other than rawUsage are never copied if they contain a known private value.
		for (const field of [
			"responseId",
			"awsRequestId",
			"tierRequested",
			"tierApplied",
			"modelRequested",
			"modelId",
			"region",
			"endpoint",
		] as const) {
			const value = this.billing[field];
			if (value && privateString(value)) this.billing[field] = null;
		}
		if (this.billing.cacheWrites && containsPrivate(this.billing.cacheWrites, privateString))
			this.billing.cacheWrites = null;
		message.billing = this.billing;
	}
}

/** Supplies resolved Bedrock facts to the capture carried through shared request hooks. */
export function getBillingCapture(options: StreamOptions): BillingCapture | undefined {
	return options.onPayload ? captures.get(options.onPayload) : undefined;
}

function object(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}
function string(value: unknown): string | null {
	return typeof value === "string" ? value : null;
}
function modelId(id: string): string | null {
	if (!id.startsWith("arn:")) return id;
	// Only the two resource kinds whose own text contains a model id are interpretable.
	return /^arn:[^:]+:bedrock:[^:]*:[^:]*:(?:foundation-model|inference-profile)\/(.+)$/.exec(id)?.[1] ?? null;
}
function profile(id: string | null | undefined): "global." | "us." | null {
	return id?.startsWith("global.") ? "global." : id?.startsWith("us.") ? "us." : null;
}
function cacheWrites(value: unknown): Record<string, number> | null {
	const usage = object(value);
	const entries: [string, number][] = [];
	if (Array.isArray(usage.cacheDetails)) {
		for (const entry of usage.cacheDetails) {
			const detail = object(entry);
			if (typeof detail.ttl === "string" && typeof detail.inputTokens === "number")
				entries.push([detail.ttl, detail.inputTokens]);
		}
	}
	for (const [ttl, count] of Object.entries(object(usage.cache_creation))) {
		if (typeof count === "number") entries.push([ttl, count]);
	}
	if (!entries.length) return null;
	const totals = new Map<string, number>();
	for (const [ttl, tokens] of entries) totals.set(ttl, (totals.get(ttl) ?? 0) + tokens);
	return Object.fromEntries(totals);
}
function containsPrivate(value: unknown, privateString: (text: string) => boolean): boolean {
	if (typeof value === "string") return privateString(value);
	if (Array.isArray(value)) return value.some((entry) => containsPrivate(entry, privateString));
	if (value !== null && typeof value === "object") {
		return Object.entries(value).some(([key, entry]) => privateString(key) || containsPrivate(entry, privateString));
	}
	return false;
}
