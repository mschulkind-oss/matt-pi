import assert from 'node:assert/strict';
import test from 'node:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const sdkRoot = process.env.PI_SUBAGENTS_ACTIVITY_SDK;
assert.ok(sdkRoot, 'PI_SUBAGENTS_ACTIVITY_SDK must name the frozen public SDK');
const U = await import(pathToFileURL(join(sdkRoot, 'dist/index.js')));
const B = await import(pathToFileURL(join(sdkRoot, 'dist/bundle/index.js')));
const { RoutineToolTranscriptContainer } = await import(pathToFileURL(join(sdkRoot, 'dist/modes/interactive/components/routine-tool-transcript.js')));
const { validateCompactHints } = await import(pathToFileURL(join(sdkRoot, 'dist/core/transcript-presentation.js')));
const { stripTerminalSequences } = await import(pathToFileURL(join(sdkRoot, '../tui/dist/index.js')));
const fixture = fileURLToPath(new URL('./fixtures/producer-activity.ts', import.meta.url));
const plain = lines => lines.map(stripTerminalSequences).join('\n');
const answer = 'DEFAULT ANSWER EXCERPT 界😀 é ' + 'chosen answer '.repeat(80) + 'ANSWER TAIL';
const question = 'DEFAULT QUESTION ' + 'request '.repeat(80) + 'QUESTION TAIL';
const diagnostic = 'REAL JOURNAL FAILURE ' + 'diagnostic '.repeat(80) + 'DIAGNOSTIC TAIL';
const usage = { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

async function setup(sdk) {
 sdk.initTheme('dark');
 const dir = mkdtempSync(join(tmpdir(), 'default-width-'));
 const bus = sdk.createEventBus();
 let control;
 bus.on('producer-ready', value => { control = value; });
 const loaded = await sdk.discoverAndLoadExtensions([fixture], dir, join(dir, 'empty-agent'), bus);
 assert.deepEqual(loaded.errors, []);
 const manager = sdk.SessionManager.create(dir, join(dir, 'sessions'));
 manager.appendMessage({ role: 'user', content: [{ type: 'text', text: 'ORIGINAL HUMAN' }, { type: 'image', data: 'OPAQUE IMAGE', mimeType: 'image/png' }], timestamp: 1 });
 const narration = { role: 'assistant', content: [{ type: 'text', text: 'SIGNED ORIGINAL', textSignature: 'TEXT SIGNATURE' }], api: 'openai-responses', provider: 'openai', model: 'offline', stopReason: 'stop', timestamp: 2, usage };
 manager.appendMessage(narration);
 const runner = new sdk.ExtensionRunner(loaded.extensions, loaded.runtime, dir, manager, {});
 const sent = [];
 runner.bindCore({ sendMessage(message, options) { sent.push({ message, options }); manager.appendCustomMessageEntry(message.customType, message.content, message.display, message.details); }, appendEntry(type, data) { manager.appendCustomEntry(type, data); }, getAllTools: () => runner.getAllRegisteredTools().map(x => x.definition), getThinkingLevel: () => 'high' }, { isIdle: () => true });
 bus.emit('producer-get'); assert.ok(control); control.state.supervisorOwnerSessionId = manager.getSessionId();
 assert.equal(sdk.SettingsManager.inMemory().getTranscriptPresentation().maxLines, 2);
 return { ...loaded, sdk, dir, runner, manager, sent, control, narration, async dispose() { control.dispose(); await runner.emit({ type: 'session_shutdown', reason: 'exit' }); } };
}
function component(h, args, result) {
 // No presentation override: exercise actual SDK compact/maxLines2 defaults.
 const c = new h.sdk.ToolExecutionComponent('subagent_supervisor', 'reply-call', args, { showImages: false, activityProvider: h.runner.getToolActivity('subagent_supervisor') }, h.runner.getToolDefinition('subagent_supervisor'), { requestRender() {} }, h.dir);
 c.updateArgs(args); c.setArgsComplete(); c.updateResult(result); return c;
}
function history(h, manager, group) {
 const mode = { getAppKeyDisplay:()=> 'Ctrl+O',pendingTools: new Map(), chatContainer: group, loadedResourcesContainer: { children: [] }, pendingMessagesContainer: { children: [] }, sessionManager: manager, session: { extensionRunner: h.runner, modelRuntime: {} }, settingsManager: h.sdk.SettingsManager.inMemory(), getRegisteredToolDefinition: name => h.runner.getToolDefinition(name), getMarkdownThemeWithSettings: () => undefined, getMarkdownTransformers: () => [], toolOutputExpanded: false, outputPad: 0, ui: { requestRender() {} }, addCacheWarmingUsage() {}, showWarning() {}, showStatus() {} };
 for (const name of ['getUserMessageFoldOptions', 'renderSessionItems', 'addMessageToChat', 'addCustomEntryToChat', 'renderSessionEntries', 'rebuildChatFromMessages', 'getUserMessageText', 'toggleActivityInspection', 'toggleToolOutputExpansion', 'setToolsExpanded']) mode[name] = h.sdk.InteractiveMode.prototype[name];
 return mode;
}
function accepted(hints) {
 assert.ok(validateCompactHints(hints), 'actual public SDK accepts the whole object');
 for (const key of ['label', 'summary', 'error']) if (hints[key] !== undefined) {
  assert.ok(hints[key].length <= 160); assert.ok(hints[key].isWellFormed());
  assert.equal(hints[key].includes(String.fromCharCode(27)), false);
 }
}
function readable(lines, journal) {
 assert.ok(lines.length <= 2, 'do not widen default compact allocation');
 const text = plain(lines);
 assert.match(text, /warning/); assert.match(text, /reply delivered/);
 assert.match(text, new RegExp('journal ' + journal));
 assert.match(text, /DEFAULT ANSWER EXCERPT/);
 assert.equal((text.match(/DEFAULT ANSWER EXCERPT/g) || []).length, 1);
 return text;
}
async function deliver(h, journal, deliveredAnswer = answer) {
 const mailbox = join(h.dir, 'mailbox'); mkdirSync(join(mailbox, 'requests'), { recursive: true }); mkdirSync(join(mailbox, 'replies')); h.control.dirs.push(mailbox);
 const id = 'default-ask';
 writeFileSync(join(mailbox, 'requests', id + '.json'), JSON.stringify({ type: 'subagent.supervisor.request', id, createdAt: Date.now(), reason: 'need_decision', message: question, expectsReply: true, orchestratorSessionId: h.manager.getSessionId(), runId: 'child', agent: 'worker', childIndex: 0 }));
 h.control.channel.start(); assert.ok(h.control.channel.pending.has(id));
 const args = { action: 'reply', replyTo: id, message: deliveredAnswer };
 h.manager.appendMessage({ ...h.narration, content: [{ type: 'toolCall', id: 'reply-call', name: 'subagent_supervisor', arguments: args, thoughtSignature: 'THOUGHT SIGNATURE' }], stopReason: 'toolUse', timestamp: 3 });
 const original = h.runtime.appendEntry, order = [], file = h.manager.getSessionFile(), before = readFileSync(file), beforeBranch = h.manager.getBranch();
 const replyFile = join(mailbox, 'replies', id + '.json');
 h.runtime.appendEntry = (type, data) => {
  order.push({ type, replyAlreadyDelivered: existsSync(replyFile), deliveredBody: existsSync(replyFile) ? JSON.parse(readFileSync(replyFile)).message : undefined });
  if (journal === 'failed') throw new Error(diagnostic);
  return h.manager.appendCustomEntry(type, data);
 };
 if (journal === 'unavailable') h.control.pi.appendEntry = undefined;
 let mode, result;
 if (journal === 'fs-failed') { mode = statSync(file).mode & 0o777; chmodSync(file, 0o444); }
 try { result = await h.runner.getToolDefinition('subagent_supervisor').execute('reply-call', args); }
 finally { h.runtime.appendEntry = original; delete h.control.pi.appendEntry; if (mode !== undefined) chmodSync(file, mode); }
 assert.equal(JSON.parse(readFileSync(replyFile)).message, deliveredAnswer);
 assert.equal(h.control.channel.pending.size, 0); assert.equal(existsSync(join(mailbox, 'requests', id + '.json')), false);
 assert.equal(Boolean(result.isError), false);
 const status = journal === 'fs-failed' ? 'failed' : journal;
 assert.equal(result.details.journal.status, status);
 if (journal !== 'unavailable') { assert.equal(order[0].replyAlreadyDelivered, true); assert.equal(order[0].deliveredBody, deliveredAnswer); }
 const memoryJournal = h.manager.getBranch().filter(e => e.type === 'custom' && e.customType === 'subagent_supervisor_reply');
 if (journal === 'fs-failed') {
  assert.match(result.details.journal.error, /EACCES/); assert.ok(result.details.journal.error.length > 0); // Actual permission diagnostic length depends on the temporary path; long diagnostics are tested independently.
  assert.deepEqual(readFileSync(file), before); assert.equal(memoryJournal.length, 0, 'failed journal is not published');
  assert.equal(h.manager.getEntries().some(e => e.type === 'custom' && e.customType === 'subagent_supervisor_reply'), false);
  assert.deepEqual(h.manager.getBranch(), beforeBranch);
  assert.deepEqual(h.sdk.SessionManager.open(file).getBranch(), beforeBranch);
 } else assert.equal(memoryJournal.length, journal === 'recorded' ? 1 : 0);
 h.manager.appendMessage({ role: 'toolResult', toolCallId: 'reply-call', toolName: 'subagent_supervisor', content: result.content, details: result.details, isError: false, timestamp: 4 });
 const reopened = h.sdk.SessionManager.open(file);
 if (journal === 'fs-failed') {
  assert.equal(h.manager.getBranch().at(-1).parentId, beforeBranch.at(-1).id, 'later result continues from the last committed parent');
  assert.equal(reopened.getEntries().some(e => e.id === h.manager.getBranch().at(-1).parentId), true);
 }
 assert.deepEqual(reopened.getBranch(), h.manager.getBranch());
 assert.deepEqual(h.sdk.convertToLlm(reopened.buildSessionContext().messages), h.sdk.convertToLlm(h.manager.buildSessionContext().messages));
 assert.equal(h.sdk.serializeConversation(h.sdk.convertToLlm(reopened.buildSessionContext().messages)), h.sdk.serializeConversation(h.sdk.convertToLlm(h.manager.buildSessionContext().messages)));
 return { args, result, id, status, file, before, beforeBranch, reopened, replyFile, order };
}

for (const [build, sdk] of [['unbundled', U], ['bundled', B]]) {
 for (const width of [80, 120]) test(build + ': independent ordinary width ' + width + ' long diagnostic does not crowd actual answer', async () => {
  const h = await setup(sdk);
  try {
   const { args, result } = await deliver(h, 'failed');
   const c = component(h, args, result); assert.equal(c.routineActivity(true), undefined);
   readable(c.render(width), 'failed');
  } finally { await h.dispose(); }
 });

 for (const units of [160, 161, 700]) test(build + ': composed infrastructure early-answer label ' + units + ' UTF-16 units', async () => {
  const h = await setup(sdk);
  try {
   const prefix = 'supervisor · reply delivered · ';
   const body = 'BODY UNIT ' + 'x'.repeat(units - prefix.length - 10);
   const { args, result } = await deliver(h, 'failed', body);
   const hints = h.runner.getToolDefinition('subagent_supervisor').getCompactHints({ args, result }); accepted(hints);
   assert.equal((prefix + body).length, units); assert.equal(hints.summary, undefined);
   if (units === 160) assert.equal(hints.label, prefix + body); else assert.match(hints.label, /\.\.\.$/);
   assert.equal(hints.error.length, 160); assert.match(hints.error, /REAL JOURNAL FAILURE/);
   const c = component(h, args, result); assert.equal(c.routineActivity(true), undefined);
   for (const width of [80, 120, 400]) { const text = plain(c.render(width)); assert.match(text, /BODY UNIT/); assert.match(text, /warning/); assert.match(text, /journal failed/); assert.equal((text.match(/BODY UNIT/g) || []).length, 1); }
   c.setExpanded(true); assert.ok(plain(c.render(4000)).includes(body));
  } finally { await h.dispose(); }
 });
 test(build + ': real delivered Unicode/control-safe prefix clipping stays single and recoverable', async () => {
  const h = await setup(sdk);
  try {
   const prefix = 'supervisor · reply delivered · ';
   const lead = 'DEFAULT ANSWER EXCERPT 界😀 é ';
   const body = lead + 'x'.repeat(156 - prefix.length - lead.length) + '😀' + 'z'.repeat(700) + String.fromCharCode(27) + '[2J';
   const { args, result } = await deliver(h, 'failed', body);
   const hints = h.runner.getToolDefinition('subagent_supervisor').getCompactHints({ args, result }); accepted(hints); assert.equal(hints.summary, undefined);
   assert.equal(hints.label, (prefix + body).slice(0, 156) + '...'); assert.equal(hints.label.length, 159);
   const c = component(h, args, result); for (const width of [80, 120, 400]) readable(c.render(width), 'failed');
   c.setExpanded(true); assert.match(plain(c.render(4000)), /DEFAULT ANSWER EXCERPT/); assert.equal(result.details.deliveredMessage, body); assert.ok(hints.label.isWellFormed());
  } finally { await h.dispose(); }
 });

 for (const journal of ['failed', 'unavailable', 'fs-failed', 'recorded']) test(build + ': actual native ' + journal + ' journal default80/120 disclosure, no wide duplicate and canonical detail', async () => {
  const h = await setup(sdk);
  try {
   const state = await deliver(h, journal), { args, result, status } = state;
   const branch = JSON.stringify(h.manager.getBranch()), model = JSON.stringify(sdk.convertToLlm(h.manager.buildSessionContext().messages)), serialized = sdk.serializeConversation(sdk.convertToLlm(h.manager.buildSessionContext().messages)), disk = readFileSync(state.file);
   const c = component(h, args, result), renders = {};
   if (journal === 'recorded') {
    assert.equal(result.content[0].text, 'Replied to supervisor request ' + state.id + '.'); assert.equal(result.details.deliveredMessage, undefined); assert.equal(c.routineActivity(true).kind, 'receipt');
   } else {
    assert.equal(c.routineActivity(true), undefined); assert.equal(result.details.deliveredMessage, answer);
    accepted(h.runner.getToolDefinition('subagent_supervisor').getCompactHints({ args, result }));
    for (const width of [80, 120, 400]) renders[width] = readable(c.render(width), status);
    if (journal === 'failed') assert.match(renders[80], /REAL JOURNAL FAILURE/);
   }
   if (sdk === U) {
    const group = new RoutineToolTranscriptContainer(), mode = history(h, state.reopened, group); mode.rebuildChatFromMessages();
    for (const width of [80, 120, 400]) {
     const text = plain(group.render(width)); assert.doesNotMatch(text, /DEFAULT QUESTION/);
     if (journal !== 'recorded') { assert.match(text, /DEFAULT ANSWER EXCERPT/); assert.equal((text.match(/DEFAULT ANSWER EXCERPT/g) || []).length, 1); }
     else assert.doesNotMatch(text, /DEFAULT ANSWER EXCERPT/);
     assert.doesNotMatch(text, /\d+\s+(?:calls?|task results?)/);
     if (journal !== 'recorded') { assert.match(text, /warning/); assert.match(text, new RegExp('journal ' + status)); }
     else assert.match(text, /3 receipts?/);
    }
    assert.equal(group.children.filter(child => child.routineActivity?.(true)?.kind === 'receipt').length, journal === 'recorded' ? 3 : 1);
    const calls = h.control.calls.message + h.control.calls.tool; mode.toggleActivityInspection(); mode.toggleToolOutputExpansion(); assert.ok(plain(group.render(4000)).includes(answer)); assert.equal(h.control.calls.message + h.control.calls.tool, calls);
   }
   c.setExpanded(true); const full = plain(c.render(4000)); assert.ok(full.includes(answer)); if (journal === 'failed') assert.ok(full.includes(diagnostic)); if (journal === 'fs-failed') assert.ok(full.includes(result.details.journal.error));
   const calls = h.control.calls.message + h.control.calls.tool;
   for (const width of [1, 2, 40, 80, 120, 400]) { c.render(width); c.invalidate(); }
   assert.equal(h.control.calls.message + h.control.calls.tool, calls);
   assert.equal(sdk.AgentSession.prototype.getLastAssistantText.call({ messages: [h.narration] }), 'SIGNED ORIGINAL');
   for (const signature of ['OPAQUE IMAGE', 'TEXT SIGNATURE', 'THOUGHT SIGNATURE']) assert.ok(disk.toString().includes(signature));
   assert.equal(JSON.stringify(h.manager.getBranch()), branch); assert.equal(JSON.stringify(sdk.convertToLlm(h.manager.buildSessionContext().messages)), model); assert.equal(sdk.serializeConversation(sdk.convertToLlm(h.manager.buildSessionContext().messages)), serialized); assert.deepEqual(readFileSync(state.file), disk);
   const evidence = process.env.PI_SUBAGENTS_DEFAULT_WIDTH_EVIDENCE;
   if (evidence) {
    const target = join(evidence, build + '-' + journal); mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'before.jsonl'), state.before); writeFileSync(join(target, 'after.jsonl'), disk); writeFileSync(join(target, 'reply.json'), readFileSync(state.replyFile));
    writeFileSync(join(target, 'verification.json'), JSON.stringify({ build, journal, status, renders, args, result, order: state.order, memoryBranch: h.manager.getBranch(), reopenedBranch: state.reopened.getBranch(), core31DivergenceObserved: JSON.stringify(h.manager.getBranch()) !== JSON.stringify(state.reopened.getBranch()), model: sdk.convertToLlm(h.manager.buildSessionContext().messages), serialized }, null, 2) + '\n');
   }
  } finally { await h.dispose(); }
 });
}
