import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const source = readFileSync(new URL('../../extensions/working-stopwatch.ts', import.meta.url), 'utf8');
const stopwatch = await import(`data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(source, { mode: 'strip' })).toString('base64')}`);
const sdk = process.env.PI_SUBAGENTS_ACTIVITY_SDK;

for (const path of ['live', 'reload']) for (const boundary of ['empty', 'answer', 'error', 'aborted', 'length']) {
 test(`${path}: foreground settlement preserves ${boundary} transcript grouping`, { skip: !sdk }, async () => {
  const load = relative => import(pathToFileURL(join(sdk, 'dist', relative)).href);
  const { SessionManager } = await load('core/session-manager.js');
  const { InteractiveMode } = await load('modes/interactive/interactive-mode.js');
  const { RoutineToolTranscriptContainer } = await load('modes/interactive/components/routine-tool-transcript.js');
  const { initTheme, getMarkdownTheme } = await load('modes/interactive/theme/theme.js');
  const { stripAnsi } = await load('utils/ansi.js');
  const { normalizeTranscriptPresentation } = await load('core/transcript-presentation.js');
  initTheme('dark');
  const dir = mkdtempSync(join(tmpdir(), 'foreground-transcript-'));
  try {
   const manager = SessionManager.create('/tmp', dir);
   const handlers = new Map();
   let renderer, hints, now = 0;
   const recorded = [];
   stopwatch.registerWorkingStopwatch({
    on: (name, fn) => handlers.set(name, fn),
    registerEntryRenderer: (_name, fn) => renderer = fn,
    registerEntryHints: (_name, fn) => hints = fn,
    appendEntry: (name, data) => recorded.push(manager.getEntry(manager.appendCustomEntry(name, data))),
   }, { now: () => now, epochNow: () => 1e12 + now, setInterval: () => 1, clearInterval() {} });
   const ctx = { mode: 'tui', ui: { setWidget() {}, setStatus() {} } };
   const chatContainer = new RoutineToolTranscriptContainer();
   chatContainer.setActivityPresentation('summary');
   const mode = {
    isInitialized: true, programStatus: { handleEvent() {} }, footer: { invalidate() {} },
    chatContainer, pendingTools: new Map(), entriesRenderedByBoundaryCompaction: new Set(),
    ui: { requestRender() {} }, sessionManager: manager,
    session: { modelRuntime: {}, extensionRunner: {
     getEntryRenderer: () => renderer, getEntryHints: () => hints,
     getEntryActivity: () => undefined, getToolActivity: () => undefined,
    } },
    settingsManager: { getShowTerminalProgress: () => false, getShowCacheMissNotices: () => false,
     getShowImages: () => false, getImageWidthCells: () => undefined, getTranscriptPresentation: normalizeTranscriptPresentation },
    getRegisteredToolDefinition: () => undefined, clearStatusIndicator() {},
    maybeShowThinkingDropNotice() {}, maybeShowCacheMissNotice() {}, maybeSuggestBugReport() {},
    getMarkdownThemeWithSettings: getMarkdownTheme, getMarkdownTransformers: () => [],
    updatePendingMessagesDisplay() {}, toolOutputExpanded: false, outputPad: 0,
   };
   for (const name of ['handleEvent', 'addMessageToChat', 'addCustomEntryToChat', 'renderSessionEntries', 'renderSessionItems']) mode[name] = InteractiveMode.prototype[name];
   const assistant = (content, stopReason = 'stop') => ({ role: 'assistant', content, api: 'faux', provider: 'faux', model: 'fixture',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason, timestamp: 1e12 + now });
   async function message(value) {
    if (path === 'live') {
     await mode.handleEvent({ type: 'message_start', message: value });
     await mode.handleEvent({ type: 'message_end', message: value });
    }
    manager.appendMessage(value);
   }
   // Async wake prompts are durable model input, but not human-directed transcript messages.
   await message({ role: 'user', content: 'Inspect subagent updates above', display: false, timestamp: 1e12 });
   handlers.get('agent_start')({}, ctx);
   await message(assistant([{ type: 'toolCall', id: 'first', name: 'subagent', arguments: {} }], 'toolUse'));
   const final = assistant(boundary === 'answer' ? [{ type: 'text', text: 'Human-directed answer.' }] : [], ['error', 'aborted', 'length'].includes(boundary) ? boundary : 'stop');
   final.errorMessage = 'provider failed';
   await message(final);
   handlers.get('message_end')({ message: final }, ctx);
   now = 12000;
   handlers.get('agent_settled')({}, ctx);
   if (path === 'live') await mode.handleEvent({ type: 'entry_appended', entry: recorded[0] });
   await message({ role: 'user', content: 'Inspect subagent updates above', display: false, timestamp: 1e12 + now });
   await message(assistant([{ type: 'toolCall', id: 'second', name: 'subagent', arguments: {} }], 'toolUse'));
   await message(assistant([]));
   const reopened = SessionManager.open(manager.getSessionFile());
   assert.equal(reopened.getBranch().filter(entry => entry.customType === stopwatch.RUN_ENTRY_TYPE).length, 1);
   assert.doesNotMatch(JSON.stringify(reopened.buildSessionContext().messages), /foreground-run-v1/);
   if (path === 'reload') { mode.sessionManager = reopened; mode.renderSessionEntries(reopened.getBranch()); }
   const output = stripAnsi(chatContainer.render(160).join('\n'));
   assert.equal((output.match(/\bactivity\b/g) ?? []).length, boundary === 'empty' ? 1 : 2, output);
   assert.doesNotMatch(output, /No answer text|Model ended without a reply|Inspect subagent updates/);
   if (boundary === 'empty' || boundary === 'answer') assert.doesNotMatch(output, /Foreground Run/);
   if (boundary === 'answer') assert.match(output, /Human-directed answer\./);
   if (boundary === 'error') { assert.match(output, /Error: provider failed/); assert.match(output, /Foreground Run.*failed/); }
   if (boundary === 'aborted') { assert.match(output, path === 'live' ? /Operation aborted/ : /provider failed/); assert.match(output, /Foreground Run.*interrupted/); }
   if (boundary === 'length') assert.match(output, /Response was truncated/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
 });
}
