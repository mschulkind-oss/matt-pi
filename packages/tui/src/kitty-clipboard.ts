import { randomUUID } from "node:crypto";

const PREFIX = "\x1b]5522;";
/** base64("Paste event"): the human name Kitty expects with a paste-event one-time password. */
const PASTE_EVENT_NAME = "UGFzdGUgZXZlbnQ=";
const MAX_PASTE_EVENT_LIST_BYTES = 64 * 1024;

/**
 * A paste the user triggered in the terminal (paste-events mode 5522). The
 * one-time password lets the read skip Kitty's permission prompt: the
 * keypress in the terminal is the consent.
 */
export interface KittyPasteEvent {
	types: readonly string[];
	password?: string;
	primary: boolean;
}

interface PendingPasteEvent {
	password?: string;
	primary: boolean;
	chunks: Buffer[];
	bytes: number;
}
const MAX_BYTES = 50 * 1024 * 1024;
const MAX_CHUNK_BYTES = 4096;

interface PendingRead {
	id: string;
	probe: boolean;
	started: boolean;
	types: Set<string>;
	chunks: Map<string, Buffer[]>;
	bytes: number;
	packets: number;
	timer: ReturnType<typeof setTimeout>;
	resolve: (result: Map<string, Uint8Array> | undefined) => void;
	reject: (error: Error) => void;
}

function decodeBase64(value: string): Buffer {
	if (value.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
		throw new Error("Invalid terminal clipboard base64");
	}
	const decoded = Buffer.from(value, "base64");
	if (decoded.toString("base64") !== value) throw new Error("Invalid terminal clipboard base64 padding");
	return decoded;
}

function parsePacket(sequence: string): { fields: Map<string, string>; payload: string } {
	const ending = sequence.endsWith("\x1b\\") ? 2 : sequence.endsWith("\x07") ? 1 : 0;
	if (!ending || sequence.length > 8192) throw new Error("Malformed terminal clipboard packet");
	const body = sequence.slice(PREFIX.length, -ending);
	const separator = body.indexOf(";");
	const metadata = separator < 0 ? body : body.slice(0, separator);
	const payload = separator < 0 ? "" : body.slice(separator + 1);
	const fields = new Map<string, string>();
	for (const field of metadata.split(":")) {
		const equal = field.indexOf("=");
		if (equal < 1 || fields.has(field.slice(0, equal))) throw new Error("Malformed terminal clipboard metadata");
		fields.set(field.slice(0, equal), field.slice(equal + 1));
	}
	return { fields, payload };
}

/**
 * Kitty's OSC 5522 MIME clipboard protocol, not OSC 52 text copying.
 * https://sw.kovidgoyal.net/kitty/clipboard/
 * The permission-free '.' read lists the clipboard's types and, on the first
 * read, detects support, including Kitty versions before the paste-event mode
 * query existed. Paste events (mode 5522) arrive without an id and are
 * reported to `onPasteEvent`; whoever enables the mode reads them with
 * `readPasted`.
 */
export class KittyClipboardReader {
	private pending?: PendingRead;
	private supported = false;
	private busy = false;
	private readonly password = randomUUID();
	private readonly write: (data: string) => void;
	private generation = 0;
	private pasteEvent?: PendingPasteEvent;
	onPasteEvent?: (event: KittyPasteEvent) => void;

	constructor(write: (data: string) => void) {
		this.write = write;
	}

	get active(): boolean {
		return this.busy;
	}

	cancel(): void {
		this.fail(new Error("Terminal clipboard read cancelled"));
	}

	/**
	 * List the clipboard's current MIME types on every read, then request only
	 * what `choose` picks from that list; types can change between pastes.
	 */
	async read(
		choose: (available: readonly string[]) => readonly string[],
	): Promise<Map<string, Uint8Array> | undefined> {
		if (this.busy) throw new Error("Terminal clipboard read already in progress");
		this.busy = true;
		const generation = this.generation;
		try {
			const listing = await this.request(["."], !this.supported);
			if (generation !== this.generation) throw new Error("Terminal stopped during clipboard read");
			if (listing === undefined) return undefined;
			this.supported = true;
			const listed = listing.get(".");
			const available = listed
				? new TextDecoder("utf-8", { fatal: true }).decode(listed).split(/\s+/).filter(Boolean)
				: [];
			const types = choose(available);
			if (!types.length) return new Map();
			if (types.some((type) => !available.includes(type) || !/^[\w.+-]+\/[\w.+;-]+(?:=[\w-]+)?$/.test(type))) {
				throw new Error("Invalid terminal clipboard MIME request");
			}
			const result = await this.request(types, false);
			if (generation !== this.generation) throw new Error("Terminal stopped during clipboard read");
			return result;
		} finally {
			this.busy = false;
		}
	}

	/** Read the types a paste event offered, using its one-time password. */
	async readPasted(event: KittyPasteEvent, types: readonly string[]): Promise<Map<string, Uint8Array>> {
		if (this.busy) throw new Error("Terminal clipboard read already in progress");
		if (
			!types.length ||
			types.some((type) => !event.types.includes(type) || !/^[\w.+-]+\/[\w.+;-]+(?:=[\w-]+)?$/.test(type))
		) {
			throw new Error("Invalid terminal clipboard MIME request");
		}
		this.busy = true;
		const generation = this.generation;
		try {
			const result = await this.request(types, false, event);
			if (generation !== this.generation) throw new Error("Terminal stopped during clipboard read");
			return result ?? new Map();
		} finally {
			this.busy = false;
		}
	}

