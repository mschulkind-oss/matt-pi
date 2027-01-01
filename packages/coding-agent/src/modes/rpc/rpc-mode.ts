/**
 * RPC mode: Headless operation with JSON stdin/stdout protocol.
 *
 * Used for embedding the agent in other applications.
 * Receives commands as JSON on stdin, outputs events and responses as JSON on stdout.
 *
 * Protocol:
 * - Commands: JSON objects with `type` field, optional `id` for correlation
 * - Responses: JSON objects with `type: "response"`, `command`, `success`, and optional `data`/`error`
 * - Events: AgentSessionEvent objects streamed as they occur
 * - Extension UI: Extension UI requests are emitted, client responds with extension_ui_response
 */

import * as crypto from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Component, OverlayHandle, OverlayOptions, TUI } from "@earendil-works/pi-tui";
import { VERSION } from "../../config.ts";
import type { AgentSessionRuntime } from "../../core/agent-session-runtime.ts";
import type {
	ExtensionUIContext,
	ExtensionUIDialogOptions,
	ExtensionWidgetOptions,
	TerminalInputHandler,
	ThinkingSummaryProvider,
	WorkingIndicatorOptions,
} from "../../core/extensions/index.ts";
import type {
	SemanticActionEvent,
	SemanticActionHandler,
	SemanticNode,
	SemanticSurfaceSlot,
} from "../../core/extensions/types.ts";
import { FooterDataProvider, type ReadonlyFooterDataProvider } from "../../core/footer-data-provider.ts";
import { KeybindingsManager } from "../../core/keybindings.ts";
import { validResponseMetrics } from "../../core/response-metrics.ts";
import { type SessionMessageEntry, sessionEntryToContextMessages } from "../../core/session-manager.ts";
import { validThinkingTimings } from "../../core/thinking-timings.ts";
import {
	flushRawStdout,
	takeOverStdout,
	waitForRawStdoutBackpressure,
	writeRawStdout,
} from "../../core/output-guard.ts";
import type { AgentSessionRuntimeDiagnostic } from "../../core/agent-session-services.ts";
import type { SourceInfo } from "../../core/source-info.ts";
import { yieldForegroundBash } from "../../core/tools/bash.ts";
import { parseGitUrl } from "../../utils/git.ts";
import { killTrackedDetachedChildren } from "../../utils/shell.ts";
import { writeDiagnosticsToStderr } from "../diagnostics-stderr.ts";
import { type Theme, theme } from "../interactive/theme/theme.ts";
import { toJsonEvent } from "../json-event.ts";
import { attachJsonlLineReader, serializeJsonLine } from "./jsonl.ts";
import type {
	RpcCommand,
	RpcDiagnostic,
	RpcExtensionUIRequest,
	RpcExtensionUIResponse,
	RpcFrontendEvent,
	RpcResponse,
	RpcSemanticDialogEvent,
	RpcSessionState,
	RpcSlashCommand,
	RpcUiAttachData,
	RpcUiFlush,
} from "./rpc-types.ts";

// Re-export types for consumers
export type {
	RpcCommand,
	RpcExtensionUIRequest,
	RpcExtensionUIResponse,
	RpcFrontendEvent,
	RpcResponse,
	RpcSessionState,
} from "./rpc-types.ts";

/** Protocol version negotiated by ui_attach. */
const RPC_UI_PROTOCOL_VERSION = 1;

function formatCompactDisplayPath(fullPath: string): string {
	const home = os.homedir();
	if (home && (fullPath === home || fullPath.startsWith(`${home}/`) || fullPath.startsWith(`${home}\\`))) {
		return `~${fullPath.slice(home.length)}`;
	}
	return fullPath;
}

function isPackageExtensionSource(sourceInfo?: SourceInfo): boolean {
	const source = sourceInfo?.source ?? "";
	return source.startsWith("npm:") || source.startsWith("git:");
}

function getShortExtensionPath(fullPath: string, sourceInfo?: SourceInfo): string {
	const normalizedFullPath = fullPath.replace(/\\/g, "/");
	const baseDir = sourceInfo?.baseDir;
	if (baseDir && isPackageExtensionSource(sourceInfo)) {
		const normalizedBaseDir = baseDir.replace(/\\/g, "/");
		const npmRootMatch = normalizedBaseDir.match(/^(.*\/node_modules)\/(@?[^/]+(?:\/[^/]+)?)$/);
		if (npmRootMatch?.[1] && normalizedFullPath.startsWith(`${npmRootMatch[1]}/`)) {
			return path.posix.relative(normalizedBaseDir, normalizedFullPath);
		}
		const relativePath = path.relative(path.resolve(baseDir), path.resolve(fullPath));
		if (
			relativePath &&
			relativePath !== "." &&
			!relativePath.startsWith("..") &&
			!relativePath.startsWith(`..${path.sep}`) &&
			!path.isAbsolute(relativePath)
		) {
			return relativePath.replace(/\\/g, "/");
		}
	}
	const source = sourceInfo?.source ?? "";
	const npmMatch = normalizedFullPath.match(/node_modules\/(@?[^/]+(?:\/[^/]+)?)\/(.*)/);
	if (npmMatch && source.startsWith("npm:")) return npmMatch[2];
	const gitMatch = normalizedFullPath.match(/git\/[^/]+\/[^/]+\/(.*)/);
	if (gitMatch && source.startsWith("git:")) return gitMatch[1];
	return formatCompactDisplayPath(fullPath);
}

function getCompactPathLabel(resourcePath: string, sourceInfo?: SourceInfo): string {
	const shortPath = getShortExtensionPath(resourcePath, sourceInfo);
	const segments = shortPath
		.replace(/\\/g, "/")
		.split("/")
		.filter((segment) => segment.length > 0 && segment !== "~");
	return segments.length > 0 ? segments[segments.length - 1]! : shortPath;
}

function getCompactPackageExtensionLabel(resourcePath: string, sourceInfo?: SourceInfo): string {
	const source = sourceInfo?.source ?? "";
	let sourceLabel = source;
	if (source.startsWith("npm:")) {
		sourceLabel = source.slice("npm:".length) || source;
	} else {
		const gitSource = parseGitUrl(source);
		if (gitSource) sourceLabel = gitSource.path || source;
	}
	if (!sourceLabel) return getCompactPathLabel(resourcePath, sourceInfo);
	const shortPath = getShortExtensionPath(resourcePath, sourceInfo).replace(/\\/g, "/");
	const packagePath = shortPath.startsWith("extensions/") ? shortPath.slice("extensions/".length) : shortPath;
	const parsedPath = path.posix.parse(packagePath);
	if (parsedPath.name === "index") {
		return !parsedPath.dir || parsedPath.dir === "." ? sourceLabel : `${sourceLabel}:${parsedPath.dir}`;
	}
	return `${sourceLabel}:${packagePath}`;
}

/**
 * Formats loaded non-hidden extensions using the same compact, sorted labels
 * that InteractiveMode renders under `[Extensions]`.
 */
function getCompactLoadedExtensionLabels(
	extensions: ReadonlyArray<{ path: string; hidden?: boolean; sourceInfo?: SourceInfo }>,
): string[] {
	const visible = extensions.filter((extension) => !extension.hidden);
	const nonPackage = visible
		.map((extension) => {
			const segments = formatCompactDisplayPath(extension.path)
				.replace(/\\/g, "/")
				.split("/")
				.filter((segment) => segment.length > 0 && segment !== "~");
			const last = segments[segments.length - 1];
			if (segments.length > 1 && (last === "index.ts" || last === "index.js")) {
				segments.pop();
			}
			return { path: extension.path, sourceInfo: extension.sourceInfo, segments };
		})
		.filter((extension) => !isPackageExtensionSource(extension.sourceInfo));

	const labels = visible.map((extension) => {
		if (isPackageExtensionSource(extension.sourceInfo)) {
			return getCompactPackageExtensionLabel(extension.path, extension.sourceInfo);
		}
		const idx = nonPackage.findIndex((item) => item.path === extension.path);
		const segments = idx >= 0 ? nonPackage[idx]?.segments : undefined;
		if (!segments || segments.length === 0) {
			return getCompactPathLabel(extension.path, extension.sourceInfo);
		}
		for (let count = 1; count <= segments.length; count += 1) {
			const candidate = segments.slice(-count).join("/");
			const unique = nonPackage.every((item, itemIdx) =>
				itemIdx === idx ? true : item.segments.slice(-count).join("/") !== candidate,
			);
			if (unique) return candidate;
		}
		return segments.join("/");
	});

	return labels
		.map((label) => label.trim())
		.filter((label) => label.length > 0)
		.sort((a, b) => a.localeCompare(b));
}
/** Capacity of the pre-attach diagnostic ring buffer. */
const MAX_PRE_ATTACH_DIAGNOSTICS = 200;

