import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const sdkRoot = process.env.PI_SUBAGENTS_ACTIVITY_SDK;
assert.ok(sdkRoot, 'PI_SUBAGENTS_ACTIVITY_SDK must name the immutable accepted SDK49');
const U = await import(pathToFileURL(join(sdkRoot, 'dist/index.js')));
const B = await import(pathToFileURL(join(sdkRoot, 'dist/bundle/index.js')));
const { RoutineToolTranscriptContainer } = await import(pathToFileURL(join(sdkRoot, 'dist/modes/interactive/components/routine-tool-transcript.js')));
const { validateCompactHints, sanitizeTranscriptText } = await import(pathToFileURL(join(sdkRoot, 'dist/core/transcript-presentation.js')));
const { stripTerminalSequences } = await import(pathToFileURL(join(sdkRoot, '../tui/dist/index.js')));
const fixture = fileURLToPath(new URL('./fixtures/producer-activity.ts', import.meta.url));
const plain = lines => lines.map(stripTerminalSequences).join('\n');
const prefix = '? worker → supervisor · decision · ';
const lengths = [160, 161, 700];
const longQuestion = 'QUESTION EXCERPT ' + 'question '.repeat(100) + 'QUESTION END';
const longAnswer = 'ANSWER EXCERPT 界😀 é ' + 'answer '.repeat(100) + 'ANSWER END';
const longDiagnostic = 'REAL JOURNAL FAILURE ' + 'diagnostic '.repeat(100) + 'DIAGNOSTIC END';