	private request(
		types: readonly string[],
		probe: boolean,
		pasted?: KittyPasteEvent,
	): Promise<Map<string, Uint8Array> | undefined> {
		return new Promise((resolve, reject) => {
			const id = randomUUID();
			const timer = setTimeout(
				() => {
					if (probe) this.finish(undefined);
					else this.fail(new Error("Terminal clipboard read timed out waiting for permission or data"));
				},
				probe ? 1000 : 30_000,
			);
			this.pending = {
				id,
				probe,
				started: false,
				types: new Set(types),
				chunks: new Map(),
				bytes: 0,
				packets: 0,
				timer,
				resolve,
				reject,
			};
			const permission = pasted
				? `${pasted.primary ? ":loc=primary" : ""}${pasted.password ? `:name=${PASTE_EVENT_NAME}:pw=${pasted.password}` : ""}`
				: types.length === 1 && types[0] === "."
					? ""
					: `:name=UGk=:pw=${Buffer.from(this.password).toString("base64")}`;
			try {
				this.write(
					`${PREFIX}type=read:id=${id}${permission};${Buffer.from(types.join(" ")).toString("base64")}\x1b\\`,
				);
			} catch (error) {
				this.fail(error instanceof Error ? error : new Error("Terminal clipboard request could not be written"));
			}
		});
	}

	/** Consume all clipboard replies, including stale ids, before editor dispatch. */
	consume(sequence: string): boolean {
		if (!sequence.startsWith(PREFIX)) return false;
		let packet: { fields: Map<string, string>; payload: string };
		try {
			packet = parsePacket(sequence);
		} catch (error) {
			this.fail(error instanceof Error ? error : new Error("Malformed terminal clipboard reply"));
			return true;
		}
		const { fields, payload } = packet;
		// Our requests always carry an id; an id-less read reply is a paste event.
		if (!fields.has("id")) {
			this.consumePasteEvent(fields, payload);
			return true;
		}
		const pending = this.pending;
		if (!pending) return true;
		try {
			if (fields.get("id") !== pending.id) return true;
			if (fields.get("type") !== "read") throw new Error("Unexpected terminal clipboard response type");
			const status = fields.get("status");
			if (status === "OK") {
				if (pending.started || payload) throw new Error("Unexpected terminal clipboard OK");
				pending.started = true;
			} else if (status === "DATA") {
				if (!pending.started) throw new Error("Terminal clipboard DATA before OK");
				const mime = new TextDecoder("utf-8", { fatal: true }).decode(decodeBase64(fields.get("mime") ?? ""));
				if (!pending.types.has(mime)) throw new Error("Terminal clipboard returned an unrequested MIME type");
				const chunk = decodeBase64(payload);
				if (
					chunk.length > MAX_CHUNK_BYTES ||
					pending.bytes + chunk.length > MAX_BYTES ||
					++pending.packets > 16_384
				) {
					throw new Error("Terminal clipboard data exceeds the transfer limit");
				}
				pending.bytes += chunk.length;
				const chunks = pending.chunks.get(mime) ?? [];
				chunks.push(chunk);
				pending.chunks.set(mime, chunks);
			} else if (status === "DONE") {
				if (!pending.started || payload) throw new Error("Unexpected terminal clipboard DONE");
				const result = new Map<string, Uint8Array>();
				for (const [mime, chunks] of pending.chunks) result.set(mime, Buffer.concat(chunks));
				this.finish(result);
			} else if (status === "ENOSYS" && pending.probe) {
				this.finish(undefined);
			} else {
				throw new Error(`Terminal clipboard read failed (${status ?? "missing status"})`);
			}
		} catch (error) {
			this.fail(error instanceof Error ? error : new Error("Malformed terminal clipboard reply"));
		}
		return true;
	}

	private consumePasteEvent(fields: Map<string, string>, payload: string): void {
		if (fields.get("type") !== "read") return;
		const status = fields.get("status");
		const password = fields.get("pw") || undefined;
		if (status === "OK") {
			this.pasteEvent = { password, primary: fields.get("loc") === "primary", chunks: [], bytes: 0 };
			return;
		}
		const event = this.pasteEvent;
		if (!event || (password !== undefined && event.password !== undefined && password !== event.password)) {
			this.pasteEvent = undefined;
			return;
		}
		try {
			if (status === "DATA") {
				const mime = new TextDecoder("utf-8", { fatal: true }).decode(decodeBase64(fields.get("mime") ?? ""));
				if (mime !== ".") throw new Error("Paste event carried clipboard data instead of a type list");
				const chunk = decodeBase64(payload);
				event.bytes += chunk.length;
				if (event.bytes > MAX_PASTE_EVENT_LIST_BYTES) throw new Error("Paste event type list is too large");
				event.chunks.push(chunk);
			} else if (status === "DONE") {
				this.pasteEvent = undefined;
				const types = new TextDecoder("utf-8", { fatal: true })
					.decode(Buffer.concat(event.chunks))
					.split(/\s+/)
					.filter(Boolean);
				this.onPasteEvent?.({ types, password: event.password, primary: event.primary });
			} else {
				this.pasteEvent = undefined;
			}
		} catch {
			this.pasteEvent = undefined;
		}
	}

	stop(): void {
		this.pasteEvent = undefined;
		this.generation += 1;
		this.supported = false;
		this.fail(new Error("Terminal stopped during clipboard read"));
	}

	private finish(result: Map<string, Uint8Array> | undefined): void {
		const pending = this.pending;
		if (!pending) return;
		clearTimeout(pending.timer);
		this.pending = undefined;
		pending.resolve(result);
	}

	private fail(error: Error): void {
		const pending = this.pending;
		if (!pending) return;
		clearTimeout(pending.timer);
		this.pending = undefined;
		pending.reject(error);
	}
}
