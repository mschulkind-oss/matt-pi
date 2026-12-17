// Architecture and invariants: docs/reference/self-profiling-harness.md
await import("./perf-resolver.mjs");
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const { createAssistantMessageEventStream, fauxAssistantMessage } = await import("@earendil-works/pi-ai");
const {
  createAgentSessionRuntime,
  createAgentSessionServices,
  createAgentSessionFromServices,
  InteractiveMode,
  SessionManager,
  SettingsManager,
} = await import("@earendil-works/pi-coding-agent");
const { Container, strayOutputCapture } = await import("@earendil-works/pi-tui");

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));

export const SHIPPED_EXTENSION_PATHS = Object.freeze([
  join(REPO_ROOT, "extensions/footer.ts"),
  join(REPO_ROOT, "extensions/perf-flight-recorder.ts"),
  join(REPO_ROOT, "extensions/usage-capture.ts"),
  join(REPO_ROOT, "forks/pi-subagents/index.ts"),
  join(REPO_ROOT, "forks/pi-background-tasks/index.ts"),
  join(REPO_ROOT, "forks/pi-automode/extensions/auto-mode.ts"),
  join(REPO_ROOT, "forks/pi-extensions/packages/pi-session-recap/index.ts"),
]);

/**
 * Headless in-memory Terminal implementation capturing raw ANSI output.
 */
export class HeadlessTerminal {
  #inputHandler;
  #resizeHandler;
  #columns;
  #rows;
  #onWrite;
  chunks = [];
  totalBytes = 0;

  constructor({ columns = 120, rows = 40, onWrite } = {}) {
    this.#columns = columns;
    this.#rows = rows;
    this.#onWrite = onWrite;
  }

  start(onInput, onResize) {
    this.#inputHandler = onInput;
    this.#resizeHandler = onResize;
  }

  stop() {
    this.#inputHandler = undefined;
    this.#resizeHandler = undefined;
  }

  async drainInput() {}

  write(data) {
    this.chunks.push(data);
    this.totalBytes += data.length;
    this.#onWrite?.(data);
    if (data.includes("\x1b[c") && this.#inputHandler) {
      queueMicrotask(() => {
        this.#inputHandler?.("\x1b[?62;22c");
      });
    }
  }

  get supportsFrameAckProbe() {
    return false;
  }

  get columns() {
    return this.#columns;
  }

  get rows() {
    return this.#rows;
  }

  get kittyProtocolActive() {
    return true;
  }

  moveBy() {}
  hideCursor() {}
  showCursor() {}
  clearLine() {}
  clearFromCursor() {}
  clearScreen() {}
  setTitle() {}
  setProgress() {}
  setProgramStatus() {}
  setPasteHandler() {}

  sendInput(data) {
    this.#inputHandler?.(data);
  }

  resize(columns, rows) {
    this.#columns = columns;
    this.#rows = rows;
    this.#resizeHandler?.();
  }
}

export const FAKE_MODEL_ID = "perf-fake-model";
export const FAKE_PROVIDER_ID = "perf-fake";

/**
 * Deterministic in-process fake streaming provider.
 * @param {object} [options]
 * @param {Array<{ chunks?: string[], toolCalls?: Array<{ id: string, name: string, arguments: Record<string, unknown> }>, stopReason?: "stop" | "toolUse" }>} [options.turns]
 */
export function createFakeStreamingProvider(options = {}) {
  const turns = options.turns ?? [{ chunks: ["Hello from fake provider."] }];
  let turnIndex = 0;

  return {
    baseUrl: "http://127.0.0.1:0",
    apiKey: "perf-fake-key",
    api: "openai-responses",
    models: [
      {
        id: FAKE_MODEL_ID,
        name: "Perf Fake Model",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200000,
        maxTokens: 16384,
      },
    ],
    streamSimple(model) {
      const stream = createAssistantMessageEventStream();
      const spec = turns[Math.min(turnIndex, turns.length - 1)] ?? { chunks: ["OK"] };
      turnIndex++;

      queueMicrotask(async () => {
        const chunks = spec.chunks ?? [];
        const toolCalls = spec.toolCalls ?? [];
        const content = [];
        const partial = fauxAssistantMessage(content, {
          api: model.api,
          provider: model.provider,
          model: model.id,
          stopReason: "stop",
        });

        stream.push({ type: "start", partial });

        if (chunks.length > 0) {
          const textBlock = { type: "text", text: "" };
          content.push(textBlock);
          const contentIndex = content.length - 1;
          stream.push({ type: "text_start", contentIndex, partial });
          for (const delta of chunks) {
            textBlock.text += delta;
            stream.push({ type: "text_delta", contentIndex, delta, partial });
            await Promise.resolve();
          }
          stream.push({ type: "text_end", contentIndex, content: textBlock.text, partial });
        }

        for (const tc of toolCalls) {
          const tcBlock = {
            type: "toolCall",
            id: tc.id,
            name: tc.name,
            arguments: tc.arguments ?? {},
          };
          content.push(tcBlock);
          const contentIndex = content.length - 1;
          const argsJson = JSON.stringify(tc.arguments ?? {});
          stream.push({ type: "toolcall_start", contentIndex, partial });
          stream.push({ type: "toolcall_delta", contentIndex, delta: argsJson, partial });
          stream.push({ type: "toolcall_end", contentIndex, toolCall: tcBlock, partial });
          await Promise.resolve();
        }

        const reason = spec.stopReason ?? (toolCalls.length > 0 ? "toolUse" : "stop");
        const finalMessage = fauxAssistantMessage(content, {
          api: model.api,
          provider: model.provider,
          model: model.id,
          stopReason: reason,
        });
        stream.push({ type: "done", reason, message: finalMessage });
        stream.end();
      });

      return stream;
    },
  };
}