/** Methods whose emission changes what the frontend shows, so they belong to a ui_flush batch. */
const UI_SURFACE_METHODS = new Set([
	"setFooter",
	"setHeader",
	"setWidget",
	"setStatus",
	"setWorkingState",
	"setSemanticSurface",
	"custom_overlay_open",
	"custom_overlay_update",
	"custom_overlay_close",
]);

function isUiSurfaceEmission(obj: object): boolean {
	const candidate = obj as { type?: unknown; method?: unknown };
	if (typeof candidate.type === "string" && candidate.type.startsWith("semantic_dialog_")) return true;
	return candidate.type === "extension_ui_request" && typeof candidate.method === "string" && UI_SURFACE_METHODS.has(candidate.method);
}

type DisposableComponent = Component & { dispose?(): void };
type FooterFactory = (tui: TUI, thm: Theme, footerData: ReadonlyFooterDataProvider) => DisposableComponent;
type HeaderFactory = (tui: TUI, thm: Theme) => DisposableComponent;
type WidgetFactory = (tui: TUI, thm: Theme) => DisposableComponent;

function linesEqual(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
	if (a === b) return true;
	if (!a || !b || a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

function resolveOverlayRenderWidth(options: OverlayOptions | undefined, termWidth: number): number {
	const safeTermWidth = Math.max(1, Math.floor(termWidth));
	const w = options?.width;
	if (typeof w === "number" && Number.isFinite(w) && w > 0) {
		return Math.max(1, Math.min(safeTermWidth, Math.floor(w)));
	}
	if (typeof w === "string" && w.endsWith("%")) {
		const pct = Number.parseFloat(w);
		if (Number.isFinite(pct) && pct > 0) {
			return Math.max(1, Math.min(safeTermWidth, Math.floor((safeTermWidth * pct) / 100)));
		}
	}
	return safeTermWidth;
}

function sanitizeOverlayOptions(options: OverlayOptions | undefined): OverlayOptions | undefined {
	if (!options) return undefined;
	const { visible: _visible, ...rest } = options;
	return Object.keys(rest).length > 0 ? rest : undefined;
}

export function combineRestoredUnsentQueueText(restoredMessages: string[], currentText: string): string {
	const restoredText = restoredMessages.join("\n\n");
	return [restoredText, currentText].filter((t) => t.trim()).join("\n\n");
}

/**
 * Run in RPC mode.
 * Listens for JSON commands on stdin, outputs events and responses on stdout.
 */
export async function runRpcMode(
	runtimeHost: AgentSessionRuntime,
	options?: { startupDiagnostics?: readonly AgentSessionRuntimeDiagnostic[] },
): Promise<never> {
	const startupDiagnostics = options?.startupDiagnostics ?? [];
	takeOverStdout();
	let session = runtimeHost.session;
	let unsubscribe: (() => void) | undefined;
	let unsubscribeBackpressure: (() => void) | undefined;

	// Attach state. Before ui_attach, diagnostics collect in a bounded ring buffer and UI emissions
	// are not framed. ui_flush is only sent to attached frontends, so legacy viewport_resize-only
	// clients never see it.
	let attached = false;
	// Explicit ui_detach pauses UI emissions until the next ui_attach. Clients that never attach are
	// not paused: their unconditional emitters (setStatus, etc.) keep writing as before.
	let uiDetached = false;
		// Attach-time replay runs synchronously inside the ui_attach / ui_resync handler (before the next
		// pipelined line is read), so the snapshot always matches the state at the moment of the command.
	const preAttachDiagnostics: RpcDiagnostic[] = [];
	let droppedDiagnostics = 0;

	// ui_flush coalescing: any UI surface emission schedules one flush at the end of the microtask.
	let uiFlushSeq = 0;
	let uiFlushPending = false;
	let uiFlushScheduled = false;
	const scheduleUiFlush = (): void => {
		uiFlushPending = true;
		if (!attached || uiFlushScheduled) return;
		uiFlushScheduled = true;
		queueMicrotask(() => {
			uiFlushScheduled = false;
			if (!uiFlushPending) return;
			uiFlushPending = false;
			// Not gated on attached: a pipelined ui_detach must not drop the closing flush of an attach/resync snapshot.
			if (shuttingDown) return;
			const flush: RpcUiFlush = { type: "ui_flush", seq: ++uiFlushSeq };
			writeRawStdout(serializeJsonLine(flush));
		});
	};

	/** Writes a ui_flush now, with its own seq. Used by each attach/resync replay so pipelined snapshots never share a marker. */
	const flushUiNow = (): void => {
		uiFlushPending = false;
		if (shuttingDown) return;
		const flush: RpcUiFlush = { type: "ui_flush", seq: ++uiFlushSeq };
		writeRawStdout(serializeJsonLine(flush));
	};

	const output = (obj: RpcResponse | RpcExtensionUIRequest | object) => {
		if (uiDetached && isUiSurfaceEmission(obj)) return;
		writeRawStdout(serializeJsonLine(obj));
		if (isUiSurfaceEmission(obj)) scheduleUiFlush();
	};

	const toRpcDiagnostic = (diagnostic: AgentSessionRuntimeDiagnostic): RpcDiagnostic => ({
		level: diagnostic.type,
		source: "startup",
		message: diagnostic.message,
	});

	/** Buffers diagnostics for the ui_attach response. Nothing is buffered once attached (stdout carries the protocol). */
	const bufferPreAttachDiagnostics = (diagnostics: readonly AgentSessionRuntimeDiagnostic[]): void => {
		if (attached) return;
		for (const diagnostic of diagnostics) {
			if (preAttachDiagnostics.length >= MAX_PRE_ATTACH_DIAGNOSTICS) {
				preAttachDiagnostics.shift();
				droppedDiagnostics++;
			}
			preAttachDiagnostics.push(toRpcDiagnostic(diagnostic));
		}
	};
	bufferPreAttachDiagnostics(startupDiagnostics);

	const success = <T extends RpcCommand["type"]>(
		id: string | undefined,
		command: T,
		data?: object | null,
	): RpcResponse => {
		if (data === undefined) {
			return { id, type: "response", command, success: true } as RpcResponse;
		}
		return { id, type: "response", command, success: true, data } as RpcResponse;
	};

	const error = (id: string | undefined, command: string, message: string): RpcResponse => {
		return { id, type: "response", command, success: false, error: message };
	};

	// Pending extension UI requests waiting for response
	const pendingExtensionRequests = new Map<
		string,
		{ resolve: (value: any) => void; reject: (error: Error) => void }
	>();

	// Extension shutdown requests (ctx.shutdown()) wait until input is attached, no command is
	// being handled, and the session is idle. See checkShutdownRequested().
	let shutdownRequested = false;
	let shuttingDown = false;
	let inputReady = false;
	let activeCommands = 0;
	// SIGTERM/SIGHUP received so far. Only a repeated signal forces exit during shutdown.
	let signalCount = 0;

	// Headless virtual component & remote overlay host state
	const uiCapabilities: { components: boolean; overlays: boolean; semantic?: boolean } = {
		components: false,
		overlays: false,
	};
	const viewport = { columns: 80, rows: 24 };
	let cachedEditorText = "";
	let workingVisible = true;
	let workingMessage: string | undefined;
	let footerDataProvider = new FooterDataProvider(session.sessionManager.getCwd());
	const keybindings = KeybindingsManager.create();

	let footerFactory: FooterFactory | undefined;
	let customFooterComponent: DisposableComponent | undefined;
	let lastFooterLines: readonly string[] | undefined;

	let headerFactory: HeaderFactory | undefined;
	let customHeaderComponent: DisposableComponent | undefined;
	let lastHeaderLines: readonly string[] | undefined;

	const widgetFactories = new Map<string, { factory: WidgetFactory; placement?: ExtensionWidgetOptions["placement"] }>();
	const widgetComponents = new Map<
		string,
		{ component: DisposableComponent; placement?: ExtensionWidgetOptions["placement"] }
	>();
	const staticWidgets = new Map<string, { lines: string[]; placement?: ExtensionWidgetOptions["placement"] }>();
	const lastWidgetLines = new Map<string, readonly string[]>();

	interface RemoteOverlayEntry {
		id: string;
		component: DisposableComponent;
		options?: {
			overlay?: boolean;
			overlayOptions?: OverlayOptions | (() => OverlayOptions);
			onHandle?: (handle: OverlayHandle) => void;
			blocked?: { kind: string; message: string };
		};
		hidden: boolean;
		focused: boolean;
		lastLines: readonly string[] | undefined;
		lastOptionsJson?: string;
		close: (result?: unknown) => void;
	}
	const activeOverlays = new Map<string, RemoteOverlayEntry>();
	const terminalInputHandlers = new Set<TerminalInputHandler>();
	const semanticActionHandlers = new Set<SemanticActionHandler>();

	// Active semantic surfaces, kept so ui_attach and ui_resync can replay them.
	const semanticSurfaces = new Map<
		string,
		{ slot: SemanticSurfaceSlot; node: SemanticNode; overlayOptions?: OverlayOptions }
	>();

	// Blocking requestSemanticDialog<T> lifecycles, keyed by dialog request id.
	interface SemanticDialogEntry {
		id: string;
		key: string;
		node: SemanticNode;
		options?: { title?: string; width?: number; maxHeight?: number; stayOpen?: boolean };
		resolve: (value: unknown) => void;
	}
	const semanticDialogs = new Map<string, SemanticDialogEntry>();

	// Current setStatus entries, kept so ui_resync can replay them.
	const statusEntries = new Map<string, string>();

	/** Ends every pending dialog as undefined; emits semantic_dialog_close when the frontend is still listening. */
	const resolveAllSemanticDialogs = (emitClose: boolean): void => {
		for (const dialog of [...semanticDialogs.values()]) {
			semanticDialogs.delete(dialog.id);
			if (emitClose) output({ type: "semantic_dialog_close", id: dialog.id, key: dialog.key } as RpcSemanticDialogEvent);
			dialog.resolve(undefined);
		}
	};

	const emitWorkingState = () => {
		output({
			type: "extension_ui_request",
			id: crypto.randomUUID(),
			method: "setWorkingState",
			visible: workingVisible,
			message: workingMessage,
		} as RpcExtensionUIRequest);
	};

	const resolveOverlayOpts = (
		component: DisposableComponent,
		options: RemoteOverlayEntry["options"],
	): OverlayOptions | undefined => {
		if (options?.overlayOptions) {
			return typeof options.overlayOptions === "function" ? options.overlayOptions() : options.overlayOptions;
		}
		const w = (component as { width?: number }).width;
		return typeof w === "number" && Number.isFinite(w) ? { width: w } : undefined;
	};

	const renderComponentSafe = (component: DisposableComponent, width: number): string[] | undefined => {
		try {
			return [...component.render(width)];
		} catch {
			// Isolate throwing extension render callbacks so RPC snapshots and flushes always complete.
			return undefined;
		}
	};

	const flushComponentRenders = () => {
		if (shuttingDown) return;
		if (uiCapabilities.components) {
			if (customFooterComponent) {
				const lines = renderComponentSafe(customFooterComponent, viewport.columns);
				if (lines && !linesEqual(lines, lastFooterLines)) {
					lastFooterLines = lines;
					output({
						type: "extension_ui_request",
						id: crypto.randomUUID(),
						method: "setFooter",
						lines,
					} as RpcExtensionUIRequest);
				}
			}
			if (customHeaderComponent) {
				const lines = renderComponentSafe(customHeaderComponent, viewport.columns);
				if (lines && !linesEqual(lines, lastHeaderLines)) {
					lastHeaderLines = lines;
					output({
						type: "extension_ui_request",
						id: crypto.randomUUID(),
						method: "setHeader",
						lines,
					} as RpcExtensionUIRequest);
				}
			}
			for (const [key, entry] of widgetComponents) {
				const lines = renderComponentSafe(entry.component, viewport.columns);
				if (lines && !linesEqual(lines, lastWidgetLines.get(key))) {
					lastWidgetLines.set(key, lines);
					output({
						type: "extension_ui_request",
						id: crypto.randomUUID(),
						method: "setWidget",
						widgetKey: key,
						widgetLines: lines,
						widgetPlacement: entry.placement,
					} as RpcExtensionUIRequest);
				}
			}
		}
		if (uiCapabilities.overlays) {
			for (const entry of activeOverlays.values()) {
				const resolved = resolveOverlayOpts(entry.component, entry.options);
				const sanitized = sanitizeOverlayOptions(resolved);
				const optionsJson = sanitized ? JSON.stringify(sanitized) : undefined;
				const lines = entry.component.render(resolveOverlayRenderWidth(resolved, viewport.columns));
				if (!linesEqual(lines, entry.lastLines) || optionsJson !== entry.lastOptionsJson) {
					entry.lastLines = lines;
					entry.lastOptionsJson = optionsJson;
					output({
						type: "extension_ui_request",
						id: entry.id,
						method: "custom_overlay_update",
						lines,
						hidden: entry.hidden,
						overlayOptions: sanitized,
					} as RpcExtensionUIRequest);
				}
			}
		}
	};

	let renderScheduled = false;
	const virtualTui = {
		terminal: {
			get columns() {
				return viewport.columns;
			},
			get rows() {
				return viewport.rows;
			},
		},
		requestRender(_force?: boolean) {
			if (renderScheduled || shuttingDown) return;
			renderScheduled = true;
			queueMicrotask(() => {
				renderScheduled = false;
				flushComponentRenders();
			});
		},
		getFocusedComponent() {
			for (const entry of activeOverlays.values()) {
				if (entry.focused && !entry.hidden) return entry.component;
			}
			return null;
		},
		setFocus(_component: Component | null) {},
	};

	const instantiateFooter = () => {
		if (!footerFactory || customFooterComponent || !uiCapabilities.components) return;
		customFooterComponent = footerFactory(virtualTui as unknown as TUI, theme, footerDataProvider);
		const lines = customFooterComponent.render(viewport.columns);
		lastFooterLines = lines;
		output({
			type: "extension_ui_request",
			id: crypto.randomUUID(),
			method: "setFooter",
			lines,
		} as RpcExtensionUIRequest);
	};

	const instantiateHeader = () => {
		if (!headerFactory || customHeaderComponent || !uiCapabilities.components) return;
		customHeaderComponent = headerFactory(virtualTui as unknown as TUI, theme);
		const lines = customHeaderComponent.render(viewport.columns);
		lastHeaderLines = lines;
		output({
			type: "extension_ui_request",
			id: crypto.randomUUID(),
			method: "setHeader",
			lines,
		} as RpcExtensionUIRequest);
	};

	const instantiateWidget = (key: string) => {
		const spec = widgetFactories.get(key);
		if (!spec || widgetComponents.has(key) || !uiCapabilities.components) return;
		const component = spec.factory(virtualTui as unknown as TUI, theme);
		widgetComponents.set(key, { component, placement: spec.placement });
		const lines = component.render(viewport.columns);
		lastWidgetLines.set(key, lines);
		output({
			type: "extension_ui_request",
			id: crypto.randomUUID(),
			method: "setWidget",
			widgetKey: key,
			widgetLines: lines,
			widgetPlacement: spec.placement,
		} as RpcExtensionUIRequest);
	};

	const instantiatePendingComponents = () => {
		if (!uiCapabilities.components) return;
		instantiateFooter();
		instantiateHeader();
		for (const key of widgetFactories.keys()) {
			instantiateWidget(key);
		}
	};

	const disposeComponentSafe = (component: DisposableComponent | undefined) => {
		if (!component) return;
		try {
			component.dispose?.();
		} catch {
			// Ignore extension component dispose errors
		}
	};

	const disposeAllUiComponents = () => {
		disposeComponentSafe(customFooterComponent);
		customFooterComponent = undefined;
		footerFactory = undefined;
		lastFooterLines = undefined;

		disposeComponentSafe(customHeaderComponent);
		customHeaderComponent = undefined;
		headerFactory = undefined;
		lastHeaderLines = undefined;

		for (const entry of widgetComponents.values()) {
			disposeComponentSafe(entry.component);
		}
		widgetComponents.clear();
		widgetFactories.clear();
		staticWidgets.clear();
		lastWidgetLines.clear();

		for (const entry of [...activeOverlays.values()]) {
			entry.close(undefined);
		}
		activeOverlays.clear();
		terminalInputHandlers.clear();
		semanticActionHandlers.clear();
		resolveAllSemanticDialogs(false);
		semanticSurfaces.clear();
	};

	/**
	 * Re-emits the full committed state for an attached frontend: legacy components, semantic
	 * surfaces, and open blocking dialogs. The closing ui_flush is always scheduled.
	 */
	const replayUiState = (): void => {
		try {
			lastFooterLines = undefined;
			lastHeaderLines = undefined;
			lastWidgetLines.clear();
			try {
				instantiatePendingComponents();
			} catch {
				// Isolate throwing component factories during attach/resync replay.
			}
			for (const [key, text] of statusEntries) {
				output({
					type: "extension_ui_request",
					id: crypto.randomUUID(),
					method: "setStatus",
					statusKey: key,
					statusText: text,
				} as RpcExtensionUIRequest);
			}
			for (const [key, entry] of staticWidgets) {
				output({
					type: "extension_ui_request",
					id: crypto.randomUUID(),
					method: "setWidget",
					widgetKey: key,
					widgetLines: [...entry.lines],
					widgetPlacement: entry.placement,
				} as RpcExtensionUIRequest);
			}
			flushComponentRenders();
			if (uiCapabilities.overlays) {
				// Existing overlays are re-opened (not updated) so a client that missed the open event rebuilds them.
				for (const entry of activeOverlays.values()) {
					const resolved = resolveOverlayOpts(entry.component, entry.options);
					const sanitized = sanitizeOverlayOptions(resolved);
					const lines = renderComponentSafe(entry.component, resolveOverlayRenderWidth(resolved, viewport.columns));
					if (!lines) continue;
					entry.lastLines = lines;
					entry.lastOptionsJson = sanitized ? JSON.stringify(sanitized) : undefined;
					output({
						type: "extension_ui_request",
						id: entry.id,
						method: "custom_overlay_open",
						lines,
						overlayOptions: sanitized,
						blocked: entry.options?.blocked,
					} as RpcExtensionUIRequest);
					if (entry.hidden) {
						output({
							type: "extension_ui_request",
							id: entry.id,
							method: "custom_overlay_update",
							lines,
							hidden: true,
							overlayOptions: sanitized,
						} as RpcExtensionUIRequest);
					}
				}
			}
			if (uiCapabilities.semantic) {
				for (const [surfaceKey, surface] of semanticSurfaces) {
					output({
						type: "extension_ui_request",
						id: crypto.randomUUID(),
						method: "setSemanticSurface",
						surfaceKey,
						slot: surface.slot,
						node: surface.node,
						...(surface.overlayOptions ? { overlayOptions: surface.overlayOptions } : {}),
					} as RpcExtensionUIRequest);
				}
			}
			for (const dialog of semanticDialogs.values()) {
				if (!uiCapabilities.semantic) break;
				output({
					type: "semantic_dialog_open",
					id: dialog.id,
					key: dialog.key,
					node: dialog.node,
					...(dialog.options ? { options: dialog.options } : {}),
				} as RpcSemanticDialogEvent);
			}
			emitWorkingState();
		} finally {
			flushUiNow();
		}
	};

	const restorePersistedUnsentQueueToFrontend = (): void => {
		const restored = runtimeHost.session.consumeRestoredUnsentQueue();
		if (!restored) return;
		const allMessages = [...restored.steering, ...restored.followUp];
		if (allMessages.length === 0) return;
		const text = combineRestoredUnsentQueueText(allMessages, cachedEditorText);
		cachedEditorText = text;
		const count = allMessages.length;
		output({
			type: "extension_ui_request",
			id: crypto.randomUUID(),
			method: "set_editor_text",
			text,
		} as RpcExtensionUIRequest);
		output({
			type: "extension_ui_request",
			id: crypto.randomUUID(),
			method: "notify",
			message: `Restored ${count} unsent queued ${count === 1 ? "message" : "messages"} to editor`,
			notifyType: "info",
		} as RpcExtensionUIRequest);
	};

	/** Helper for dialog methods with signal/timeout support */
	function createDialogPromise<T>(
		opts: ExtensionUIDialogOptions | undefined,
		defaultValue: T,
		request: Record<string, unknown>,
		parseResponse: (response: RpcExtensionUIResponse) => T,
	): Promise<T> {
		if (opts?.signal?.aborted) return Promise.resolve(defaultValue);

		const id = crypto.randomUUID();
		return new Promise((resolve, reject) => {
			let timeoutId: ReturnType<typeof setTimeout> | undefined;

			const cleanup = () => {
				if (timeoutId) clearTimeout(timeoutId);
				opts?.signal?.removeEventListener("abort", onAbort);
				pendingExtensionRequests.delete(id);
			};

			const onAbort = () => {
				cleanup();
				resolve(defaultValue);
			};
			opts?.signal?.addEventListener("abort", onAbort, { once: true });

			if (opts?.timeout) {
				timeoutId = setTimeout(() => {
					cleanup();
					resolve(defaultValue);
				}, opts.timeout);
			}

			pendingExtensionRequests.set(id, {
				resolve: (response: RpcExtensionUIResponse) => {
					cleanup();
					resolve(parseResponse(response));
				},
				reject,
			});
			output({ type: "extension_ui_request", id, ...request } as RpcExtensionUIRequest);
		});
	}

	/**
	 * Create an extension UI context that uses the RPC protocol.
	 */
	const createExtensionUIContext = (): ExtensionUIContext => ({
		get uiCapabilities() {
			return { ...uiCapabilities };
		},

		select: (title, options, opts) =>
			createDialogPromise(opts, undefined, { method: "select", title, options, timeout: opts?.timeout }, (r) =>
				"cancelled" in r && r.cancelled ? undefined : "value" in r ? r.value : undefined,
			),

		confirm: (title, message, opts) =>
			createDialogPromise(opts, false, { method: "confirm", title, message, timeout: opts?.timeout }, (r) =>
				"cancelled" in r && r.cancelled ? false : "confirmed" in r ? r.confirmed : false,
			),

		input: (title, placeholder, opts) =>
			createDialogPromise(opts, undefined, { method: "input", title, placeholder, timeout: opts?.timeout }, (r) =>
				"cancelled" in r && r.cancelled ? undefined : "value" in r ? r.value : undefined,
			),

		notify(message: string, type?: "info" | "warning" | "error"): void {
			// Fire and forget - no response needed
			output({
				type: "extension_ui_request",
				id: crypto.randomUUID(),
				method: "notify",
				message,
				notifyType: type,
			} as RpcExtensionUIRequest);
		},

		onTerminalInput(handler: TerminalInputHandler): () => void {
			terminalInputHandlers.add(handler);
			return () => {
				terminalInputHandlers.delete(handler);
			};
		},

		setStatus(key: string, text: string | undefined): void {
			footerDataProvider.setExtensionStatus(key, text);
			if (text === undefined) statusEntries.delete(key);
			else statusEntries.set(key, text);
			// Fire and forget - no response needed
			output({
				type: "extension_ui_request",
				id: crypto.randomUUID(),
				method: "setStatus",
				statusKey: key,
				statusText: text,
			} as RpcExtensionUIRequest);
			if (customFooterComponent) {
				virtualTui.requestRender();
			}
		},

		setWorkingMessage(message?: string): void {
			workingMessage = message;
			emitWorkingState();
		},

		setWorkingVisible(visible: boolean): void {
			workingVisible = visible;
			emitWorkingState();
		},

		setWorkingIndicator(_options?: WorkingIndicatorOptions): void {
			emitWorkingState();
		},

		setHiddenThinkingLabel(_label?: string): void {
			// Hidden thinking label not supported in RPC mode - requires TUI message rendering access
		},

		setThinkingSummaryProvider(_provider?: ThinkingSummaryProvider): void {
			// Generated thinking summaries not supported in RPC mode - requires TUI message rendering access
		},

		setWidget(key: string, content: unknown, options?: ExtensionWidgetOptions): void {
			const existing = widgetComponents.get(key);
			if (existing) {
				disposeComponentSafe(existing.component);
				widgetComponents.delete(key);
			}
			widgetFactories.delete(key);
			staticWidgets.delete(key);
			lastWidgetLines.delete(key);

			if (content === undefined || Array.isArray(content)) {
				if (Array.isArray(content)) {
					staticWidgets.set(key, {
						lines: [...(content as string[])],
						placement: options?.placement,
					});
				}
				output({
					type: "extension_ui_request",
					id: crypto.randomUUID(),
					method: "setWidget",
					widgetKey: key,
					widgetLines: content as string[] | undefined,
					widgetPlacement: options?.placement,
				} as RpcExtensionUIRequest);
				return;
			}

			if (typeof content === "function") {
				widgetFactories.set(key, {
					factory: content as WidgetFactory,
					placement: options?.placement,
				});
				instantiateWidget(key);
			}
		},

		setFooter(factory: unknown): void {
			disposeComponentSafe(customFooterComponent);
			customFooterComponent = undefined;
			lastFooterLines = undefined;
			footerFactory = typeof factory === "function" ? (factory as FooterFactory) : undefined;

			if (!footerFactory) {
				if (uiCapabilities.components) {
					output({
						type: "extension_ui_request",
						id: crypto.randomUUID(),
						method: "setFooter",
						lines: undefined,
					} as RpcExtensionUIRequest);
				}
				return;
			}

			instantiateFooter();
		},

		setHeader(factory: unknown): void {
			disposeComponentSafe(customHeaderComponent);
			customHeaderComponent = undefined;
			lastHeaderLines = undefined;
			headerFactory = typeof factory === "function" ? (factory as HeaderFactory) : undefined;

			if (!headerFactory) {
				if (uiCapabilities.components) {
					output({
						type: "extension_ui_request",
						id: crypto.randomUUID(),
						method: "setHeader",
						lines: undefined,
					} as RpcExtensionUIRequest);
				}
				return;
			}

			instantiateHeader();
		},

		setTitle(title: string): void {
			// Fire and forget - host can implement terminal title control
			output({
				type: "extension_ui_request",
				id: crypto.randomUUID(),
				method: "setTitle",
				title,
			} as RpcExtensionUIRequest);
		},

		ringBell(): void {
			// Fire and forget - host rings the terminal bell on its real TTY
			output({
				type: "extension_ui_request",
				id: crypto.randomUUID(),
				method: "ring_bell",
			} as RpcExtensionUIRequest);
		},

		setSemanticSurface(
			surfaceKey: string,
			slot: SemanticSurfaceSlot,
			node: SemanticNode | undefined,
			options?: { overlayOptions?: OverlayOptions },
		): void {
			if (node === undefined) {
				semanticSurfaces.delete(surfaceKey);
			} else {
				semanticSurfaces.set(surfaceKey, {
					slot,
					node,
					...(options?.overlayOptions ? { overlayOptions: sanitizeOverlayOptions(options.overlayOptions) } : {}),
				});
			}
			if (!uiCapabilities.semantic) return;
			output({
				type: "extension_ui_request",
				id: crypto.randomUUID(),
				method: "setSemanticSurface",
				surfaceKey,
				slot,
				node,
				...(options?.overlayOptions ? { overlayOptions: sanitizeOverlayOptions(options.overlayOptions) } : {}),
			} as RpcExtensionUIRequest);
		},

		onSemanticAction(handler: SemanticActionHandler): () => void {
			semanticActionHandlers.add(handler);
			return () => {
				semanticActionHandlers.delete(handler);
			};
		},

		requestSemanticDialog<T>(
			key: string,
			node: SemanticNode,
			options?: { title?: string; width?: number; maxHeight?: number; stayOpen?: boolean },
		): Promise<T | undefined> {
			// Blocking dialogs need an explicit ui_attach: legacy viewport_resize capabilities alone never open one.
			if (!attached || !uiCapabilities.semantic) return Promise.resolve(undefined);
			// A dialog with the same key is superseded: the older lifecycle ends as undefined.
			for (const existing of [...semanticDialogs.values()]) {
				if (existing.key !== key) continue;
				semanticDialogs.delete(existing.id);
				output({ type: "semantic_dialog_close", id: existing.id, key } as RpcSemanticDialogEvent);
				existing.resolve(undefined);
			}
			return new Promise<T | undefined>((resolve) => {
				const id = crypto.randomUUID();
				semanticDialogs.set(id, {
					id,
					key,
					node,
					options,
					resolve: (value) => resolve(value as T | undefined),
				});
				output({
					type: "semantic_dialog_open",
					id,
					key,
					node,
					...(options ? { options } : {}),
				} as RpcSemanticDialogEvent);
			});
		},

		updateSemanticDialog(key: string, node: SemanticNode): void {
			for (const dialog of semanticDialogs.values()) {
				if (dialog.key !== key) continue;
				dialog.node = node;
				output({ type: "semantic_dialog_update", id: dialog.id, key, node } as RpcSemanticDialogEvent);
			}
		},

		closeSemanticDialog(key: string): void {
			for (const dialog of [...semanticDialogs.values()]) {
				if (dialog.key !== key) continue;
				semanticDialogs.delete(dialog.id);
				output({ type: "semantic_dialog_close", id: dialog.id, key } as RpcSemanticDialogEvent);
				dialog.resolve(undefined);
			}
		},

		async custom<T>(
			factory: (
				tui: TUI,
				thm: Theme,
				kb: KeybindingsManager,
				done: (result: T) => void,
			) => DisposableComponent | Promise<DisposableComponent>,
			options?: {
				overlay?: boolean;
				overlayOptions?: OverlayOptions | (() => OverlayOptions);
				onHandle?: (handle: OverlayHandle) => void;
				blocked?: { kind: string; message: string };
			},
		): Promise<T> {
			if (!uiCapabilities.overlays) {
				return undefined as never;
			}

			const id = crypto.randomUUID();
			return new Promise<T>((resolve) => {
				let closed = false;
				let entry: RemoteOverlayEntry | undefined;

				const close = (result: T) => {
					if (closed) return;
					closed = true;
					if (entry) {
						activeOverlays.delete(id);
						disposeComponentSafe(entry.component);
						output({
							type: "extension_ui_request",
							id,
							method: "custom_overlay_close",
						} as RpcExtensionUIRequest);
					}
					resolve(result);
				};

				Promise.resolve(factory(virtualTui as unknown as TUI, theme, keybindings, close))
					.then((component) => {
						if (closed || shuttingDown) {
							disposeComponentSafe(component);
							if (!closed) {
								closed = true;
								resolve(undefined as T);
							}
							return;
						}

						const resolved = resolveOverlayOpts(component, options);
						const sanitized = sanitizeOverlayOptions(resolved);
						const lines = component.render(resolveOverlayRenderWidth(resolved, viewport.columns));
						const newEntry: RemoteOverlayEntry = {
							id,
							component,
							options,
							hidden: false,
							focused: !(resolved?.nonCapturing ?? false),
							lastLines: lines,
							lastOptionsJson: sanitized ? JSON.stringify(sanitized) : undefined,
							close: close as (result?: unknown) => void,
						};
						entry = newEntry;
						activeOverlays.set(id, newEntry);

						output({
							type: "extension_ui_request",
							id,
							method: "custom_overlay_open",
							lines,
							overlayOptions: sanitized,
							blocked: options?.blocked,
						} as RpcExtensionUIRequest);

						const handle: OverlayHandle = {
							hide: () => close(undefined as T),
							setHidden: (hidden: boolean) => {
								if (!entry || entry.hidden === hidden) return;
								entry.hidden = hidden;
								const optsNow = resolveOverlayOpts(entry.component, entry.options);
								const sanitizedNow = sanitizeOverlayOptions(optsNow);
								const linesNow = entry.component.render(resolveOverlayRenderWidth(optsNow, viewport.columns));
								entry.lastLines = linesNow;
								entry.lastOptionsJson = sanitizedNow ? JSON.stringify(sanitizedNow) : undefined;
								output({
									type: "extension_ui_request",
									id,
									method: "custom_overlay_update",
									lines: linesNow,
									hidden,
									overlayOptions: sanitizedNow,
								} as RpcExtensionUIRequest);
							},
							isHidden: () => entry?.hidden ?? true,
							focus: () => {
								if (entry) entry.focused = true;
							},
							unfocus: () => {
								if (entry) entry.focused = false;
							},
							isFocused: () => Boolean(entry && entry.focused && !entry.hidden),
							getBounds: () => undefined,
						};
						options?.onHandle?.(handle);
					})
					.catch(() => {
						if (!closed) {
							closed = true;
							resolve(undefined as T);
						}
					});
			});
		},

		pasteToEditor(text: string): void {
			// Paste handling not supported in RPC mode - falls back to setEditorText
			this.setEditorText(text);
		},

		setEditorText(text: string): void {
			cachedEditorText = text;
			// Fire and forget - host can implement editor control
			output({
				type: "extension_ui_request",
				id: crypto.randomUUID(),
				method: "set_editor_text",
				text,
			} as RpcExtensionUIRequest);
		},

		getEditorText(): string {
			return cachedEditorText;
		},

		async editor(title: string, prefill?: string): Promise<string | undefined> {
			const id = crypto.randomUUID();
			return new Promise((resolve, reject) => {
				pendingExtensionRequests.set(id, {
					resolve: (response: RpcExtensionUIResponse) => {
						if ("cancelled" in response && response.cancelled) {
							resolve(undefined);
						} else if ("value" in response) {
							resolve(response.value);
						} else {
							resolve(undefined);
						}
					},
					reject,
				});
				output({ type: "extension_ui_request", id, method: "editor", title, prefill } as RpcExtensionUIRequest);
			});
		},

		addAutocompleteProvider(): void {
			// Autocomplete provider composition is not supported in RPC mode
		},

		setEditorComponent(): void {
			// Custom editor components not supported in RPC mode
		},

		getEditorComponent() {
			// Custom editor components not supported in RPC mode
			return undefined;
		},

		get theme() {
			return theme;
		},

		getAllThemes() {
			return [];
		},

		getTheme(_name: string) {
			return undefined;
		},

		setTheme(_theme: string | Theme) {
			// Theme switching not supported in RPC mode
			return { success: false, error: "Theme switching not supported in RPC mode" };
		},

		getToolsExpanded() {
			// Tool expansion not supported in RPC mode - no TUI
			return false;
		},

		setToolsExpanded(_expanded: boolean) {
			// Tool expansion not supported in RPC mode - no TUI
		},
	});

	runtimeHost.setRebindSession(async () => {
		await rebindSession();
		// Always mirrored to stderr (never stdout, which carries the RPC protocol) for clients that never attach,
		// and buffered for ui_attach when the frontend has not attached yet.
		const diagnostics = runtimeHost.takeUnreportedDiagnostics();
		writeDiagnosticsToStderr(diagnostics);
		bufferPreAttachDiagnostics(diagnostics);
	});

	const rebindSession = async (): Promise<void> => {
		session = runtimeHost.session;
		// The previous session's dialogs end, and the attached frontend is told to drop its surfaces and status.
		resolveAllSemanticDialogs(true);
		if (uiCapabilities.semantic) {
			for (const [surfaceKey, surface] of semanticSurfaces) {
				output({
					type: "extension_ui_request",
					id: crypto.randomUUID(),
					method: "setSemanticSurface",
					surfaceKey,
					slot: surface.slot,
				} as RpcExtensionUIRequest);
			}
		}
		for (const key of statusEntries.keys()) {
			output({ type: "extension_ui_request", id: crypto.randomUUID(), method: "setStatus", statusKey: key } as RpcExtensionUIRequest);
		}
		statusEntries.clear();
		disposeAllUiComponents();
		footerDataProvider.dispose();
		footerDataProvider = new FooterDataProvider(session.sessionManager.getCwd());
		// Subscribe before binding so events emitted by session_start handlers (e.g. appended entries) reach the client.
		unsubscribe?.();
		unsubscribeBackpressure?.();
		unsubscribe = session.subscribe((event) => {
			const jsonEvent = toJsonEvent(event);
			if (event.type === "message_update" && event.message.role === "assistant") {
				const metrics = session.getResponseMetrics()?.facts;
				output(metrics ? { ...jsonEvent, responseMetrics: metrics } : jsonEvent);
			} else if (event.type === "message_end" && event.message.role === "assistant") {
				const metrics = session.getResponseMetrics(event.message)?.facts;
				output(metrics ? { ...jsonEvent, responseMetrics: metrics } : jsonEvent);
			} else {
				output(jsonEvent);
			}
			if (event.type === "agent_settled") {
				checkShutdownRequested();
			}
		});
		unsubscribeBackpressure = session.agent.subscribe(async () => {
			await waitForRawStdoutBackpressure();
		});
		await session.bindExtensions({
			uiContext: createExtensionUIContext(),
			mode: "rpc",
			commandContextActions: {
				waitForIdle: () => session.waitForIdle(),
				newSession: async (options) => runtimeHost.newSession(options),
				fork: async (entryId, forkOptions) => {
					const result = await runtimeHost.fork(entryId, forkOptions);
					return { cancelled: result.cancelled };
				},
				navigateTree: async (targetId, options) => {
					const result = await session.navigateTree(targetId, {
						summarize: options?.summarize,
						customInstructions: options?.customInstructions,
						replaceInstructions: options?.replaceInstructions,
						label: options?.label,
					});
					return { cancelled: result.cancelled };
				},
				switchSession: async (sessionPath, options) => {
					return runtimeHost.switchSession(sessionPath, options);
				},
				reload: async () => {
					await session.reload();
				},
			},
			shutdownHandler: () => {
				shutdownRequested = true;
				// An idle session has no command response or agent_settled left to check the flag.
				// Check on the next tick so the requesting handler finishes first.
				setImmediate(checkShutdownRequested);
			},
			onError: (err) => {
				output({ type: "extension_error", extensionPath: err.extensionPath, event: err.event, error: err.error });
			},
		});
	};

	const registerSignalHandlers = (): void => {
		const signals: NodeJS.Signals[] = ["SIGTERM", "SIGHUP"];

		for (const signal of signals) {
			const exitCode = signal === "SIGHUP" ? 129 : 143;
			// Handlers stay registered until exit: without one, a signal during shutdown would kill
			// the process before dispose() finishes (for example a pending MCP token refresh).
			process.on(signal, () => {
				signalCount++;
				killTrackedDetachedChildren();
				if (!shuttingDown) {
					void shutdown(exitCode, signal);
				} else if (signalCount > 1) {
					// Process managers often close stdin and send SIGTERM together, so one signal
					// during shutdown is not a request to skip cleanup; a repeated one is.
					process.exit(exitCode);
				}
			});
		}
	};

	await rebindSession();
	registerSignalHandlers();

	// Handle a single command
	const handleCommand = async (command: RpcCommand): Promise<RpcResponse | undefined> => {
		const id = command.id;

		switch (command.type) {
			// =================================================================
			// Prompting
			// =================================================================

			case "prompt": {
				// Start prompt handling immediately, but emit the authoritative response only after
				// prompt preflight succeeds. Queued and immediately handled prompts also count as success.
				let preflightSucceeded = false;
				// Extension commands run inside prompt(); defer shutdown requests until it settles.
				activeCommands++;
				void session
					.prompt(command.message, {
						images: command.images,
						streamingBehavior: command.streamingBehavior,
						source: "rpc",
						preflightResult: (disposition) => {
							preflightSucceeded = true;
							output(success(id, "prompt", { disposition }));
						},
					})
					.catch((e) => {
						if (!preflightSucceeded) {
							output(error(id, "prompt", e.message));
						}
					})
					.finally(() => {
						activeCommands--;
						checkShutdownRequested();
					});
				return undefined;
			}

			case "steer": {
				const disposition = await session.steer(command.message, command.images, { source: "rpc" });
				return success(id, "steer", { disposition });
			}

			case "follow_up": {
				const disposition = await session.followUp(command.message, command.images, { source: "rpc" });
				return success(id, "follow_up", { disposition });
			}

			case "abort": {
				// Blocking dialogs end as undefined; the frontend is told to dismiss them.
				resolveAllSemanticDialogs(true);
				await session.abort();
				return success(id, "abort");
			}

			case "clear_queue": {
				return success(id, "clear_queue", session.clearQueue());
			}

			case "new_session": {
				const options = command.parentSession ? { parentSession: command.parentSession } : undefined;
				const result = await runtimeHost.newSession(options);
				return success(id, "new_session", result);
			}

			// =================================================================
			// State
			// =================================================================

			case "get_state": {
				const loadedExtensions = getCompactLoadedExtensionLabels(
					session.resourceLoader.getExtensions().extensions,
				);
				const state: RpcSessionState = {
					model: session.model,
					thinkingLevel: session.thinkingLevel,
					isStreaming: session.isStreaming,
					isCompacting: session.isCompacting,
					steeringMode: session.steeringMode,
					followUpMode: session.followUpMode,
					sessionFile: session.sessionFile,
					sessionId: session.sessionId,
					sessionName: session.sessionName,
					version: VERSION,
					loadedExtensions,
					autoCompactionEnabled: session.autoCompactionEnabled,
					messageCount: session.messages.length,
					pendingMessageCount: session.pendingMessageCount,
					uiCapabilities: { ...uiCapabilities },
				};
				return success(id, "get_state", state);
			}

			// =================================================================
			// Model
			// =================================================================

			case "set_model": {
				const models = session.modelRuntime.getAvailableSnapshot();
				const model = models.find((m) => m.provider === command.provider && m.id === command.modelId);
				if (!model) {
					return error(id, "set_model", `Model not found: ${command.provider}/${command.modelId}`);
				}
				await session.setModel(model);
				return success(id, "set_model", model);
			}

			case "cycle_model": {
				const result = await session.cycleModel();
				if (!result) {
					return success(id, "cycle_model", null);
				}
				return success(id, "cycle_model", result);
			}

			case "get_available_models": {
				const models = session.modelRuntime.getAvailableSnapshot();
				return success(id, "get_available_models", { models });
			}

			// =================================================================
			// Thinking
			// =================================================================

			case "set_thinking_level": {
				session.setThinkingLevel(command.level);
				return success(id, "set_thinking_level");
			}

			case "cycle_thinking_level": {
				const level = session.cycleThinkingLevel();
				if (!level) {
					return success(id, "cycle_thinking_level", null);
				}
				return success(id, "cycle_thinking_level", { level });
			}

			case "get_available_thinking_levels": {
				const levels = session.getAvailableThinkingLevels();
				return success(id, "get_available_thinking_levels", { levels });
			}

			// =================================================================
			// Queue Modes
			// =================================================================

			case "set_steering_mode": {
				session.setSteeringMode(command.mode);
				return success(id, "set_steering_mode");
			}

			case "set_follow_up_mode": {
				session.setFollowUpMode(command.mode);
				return success(id, "set_follow_up_mode");
			}

			// =================================================================
			// Compaction
			// =================================================================

			case "compact": {
				const result = await session.compact(command.customInstructions);
				return success(id, "compact", result);
			}

			case "set_auto_compaction": {
				session.setAutoCompactionEnabled(command.enabled);
				return success(id, "set_auto_compaction");
			}

			// =================================================================
			// Retry
			// =================================================================

			case "set_auto_retry": {
				session.setAutoRetryEnabled(command.enabled);
				return success(id, "set_auto_retry");
			}

			case "abort_retry": {
				session.abortRetry();
				return success(id, "abort_retry");
			}

			// =================================================================
			// Bash
			// =================================================================

			case "bash": {
				const eventResult = await session.extensionRunner.emitUserBash({
					type: "user_bash",
					command: command.command,
					excludeFromContext: command.excludeFromContext ?? false,
					cwd: session.sessionManager.getCwd(),
				});

				if (eventResult?.result) {
					session.recordBashResult(command.command, eventResult.result, {
						excludeFromContext: command.excludeFromContext,
					});
					return success(id, "bash", eventResult.result);
				}

				const result = await session.executeBash(command.command, undefined, {
					excludeFromContext: command.excludeFromContext,
					id,
					operations: eventResult?.operations,
				});
				return success(id, "bash", result);
			}

			case "abort_bash": {
				session.abortBash();
				return success(id, "abort_bash");
			}

			case "background_running_tool": {
				const yielded = yieldForegroundBash();
				if (!yielded.backgrounded) {
					return success(id, "background_running_tool", { backgrounded: false, reason: yielded.reason });
				}
				return success(id, "background_running_tool", {
					backgrounded: true,
					taskId: yielded.taskId,
					pid: yielded.pid,
					command: yielded.command,
				});
			}

			// =================================================================
			// Session
			// =================================================================

			case "get_session_stats": {
				const stats = session.getSessionStats();
				// Footer-only facts that native's Core-style footer needs and that
				// exist only inside Pi. Additive: the fields above are unchanged.
				const footerModel = session.model;
				const footerModels =
					session.scopedModels.length > 0
						? session.scopedModels.map((scoped) => scoped.model)
						: session.modelRuntime.getAvailableSnapshot();
				const routed = session.routedModel;
				const cacheHitRate = session.sessionManager.getLatestCacheHitRate();
				const footer = {
					cwd: session.sessionManager.getCwd(),
					gitBranch: footerDataProvider.getGitBranch(),
					...(cacheHitRate !== undefined ? { latestCacheHitRate: cacheHitRate } : {}),
					compactionCount: session.sessionManager.getCompactionCount(),
					usingSubscription: footerModel
						? footerModel.provider === "kimi-coding" ||
							session.modelRuntime.isUsingSubscription(footerModel.provider)
						: false,
					availableProviderCount: new Set(footerModels.map((m) => m.provider)).size,
					...(routed
						? {
								routedModel: {
									name: routed.model.name || routed.model.id,
									...(routed.thinkingLevel ? { thinkingLevel: routed.thinkingLevel } : {}),
								},
							}
						: {}),
				};
				return success(id, "get_session_stats", { ...stats, footer });
			}

			case "export_html": {
				const path = await session.exportToHtml(command.outputPath);
				return success(id, "export_html", { path });
			}

			case "switch_session": {
				const result = await runtimeHost.switchSession(command.sessionPath);
				if (!result.cancelled && attached) {
					restorePersistedUnsentQueueToFrontend();
				}
				return success(id, "switch_session", result);
			}

			case "fork": {
				const result = await runtimeHost.fork(command.entryId);
				return success(id, "fork", { text: result.selectedText, cancelled: result.cancelled });
			}

			case "clone": {
				const leafId = session.sessionManager.getLeafId();
				if (!leafId) {
					return error(id, "clone", "Cannot clone session: no current entry selected");
				}
				const result = await runtimeHost.fork(leafId, { position: "at" });
				return success(id, "clone", { cancelled: result.cancelled });
			}

			case "get_fork_messages": {
				const messages = session.getUserMessagesForForking();
				return success(id, "get_fork_messages", { messages });
			}

			case "get_entries": {
				const sessionManager = session.sessionManager;
				let entries = sessionManager.getEntries();
				if (command.since !== undefined) {
					const sinceIndex = entries.findIndex((e) => e.id === command.since);
					if (sinceIndex === -1) {
						return error(id, "get_entries", `Entry not found: ${command.since}`);
					}
					entries = entries.slice(sinceIndex + 1);
				}
				return success(id, "get_entries", { entries, leafId: sessionManager.getLeafId() });
			}

			case "get_tree": {
				const sessionManager = session.sessionManager;
				return success(id, "get_tree", { tree: sessionManager.getTree(), leafId: sessionManager.getLeafId() });
			}

			case "get_last_assistant_text": {
				const text = session.getLastAssistantText();
				return success(id, "get_last_assistant_text", { text });
			}

			case "set_session_name": {
				const name = command.name.trim();
				if (!name) {
					return error(id, "set_session_name", "Session name cannot be empty");
				}
				session.setSessionName(name);
				return success(id, "set_session_name");
			}

			// =================================================================
			// Messages
			// =================================================================

			case "get_messages": {
				const branch = session.sessionManager.getBranch();
				const enrichAssistant = (
					message: AgentMessage,
					entry: SessionMessageEntry | undefined,
				): AgentMessage => {
					if (message.role !== "assistant") return message;
					const responseMetrics =
						entry && validResponseMetrics(entry.responseMetrics)
							? entry.responseMetrics
							: session.getResponseMetrics(message)?.facts;
					const thinkingTimings = entry ? validThinkingTimings(entry.thinkingTimings) : undefined;
					if (!responseMetrics && !thinkingTimings) return message;
					return {
						...message,
						...(responseMetrics ? { responseMetrics } : {}),
						...(thinkingTimings ? { thinkingTimings } : {}),
					};
				};
				if (command.includePreCompaction === true) {
					const stripImageBlobs = (message: AgentMessage): AgentMessage => {
						const content = (message as { content?: unknown }).content;
						if (!Array.isArray(content)) return message;
						let changed = false;
						const nextContent = content.map((part) => {
							if (
								part &&
								typeof part === "object" &&
								(part as { type?: unknown }).type === "image" &&
								typeof (part as { data?: unknown }).data === "string" &&
								(part as { data: string }).data.length > 0
							) {
								changed = true;
								return { ...(part as Record<string, unknown>), data: "" };
							}
							return part;
						});
						return changed ? ({ ...message, content: nextContent } as AgentMessage) : message;
					};
					const messages: AgentMessage[] = [];
					for (const entry of branch) {
						const entryMessages = sessionEntryToContextMessages(entry);
						const messageEntry = entry.type === "message" ? entry : undefined;
						for (const message of entryMessages) {
							messages.push(stripImageBlobs(enrichAssistant(message, messageEntry)));
						}
					}
					return success(id, "get_messages", { messages });
				}
				const entriesByMessage = new WeakMap<object, SessionMessageEntry>();
				for (const entry of branch) {
					if (entry.type === "message") entriesByMessage.set(entry.message, entry);
				}
				const messages = session.messages.map((message) =>
					enrichAssistant(message, entriesByMessage.get(message)),
				);
				return success(id, "get_messages", { messages });
			}

			// =================================================================
			// Commands (available for invocation via prompt)
			// =================================================================

			case "get_commands": {
				const commands: RpcSlashCommand[] = [];

				for (const command of session.extensionRunner.getRegisteredCommands()) {
					commands.push({
						name: command.invocationName,
						description: command.description,
						source: "extension",
						sourceInfo: command.sourceInfo,
					});
				}

				for (const template of session.promptTemplates) {
					commands.push({
						name: template.name,
						description: template.description,
						source: "prompt",
						sourceInfo: template.sourceInfo,
					});
				}

				for (const skill of session.resourceLoader.getSkills().skills) {
					commands.push({
						name: `skill:${skill.name}`,
						description: skill.description,
						source: "skill",
						sourceInfo: skill.sourceInfo,
					});
				}

				return success(id, "get_commands", { commands });
			}

			case "ui_attach": {
				const { columns, rows, capabilities } = command;
				if (command.protocolVersion !== RPC_UI_PROTOCOL_VERSION) {
					return error(id, "ui_attach", `Unsupported UI protocol version: ${String(command.protocolVersion)}`);
				}
				if (!Number.isFinite(columns) || columns <= 0 || !Number.isFinite(rows) || rows <= 0) {
					return error(id, "ui_attach", "ui_attach requires positive columns and rows");
				}
				viewport.columns = Math.floor(columns);
				viewport.rows = Math.floor(rows);
				uiCapabilities.components = capabilities.components === true;
				uiCapabilities.overlays = capabilities.overlays === true;
				uiCapabilities.semantic = capabilities.semantic === true;
				attached = true;
				uiDetached = false;
				// Blocking dialogs need semantic support: a downgrade ends them before the replay runs.
				if (!uiCapabilities.semantic) resolveAllSemanticDialogs(false);
				// Idempotent: a second attach replaces dimensions and capabilities and replays current state.
				const diagnostics = preAttachDiagnostics.splice(0);
				const dropped = droppedDiagnostics;
				droppedDiagnostics = 0;
				// Replay is written right after the handshake, synchronously, so the frontend sees the response first.
				const loadedExtensions = getCompactLoadedExtensionLabels(
					session.resourceLoader.getExtensions().extensions,
				);
				const data: RpcUiAttachData = {
					protocolVersion: RPC_UI_PROTOCOL_VERSION,
					sessionId: session.sessionId,
					version: VERSION,
					loadedExtensions,
					capabilities: {
						components: uiCapabilities.components,
						overlays: uiCapabilities.overlays,
						semantic: uiCapabilities.semantic === true,
					},
					preAttachDiagnostics: diagnostics,
					droppedDiagnostics: dropped,
				};
				output(success(id, "ui_attach", data));
				replayUiState();
				restorePersistedUnsentQueueToFrontend();
				return undefined;
			}

			case "ui_detach": {
				attached = false;
				uiDetached = true;
				uiCapabilities.components = false;
				uiCapabilities.overlays = false;
				uiCapabilities.semantic = false;
				// The frontend is gone: blocking dialogs resolve as cancelled without a close event.
				resolveAllSemanticDialogs(false);
				return success(id, "ui_detach");
			}

			case "ui_resync": {
				if (!attached) {
					return error(id, "ui_resync", "ui_resync requires an attached frontend (send ui_attach first)");
				}
				output(success(id, "ui_resync"));
				replayUiState();
				return undefined;
			}

			default: {
				const unknownCommand = command as { type: string };
				return error(id, unknownCommand.type, `Unknown command: ${unknownCommand.type}`);
			}
		}
	};

	let detachInput = () => {};

	/** Dispose the runtime and exit. Runs once; later calls (stdin EOF after a signal) do nothing. */
	async function shutdown(exitCode = 0, signal?: NodeJS.Signals): Promise<void> {
		if (shuttingDown) return;
		shuttingDown = true;
		disposeAllUiComponents();
		footerDataProvider.dispose();
		unsubscribe?.();
		unsubscribeBackpressure?.();
		await runtimeHost.dispose();
		detachInput();
		process.stdin.pause();
		if (signal !== "SIGTERM") {
			await flushRawStdout();
		}
		// dispose() only starts killing a running `bash` command, which on Windows loses the race with
		// exit. After the last await, so it also catches a shell spawned after the abort.
		killTrackedDetachedChildren();
		process.exit(exitCode);
	}

	/**
	 * Shut down if an extension requested it and nothing still needs the process: input is attached,
	 * no command (including a prompt that has not settled) is being handled, and the session is idle.
	 * Each of those ending calls this again.
	 */
	function checkShutdownRequested(): void {
		if (!shutdownRequested || shuttingDown || !inputReady || activeCommands > 0 || !session.isIdle) return;
		void shutdown();
	}

	const handleInputLine = async (line: string) => {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch (parseError: unknown) {
			output(
				error(
					undefined,
					"parse",
					`Failed to parse command: ${parseError instanceof Error ? parseError.message : String(parseError)}`,
				),
			);
			await waitForRawStdoutBackpressure();
			return;
		}

		// Handle extension UI responses
		if (
			typeof parsed === "object" &&
			parsed !== null &&
			"type" in parsed &&
			parsed.type === "extension_ui_response"
		) {
			const response = parsed as RpcExtensionUIResponse;
			const pending = pendingExtensionRequests.get(response.id);
			if (pending) {
				pendingExtensionRequests.delete(response.id);
				pending.resolve(response);
			}
			return;
		}

		// Handle fire-and-forget frontend events (viewport_resize, editor_state, overlay_input, terminal_input)
		if (typeof parsed === "object" && parsed !== null && "type" in parsed) {
			const event = parsed as Partial<RpcFrontendEvent> & Record<string, unknown>;
			if (event.type === "viewport_resize") {
				if (typeof event.columns === "number" && Number.isFinite(event.columns) && event.columns > 0) {
					viewport.columns = Math.floor(event.columns);
				}
				if (typeof event.rows === "number" && Number.isFinite(event.rows) && event.rows > 0) {
					viewport.rows = Math.floor(event.rows);
				}
				// Capability negotiation via resize is legacy-only: a client that attached or detached must use ui_attach.
				const caps = event.capabilities;
				if (caps && typeof caps === "object" && !attached && !uiDetached) {
					if (typeof caps.components === "boolean") {
						uiCapabilities.components = caps.components;
					}
					if (typeof caps.overlays === "boolean") {
						uiCapabilities.overlays = caps.overlays;
					}
					if (typeof caps.semantic === "boolean") {
						uiCapabilities.semantic = caps.semantic;
					}
				}
				instantiatePendingComponents();
				flushComponentRenders();
				return;
			}
			if (event.type === "semantic_dialog_result") {
				const dialog = typeof event.id === "string" ? semanticDialogs.get(event.id) : undefined;
				if (dialog && dialog.key === event.key) {
					semanticDialogs.delete(dialog.id);
					dialog.resolve(event.cancelled === true ? undefined : event.value);
				}
				return;
			}
			if (event.type === "editor_state") {
				if (typeof event.text === "string") {
					cachedEditorText = event.text;
				}
				return;
			}
			if (event.type === "overlay_input") {
				if (typeof event.id === "string" && typeof event.data === "string") {
					const entry = activeOverlays.get(event.id);
					entry?.component.handleInput?.(event.data);
				}
				return;
			}
			if (event.type === "terminal_input") {
				if (typeof event.data === "string") {
					for (const handler of [...terminalInputHandlers]) {
						const res = handler(event.data);
						if (res?.consume) break;
					}
				}
				return;
			}
			if (event.type === "semantic_action") {
				if (typeof event.surfaceKey === "string" && typeof event.actionId === "string") {
					const actionEvent: SemanticActionEvent = {
						...(typeof event.id === "string" ? { id: event.id } : {}),
						surfaceKey: event.surfaceKey,
						actionId: event.actionId,
						...(typeof event.targetId === "string" ? { targetId: event.targetId } : {}),
						...(event.payload !== undefined ? { payload: event.payload } : {}),
					};
					for (const handler of [...semanticActionHandlers]) {
						handler(actionEvent);
					}
				}
				return;
			}
		}

		const command = parsed as RpcCommand;
		activeCommands++;
		try {
			let response: RpcResponse | undefined;
			try {
				response = await handleCommand(command);
			} finally {
				activeCommands--;
			}
			if (response) {
				output(response);
				await waitForRawStdoutBackpressure();
			}
			checkShutdownRequested();
		} catch (commandError: unknown) {
			output(
				error(
					command.id,
					command.type,
					commandError instanceof Error ? commandError.message : String(commandError),
				),
			);
			await waitForRawStdoutBackpressure();
		}
	};

	const onInputEnd = () => {
		void shutdown();
	};
	process.stdin.on("end", onInputEnd);

	detachInput = (() => {
		const detachJsonl = attachJsonlLineReader(process.stdin, (line) => {
			void handleInputLine(line);
		});
		return () => {
			detachJsonl();
			process.stdin.off("end", onInputEnd);
		};
	})();
	inputReady = true;
	// Handle a shutdown requested during startup (e.g. from session_start).
	checkShutdownRequested();

	// Keep process alive forever
	return new Promise(() => {});
}