async function load(sdk) {
 sdk.initTheme('dark');
 const dir = mkdtempSync(join(tmpdir(), 'hint-budget-'));
 const bus = sdk.createEventBus();
 let control;
 bus.on('producer-ready', value => { control = value; });
 const loaded = await sdk.discoverAndLoadExtensions([fixture], dir, join(dir, 'empty-agent'), bus);
 assert.deepEqual(loaded.errors, []);
 const manager = sdk.SessionManager.create(dir, join(dir, 'sessions'));
 manager.appendMessage({ role: 'user', content: [{ type: 'text', text: 'ORIGINAL HUMAN' }, { type: 'image', data: 'OPAQUE IMAGE', mimeType: 'image/png' }], timestamp: 0 });
 const narration = { role: 'assistant', content: [{ type: 'text', text: 'COPY ORIGINAL', textSignature: 'TEXT SIGNATURE' }], api: 'openai-responses', provider: 'openai', model: 'offline', stopReason: 'stop', timestamp: 1, usage: { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
 manager.appendMessage(narration);
 const runner = new sdk.ExtensionRunner(loaded.extensions, loaded.runtime, dir, manager, {});
 const sent = [];
 runner.bindCore({
  sendMessage(message, options) { sent.push({ message, options }); manager.appendCustomMessageEntry(message.customType, message.content, message.display, message.details); },
  appendEntry(type, data) { manager.appendCustomEntry(type, data); },
  getAllTools: () => runner.getAllRegisteredTools().map(x => x.definition),
  getThinkingLevel: () => 'high'
 }, { isIdle: () => true });
 bus.emit('producer-get');
 assert.ok(control);
 control.state.supervisorOwnerSessionId = manager.getSessionId();
 return { ...loaded, sdk, dir, bus, control, runner, manager, sent, narration, async dispose() { control.dispose(); await runner.emit({ type: 'session_shutdown', reason: 'exit' }); } };
}
function custom(h, message) {
 return new h.sdk.CustomMessageComponent({ ...message, role: 'custom', timestamp: 2 }, h.runner.getMessageRenderer(message.customType), undefined, 0, {}, h.runner.getMessageHints(message.customType), h.runner.getMessageActivity(message.customType));
}
function tool(h, args, result) {
 const c = new h.sdk.ToolExecutionComponent('subagent_supervisor', 'reply-call', args, { showImages: false, activityProvider: h.runner.getToolActivity('subagent_supervisor') }, h.runner.getToolDefinition('subagent_supervisor'), { requestRender() {} }, h.dir);
 c.updateArgs(args); c.setArgsComplete(); c.updateResult(result);
 return c;
}
function entryComponent(h, entry) {
 const sink = { children: [], addChild(child) { this.children.push(child); } };
 const mode = history(h, h.manager, sink);
 h.sdk.InteractiveMode.prototype.addCustomEntryToChat.call(mode, entry);
 const component = sink.children.find(child => child.hasContent?.());
 assert.ok(component, 'matching compiled history adapter must construct the entry');
 return component;
}
function accepted(hints) {
 assert.ok(hints);
 const validated = validateCompactHints(hints);
 assert.ok(validated, 'actual SDK49 must accept the whole hint object');
 for (const key of ['label', 'summary', 'error']) if (hints[key] !== undefined) {
  assert.ok(hints[key].length <= 160, key + ' UTF-16 budget');
  assert.ok(hints[key].isWellFormed(), key + ' must not split a surrogate pair');
  assert.equal(validated[key], sanitizeTranscriptText(hints[key]));
 }
 return validated;
}
function snapshot(h) {
 const file = h.manager.getSessionFile();
 assert.ok(existsSync(file));
 const branch = JSON.stringify(h.manager.getBranch());
 const projection = JSON.stringify(h.sdk.convertToLlm(h.manager.buildSessionContext().messages));
 const serializer = h.sdk.serializeConversation(h.sdk.convertToLlm(h.manager.buildSessionContext().messages));
 return () => {
  assert.equal(JSON.stringify(h.manager.getBranch()), branch);
  assert.equal(JSON.stringify(h.sdk.convertToLlm(h.manager.buildSessionContext().messages)), projection);
  assert.equal(h.sdk.serializeConversation(h.sdk.convertToLlm(h.manager.buildSessionContext().messages)), serializer);
 };
}
async function nativeReply(h, journal, answer = longAnswer) {
 const channelDir = join(h.dir, 'channel');
 mkdirSync(join(channelDir, 'requests'), { recursive: true }); mkdirSync(join(channelDir, 'replies'));
 h.control.dirs.push(channelDir);
 const id = 'long-ask';
 writeFileSync(join(channelDir, 'requests', id + '.json'), JSON.stringify({ type: 'subagent.supervisor.request', id, createdAt: Date.now(), reason: 'need_decision', message: longQuestion, expectsReply: true, orchestratorSessionId: h.manager.getSessionId(), runId: 'child-run', agent: 'worker', childIndex: 0 }));
 h.control.channel.start(); assert.ok(h.control.channel.pending.has(id));
 const args = { action: 'reply', replyTo: id, message: answer };
 h.manager.appendMessage({ ...h.narration, content: [{ type: 'toolCall', id: 'reply-call', name: 'subagent_supervisor', arguments: args, thoughtSignature: 'THOUGHT SIGNATURE' }], stopReason: 'toolUse', timestamp: 3 });
 const original = h.runtime.appendEntry;
 // Same retained actual native append-failure boundary, with a diagnostic above160 units.
 if (journal === 'failed') h.runtime.appendEntry = () => { throw new Error(longDiagnostic); };
 if (journal === 'unavailable') h.control.pi.appendEntry = undefined;
 let result;
 try { result = await h.runner.getToolDefinition('subagent_supervisor').execute('reply-call', args); }
 finally { h.runtime.appendEntry = original; delete h.control.pi.appendEntry; }
 assert.equal(JSON.parse(readFileSync(join(channelDir, 'replies', id + '.json'))).message, answer);
 assert.equal(existsSync(join(channelDir, 'requests', id + '.json')), false);
 assert.equal(h.control.channel.pending.size, 0);
 h.manager.appendMessage({ role: 'toolResult', toolCallId: 'reply-call', toolName: 'subagent_supervisor', content: result.content, details: result.details, isError: false, timestamp: 4 });
 return { args, result, id };
}
function history(h, manager, group) {
 const mode = { getAppKeyDisplay:()=> 'Ctrl+O',pendingTools: new Map(), chatContainer: group, loadedResourcesContainer: { children: [] }, pendingMessagesContainer: { children: [] }, sessionManager: manager, session: { extensionRunner: h.runner, modelRuntime: {} }, settingsManager: h.sdk.SettingsManager.inMemory(), getRegisteredToolDefinition: name => h.runner.getToolDefinition(name), getMarkdownThemeWithSettings: () => undefined, getMarkdownTransformers: () => [], toolOutputExpanded: false, outputPad: 0, ui: { requestRender() {} }, addCacheWarmingUsage() {}, showWarning() {}, showStatus() {} };
 for (const name of ['getUserMessageFoldOptions', 'renderSessionItems', 'addMessageToChat', 'addCustomEntryToChat', 'renderSessionEntries', 'rebuildChatFromMessages', 'getUserMessageText', 'toggleActivityInspection', 'toggleToolOutputExpansion', 'setToolsExpanded']) mode[name] = h.sdk.InteractiveMode.prototype[name];
 return mode;
}

for (const [build, sdk] of [['unbundled', U], ['bundled', B]]) {
 for (const length of lengths) test(build + ': supervisorRequestHints composed label at ' + length + ' UTF-16 units accepted/rendered', async () => {
  const h = await load(sdk);
  try {
   const text = 'Q' + 'x'.repeat(length - prefix.length - 1);
   const message = { customType: 'subagent_supervisor_request', content: text, display: true, details: { agent: 'worker', reason: 'need_decision', requestBody: text, expectsReply: true } };
   const hints = accepted(h.runner.getMessageHints(message.customType)(message));
   if (length === 160) assert.equal(hints.label, prefix + text);
   else assert.match(hints.label, /truncated|\.\.\.$/);
   const canonical = JSON.stringify(message), c = custom(h, message);
   assert.equal(c.routineActivity(true), undefined);
   assert.match(plain(c.render(400)), /warning.*Qxxx/);
   c.setExpanded(true); assert.ok(plain(c.render(900)).includes(text)); assert.equal(JSON.stringify(message), canonical);
  } finally { await h.dispose(); }
 });
 test(build + ': all registered hints preserve astral/mixed Unicode/control-safe final field budgets', async () => {
  const h = await load(sdk);
  try {
   const boundary = 'a'.repeat(147 - prefix.length) + '😀' + 'b'.repeat(700);
   const content = '界😀 é ' + boundary + '\u001b[2J\u202eEND';
   const message = { customType: 'subagent_supervisor_request', display: true, content, details: { agent: 'worker', reason: 'need_decision', requestBody: content } };
   const c = custom(h, message), raw = h.runner.getMessageHints(message.customType)(message);
   accepted(raw); assert.equal(raw.label.includes(String.fromCharCode(27)), false); assert.equal(raw.label.includes('\u202e'), false);
   assert.match(plain(c.render(400)), /界😀/); c.setExpanded(true); assert.match(plain(c.render(1200)), /END/);
   const astral = { ...message, content: boundary, details: { ...message.details, requestBody: boundary } };
   const astralHints = accepted(h.runner.getMessageHints(message.customType)(astral)); assert.ok(astralHints.label.isWellFormed());
   const data = { requestId: 'ask', reason: 'need_decision', runId: 'child', agent: content, childIndex: 0, message: content, createdAt: 1 };
   const entry = { type: 'custom', customType: 'subagent_supervisor_reply', data };
   accepted(h.runner.getEntryHints(entry.customType)(entry));
   const reply = entryComponent(h, entry);
   assert.match(plain(reply.render(400)), /supervisor/); reply.setExpanded(true); assert.match(plain(reply.render(1200)), /END/);
  } finally { await h.dispose(); }
 });
 for (const length of lengths) test(build + ': controlNoticeHints summary at ' + length + ' units and generated communication accepted', async () => {
  const h = await load(sdk);
  try {
   const body = 'CONTROL EXCERPT ' + 'c'.repeat(length - 16);
   const event = { type: 'needs_attention', to: 'needs_attention', ts: 1, agent: 'worker', runId: 'control-' + length, message: body, reason: 'tool_failures', recentFailureSummary: 'ACTUAL FAILURE' };
   h.bus.emit('producer-control', { source: 'async', event, noticeText: body });
   const message = h.sent[0].message, hints = accepted(h.runner.getMessageHints(message.customType)(message));
   if (length === 160) assert.equal(hints.summary, body); else assert.match(hints.summary, /truncated|\.\.\.$/);
   const c = custom(h, message); assert.equal(c.routineActivity(true), undefined); assert.match(plain(c.render(400)), /warning.*CONTROL EXCERPT/);
   c.setExpanded(true); assert.ok(plain(c.render(900)).includes(body));
   h.bus.emit('producer-control', { source: 'async', event: { ...event, runId: 'generated-' + length, message: 'GENERATED MEANINGFUL CONTROL ' + 'n'.repeat(700) } });
   const generated = h.sent.at(-1).message;
   assert.ok(generated.content.length > 512); accepted(h.runner.getMessageHints(generated.customType)(generated));
   const g = custom(h, generated); assert.equal(g.routineActivity(true), undefined); assert.match(plain(g.render(400)), /GENERATED MEANINGFUL CONTROL/);
   g.setExpanded(true); assert.ok(plain(g.render(2000)).includes(generated.content.split('\n')[0]));
  } finally { await h.dispose(); }
 });
 for (const length of lengths) test(build + ': supervisorInfrastructureHints delivered body at ' + length + ' units accepted in real tool', async () => {
  const h = await load(sdk);
  try {
   const answer = 'ANSWER EXCERPT ' + 'a'.repeat(length - 15);
   const { args, result } = await nativeReply(h, 'failed', answer);
   const hints = accepted(h.runner.getToolDefinition('subagent_supervisor').getCompactHints({ args, result }));
   assert.equal(hints.error.length, 160); assert.match(hints.error, /REAL JOURNAL FAILURE/);
   const composed = 'supervisor · reply delivered · ' + answer;
   assert.equal(hints.label, composed.length <= 160 ? composed : composed.slice(0, 157) + '...');
   assert.match(hints.label, /ANSWER EXCERPT/); assert.equal(hints.summary, undefined);
   const c = tool(h, args, result); assert.equal(c.routineActivity(true), undefined);
   assert.match(plain(c.render(400)), /warning/); assert.match(plain(c.render(400)), /ANSWER EXCERPT/);
   c.setExpanded(true); assert.ok(plain(c.render(3000)).includes(answer));
  } finally { await h.dispose(); }
 });
 for (const journal of ['recorded', 'failed', 'unavailable']) test(build + ': native long reply ' + journal + ' journal delivery/readability/persistence', async () => {
  const h = await load(sdk);
  try {
   const { args, result, id } = await nativeReply(h, journal);
   const question = h.sent.find(x => x.message.customType === 'subagent_supervisor_request').message;
   accepted(h.runner.getMessageHints(question.customType)(question));
   assert.match(plain(custom(h, question).render(400)), /QUESTION EXCERPT/);
   assert.equal(result.details.journal.status, journal);
   const c = tool(h, args, result);
   const entries = h.manager.getBranch().filter(e => e.type === 'custom' && e.customType === 'subagent_supervisor_reply');
   if (journal === 'recorded') {
    assert.equal(result.content[0].text, 'Replied to supervisor request ' + id + '.'); assert.equal(result.details.deliveredMessage, undefined);
    assert.equal(c.routineActivity(true).kind, 'receipt'); assert.equal(entries.length, 1); assert.equal(entries[0].data.message, longAnswer);
    accepted(h.runner.getEntryHints(entries[0].customType)(entries[0]));
    const reply = entryComponent(h, entries[0]);
    assert.match(plain(reply.render(400)), /ANSWER EXCERPT/); reply.setExpanded(true); assert.ok(plain(reply.render(1200)).includes(longAnswer));
   } else {
    assert.equal(c.routineActivity(true), undefined); assert.equal(entries.length, 0); assert.equal(result.details.deliveredMessage, longAnswer);
    const hints = accepted(h.runner.getToolDefinition('subagent_supervisor').getCompactHints({ args, result }));
    assert.equal(hints.status, 'warning'); assert.match(hints.error, new RegExp('journal ' + journal));
    if (journal === 'failed') { assert.ok(result.details.journal.error.length > 160); assert.match(hints.error, /REAL JOURNAL FAILURE/); }
    assert.match(plain(c.render(400)), /warning/); assert.match(plain(c.render(400)), new RegExp('journal ' + journal)); assert.match(plain(c.render(400)), /ANSWER EXCERPT/);
    c.setExpanded(true); assert.ok(plain(c.render(2000)).includes(longAnswer)); if (journal === 'failed') assert.ok(plain(c.render(3000)).includes(longDiagnostic));
   }
   const invariant = snapshot(h), file = h.manager.getSessionFile(), disk = readFileSync(file);
   const reopened = sdk.SessionManager.open(file); assert.equal(JSON.stringify(reopened.getBranch()), JSON.stringify(h.manager.getBranch()));
   assert.equal(JSON.stringify(sdk.convertToLlm(reopened.buildSessionContext().messages)), JSON.stringify(sdk.convertToLlm(h.manager.buildSessionContext().messages)));
   assert.equal(sdk.serializeConversation(sdk.convertToLlm(reopened.buildSessionContext().messages)), sdk.serializeConversation(sdk.convertToLlm(h.manager.buildSessionContext().messages)));
   assert.ok(disk.toString().includes('OPAQUE IMAGE')); assert.ok(disk.toString().includes('TEXT SIGNATURE')); assert.ok(disk.toString().includes('THOUGHT SIGNATURE'));
   assert.equal(sdk.AgentSession.prototype.getLastAssistantText.call({ messages: [h.narration] }), 'COPY ORIGINAL');
   if (sdk === U) {
    const group = new RoutineToolTranscriptContainer(); const mode = history(h, reopened, group); mode.rebuildChatFromMessages();
    const summary = plain(group.render(400)); assert.doesNotMatch(summary, /QUESTION EXCERPT/);
    if (journal !== 'recorded') assert.match(summary, /ANSWER EXCERPT/); else assert.doesNotMatch(summary, /ANSWER EXCERPT/);
    assert.match(summary, /COPY ORIGINAL[^\n]*\n/);
    const communications = group.children.filter(child => child.routineActivity?.(true) === undefined && !(child instanceof h.sdk.ToolExecutionComponent));
    assert.ok(communications.every(child => !plain(child.render(400)).includes('QUESTION EXCERPT')));
    if (journal !== 'recorded') assert.equal(group.children.filter(child => child instanceof h.sdk.ToolExecutionComponent && child.routineActivity(true) === undefined).length, 1);
    assert.equal(group.children.filter(child => child.routineActivity?.(true)?.kind === 'receipt').length, journal === 'recorded' ? 3 : 1);
    assert.doesNotMatch(summary, /\d+\s+(?:calls?|task results?)/);
    if (journal === 'recorded') { assert.match(summary, /3 receipts?/); assert.equal((summary.match(/ANSWER EXCERPT/g) || []).length, 0); }
    else assert.match(summary, new RegExp('journal ' + journal));
    const beforeFrames = h.control.calls.message + h.control.calls.tool;
    mode.toggleActivityInspection(); mode.toggleToolOutputExpansion(); assert.ok(plain(group.render(3000)).includes(longAnswer));
    assert.equal(h.control.calls.message + h.control.calls.tool, beforeFrames);
   }
   invariant(); assert.deepEqual(readFileSync(file), disk);
   const evidence = process.env.PI_SUBAGENTS_HINT_EVIDENCE;
   if (evidence) {
    const target = join(evidence, build + '-' + journal); mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'session.jsonl'), disk);
    writeFileSync(join(target, 'reply.json'), readFileSync(join(h.dir, 'channel', 'replies', 'long-ask.json')));
    writeFileSync(join(target, 'verification.json'), JSON.stringify({ build, journal, question, args, result, branch: h.manager.getBranch(), projection: sdk.convertToLlm(h.manager.buildSessionContext().messages), serialized: sdk.serializeConversation(sdk.convertToLlm(h.manager.buildSessionContext().messages)) }, null, 2) + '\n');
   }

  } finally { await h.dispose(); }
 });
}