/**
 * Boot a real InteractiveMode + TuiAltScreen + shipped extensions with a fake provider.
 */
export async function createHeadlessTuiSession(options = {}) {
  const scratchBase = process.env.YOLO_DURABLE_DIR || tmpdir();
  const rootDir = mkdtempSync(join(scratchBase, "pi-perf-harness-"));
  const cwd = join(rootDir, "cwd");
  const agentDir = join(rootDir, "agent");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(agentDir, { recursive: true });

  const extensionPaths = options.extensionPaths ?? SHIPPED_EXTENSION_PATHS;
  const extensionFactories = [];
  for (const extPath of extensionPaths) {
    const mod = await import(extPath);
    if (typeof mod.default === "function") {
      extensionFactories.push(mod.default);
    }
  }
  const fakeProvider = createFakeStreamingProvider({ turns: options.turns });

  const terminal = new HeadlessTerminal({
    columns: options.columns ?? 120,
    rows: options.rows ?? 40,
  });

  const sessionManager = SessionManager.inMemory(cwd);

  const createRuntime = async ({ cwd: rtCwd, agentDir: rtAgentDir, sessionManager: rtSessionManager, sessionStartEvent }) => {
    const settingsManager = SettingsManager.inMemory({
      quietStartup: true,
      checkForUpdates: false,
      enableSkillCommands: false,
    });

    const services = await createAgentSessionServices({
      cwd: rtCwd,
      agentDir: rtAgentDir,
      settingsManager,
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        extensionFactories,
      },
    });

    services.modelRuntime.registerProvider(FAKE_PROVIDER_ID, fakeProvider);
    const model = services.modelRuntime.getAllModels(FAKE_PROVIDER_ID).find((m) => m.id === FAKE_MODEL_ID);
    const result = await createAgentSessionFromServices({
      services,
      sessionManager: rtSessionManager,
      sessionStartEvent,
      model,
      noTools: options.noTools ?? true,
    });

    return {
      ...result,
      services,
      diagnostics: services.diagnostics,
    };
  };

  const runtime = await createAgentSessionRuntime(createRuntime, {
    cwd,
    agentDir,
    sessionManager,
  });

  const mode = new InteractiveMode(runtime, {
    terminal,
    tuiMode: options.tuiMode ?? "alt",
    verbose: false,
  });

  await mode.init();

  const tui = mode.ui;
  let frameListener = undefined;
  const renderer = Reflect.get(mode, "renderer");
  const origDoRender = renderer && typeof renderer.doRender === "function" ? renderer.doRender : undefined;
  if (origDoRender) {
    renderer.doRender = function wrappedDoRender(...args) {
      const startMs = performance.now();
      const res = origDoRender.apply(this, args);
      frameListener?.(performance.now() - startMs);
      return res;
    };
  }

  async function flushRender() {
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
  }

  async function renderNow() {
    tui.renderNow();
    await flushRender();
  }

  function setFrameListener(listener) {
    frameListener = listener;
  }

  async function dispose() {
    try {
      if (origDoRender && renderer) {
        renderer.doRender = origDoRender;
      }
      await mode.session?.extensionRunner?.emit?.({ type: "session_shutdown" });
      mode.stop();
      strayOutputCapture.deactivate();
      strayOutputCapture.setListener(undefined);
      strayOutputCapture.clear();
      await runtime.dispose?.();
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  }

  return {
    rootDir,
    cwd,
    agentDir,
    terminal,
    runtime,
    session: runtime.session,
    sessionManager: runtime.session.sessionManager,
    mode,
    tui,
    renderer,
    chatContainer: mode.chatContainer,
    footer: Reflect.get(mode, "footer"),
    editor: Reflect.get(mode, "editor"),
    transcriptScrollView: Reflect.get(mode, "transcriptScrollView"),
    ContainerClass: Container,
    SessionManagerClass: SessionManager,
    flushRender,
    renderNow,
    setFrameListener,
    dispose,
  };
}
