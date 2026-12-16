import { KeybindingsManager } from "../../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadExtensions } from '../../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js';
import { visibleWidth } from '@earendil-works/pi-tui';
import { loadThemeFromPath } from '../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js';
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = process.env.APPROVAL_PACKAGE_ROOT ?? resolve('.');
const probe = process.env.APPROVAL_PROBE ?? resolve('tests/fixtures/donor-probe.ts');
globalThis.fetch = () => { throw Error("network forbidden in native UI/SDK proof"); };
const loaded = await loadExtensions([probe], root);
assert.deepEqual(loaded.errors, []);
assert.equal(loaded.extensions.length, 1);
assert.equal(loaded.extensions[0].handlers.size, 0);
assert.equal(loaded.extensions[0].commands.size, 0);
assert.equal(loaded.extensions[0].tools.size, 0);
assert.equal(JSON.parse(readFileSync(new URL('../../node_modules/@earendil-works/pi-coding-agent/package.json', import.meta.url))).version, '0.99.1');
const adapter = globalThis.__approvalAdapter;
const themePath = process.env.APPROVAL_THEME ?? '/home/agent/.pi/agent/themes/dark-readable.json';
const themeFallback = fileURLToPath(new URL('../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/dark.json', import.meta.url));
const theme = loadThemeFromPath(existsSync(themePath) ? themePath : themeFallback);
const keys = new KeybindingsManager();
const input = { path: 'a.txt', content: 'BEGIN' + '界🧑‍💻é'.repeat(500) + 'END' };
const payload = adapter.approvalPayload('write', '/workspace', input);
async function mount({ columns = 80, rows = 24, signal = new AbortController().signal, timeout = 10000, reuse = true } = {}) {
  let component, closeCount = 0, toolsExpanded = false;
  const terminal = { columns, rows, write() { throw Error('no notifications'); } };
  const ui = {
    getToolsExpanded: () => toolsExpanded, setToolsExpanded: v => { toolsExpanded = v; },
    custom: factory => new Promise(done => {
      component = factory({ terminal, requestRender() {} }, theme, keys, value => { closeCount++; done(value); });
    }),
  };
  const pending = adapter.requestDonorApproval({ mode: 'tui', hasUI: true, ui }, payload, signal, reuse, timeout);
  // Lazy donor import is processed by Pi, not Node's TS loader.
  for (let i = 0; !component && i < 200; i++) await new Promise(r => setTimeout(r, 5));
  assert.ok(component, 'original component mounted');
  return { component, terminal, pending, closeCount: () => closeCount };
}
for (const [key, expected] of [['1', 'once'], ['2', 'session'], ['3', 'deny'], ['\x1b', 'deny'], ['\r', 'deny']]) {
  test(`fresh render ${JSON.stringify(key)} immediately decides ${expected}`, async () => {
    const m = await mount();
    const lines = m.component.render(80);
    assert.match(lines.join('\n'), /\(1\) Allow once/);
    assert.match(lines.join('\n'), /\(2\) Allow this EXACT action for current session/);
    assert.match(lines.join('\n'), /▶ \(3\) Deny/);
    assert.doesNotMatch(lines.join('\n'), /then again|\(b\)|Yes|\(3\) No/);
    m.component.handleInput(key);
    assert.equal(await m.pending, expected);
    assert.equal(m.closeCount(), 1);
  });
}
for (const width of [40, 80]) {
  test(`complete details scroll and pinned controls fit width ${width}`, async () => {
    const m = await mount({ columns: width });
    m.component.render(width);
    m.component.handleInput('\x0f');
    let seen = '';
    for (let i = 0; i < 60; i++) {
      const lines = m.component.render(width);
      assert.ok(lines.length <= 22);
      assert.ok(lines.every(l => visibleWidth(l) <= width));
      assert.match(lines.join('\n'), /\(1\) Allow once/);
      seen += lines.join('\n');
      m.component.handleInput('\x1b[6~');
    }
    assert.match(seen, /BEGIN/); assert.match(seen, /END/);
    m.component.handleInput('\x1b[5~'); m.component.render(width);
    m.component.handleInput('3'); assert.equal(await m.pending, 'deny');
  });
}
test('reason editor remains original, Escape denies even there', async () => {
  const m = await mount(); m.component.render(80); m.component.handleInput('r');
  assert.match(m.component.render(80).join('\n'), /Reason \(required\)/);
  m.component.handleInput('not now'); m.component.render(80); m.component.handleInput('\r');
  assert.equal(await m.pending, 'deny');
  const n = await mount(); n.component.render(80); n.component.handleInput('r'); n.component.render(80); n.component.handleInput('\x1b');
  assert.equal(await n.pending, 'deny');
});
test('resize requires a fresh render, not an extra confirm after repaint', async () => {
  const m = await mount(); m.component.render(80); m.terminal.columns = 40;
  m.component.handleInput('1'); assert.equal(m.closeCount(), 0);
  m.component.render(40); m.component.handleInput('1'); assert.equal(await m.pending, 'once');
});
for (const size of [[20,24], [80,8]]) {
  test(`unusable viewport ${size} closes deny`, async () => {
    const m = await mount({ columns: size[0], rows: size[1] }); m.component.render(size[0]);
    assert.equal(await m.pending, 'deny'); assert.equal(m.closeCount(), 1);
  });
}
for (const reason of ['abort', 'timeout']) {
  test(`${reason} closes actual mounted donor UI`, async () => {
    const c = new AbortController(); const m = await mount({ signal: c.signal, timeout: 100 });
    m.component.render(80); if (reason === 'abort') c.abort();
    assert.equal(await m.pending, 'deny'); assert.equal(m.closeCount(), 1);
    m.component.handleInput('1'); assert.equal(m.closeCount(), 1);
  });
}
test('terminal injection is escaped in every payload field; complete serialization rejects omitted data', () => {
  const p = adapter.approvalPayload('evil\x1b]52;x\x07\u202e', '/x\x1b[2J', { command: '\x1b[31m', hidden: 'visible' });
  assert.doesNotMatch(JSON.stringify(p), /\u001b|\u0007|\u202e/);
  assert.match(p.evidence.at(-1).text, /hidden/);
  for (const input of [{ omitted: undefined }, { x: NaN }, { toJSON() { return {}; } }]) assert.throws(() => adapter.approvalPayload('x', '/', input));
});
test('version and internal output mismatch fail closed', async () => {
  assert.throws(() => adapter.validateDonorManifest({ name: '@gotgenes/pi-permission-system', version: '36.2.2' }));
  let done;
  const bad = adapter.decorateDonorComponent({ render: () => ['unexpected'], handleInput() {}, invalidate() {} },
    { columns: 80, rows: 24 }, keys, theme, v => { done = v; });
  assert.deepEqual(bad.render(80), []); assert.equal(done.state, 'denied');
});
test('actual host theme snapshot', async () => {
  const m = await mount(); const lines = m.component.render(80);
  assert.ok(lines.some(l => /\x1b\[/.test(l)), 'real theme colors');
  if (process.env.APPROVAL_ARTIFACTS) writeFileSync(resolve(process.env.APPROVAL_ARTIFACTS, 'host-theme-render.txt'), lines.join('\n'));
  m.component.handleInput('3'); await m.pending;
});
const { setupHookTest, baseConfig, createFakeCtx } = globalThis.__approvalHarness;
async function manualHarness(responses = ['2']) {
  const ctx = createFakeCtx(); let prompts = 0, expanded = false, rendered = [];
  ctx.ui.getToolsExpanded = () => expanded; ctx.ui.setToolsExpanded = v => { expanded = v; };
  ctx.ui.custom = factory => new Promise(done => {
    const component = factory({ terminal: { columns: 80, rows: 24, write() {} }, requestRender() {} }, theme, keys, done);
    rendered.push(component.render(80).join('\n'));
    component.handleInput(responses[prompts++] ?? '3');
  });
  const config = baseConfig({ enabled: false });
  const h = await setupHookTest({ ctx, config });
  const original = h.pi.getAllTools;
  const definition = { name: 'bash', description: 'native shell', parameters: { type: 'object' },
    sourceInfo: { source: 'builtin', path: 'builtin:bash', scope: 'temporary', origin: 'top-level' } };
  h.pi.getAllTools = () => [...original(), definition];
  return { ...h, definition, config, rendered, prompts: () => prompts };
}
const bashCall = { toolName: 'bash', input: { command: 'echo consent', timeout: 1 } };
test('root exact session approval survives next turn; does not become Bash-wide', async () => {
  const h = await manualHarness();
  assert.equal(await h.emit('tool_call', structuredClone(bashCall), h.ctx), undefined);
  await h.emit('before_agent_start', { systemPrompt: '', systemPromptOptions: { contextFiles: [] } }, h.ctx);
  assert.equal(await h.emit('tool_call', structuredClone(bashCall), h.ctx), undefined);
  assert.equal(h.prompts(), 1);
  for (const call of [{ toolName: 'bash', input: { command: 'echo consent', timeout: 2 } },
    { toolName: 'bash', input: { command: 'echo different', timeout: 1 } }, { toolName: 'unknown', input: bashCall.input }]) {
    assert.equal((await h.emit('tool_call', call, h.ctx))?.block, true);
  }
  assert.equal(h.classifierCalls, 0);
});
for (const change of ['model_select','session_before_tree','session_before_fork','session_before_switch','session_shutdown','off','reload','tools','cwd','policy']) {
  test(`session consent revoked on ${change}`, async () => {
    const h = await manualHarness(); await h.emit('tool_call', structuredClone(bashCall), h.ctx);
    if (change === 'tools') h.definition.description += ' changed';
    else if (change === 'cwd') h.ctx.cwd += '/other';
    else if (change === 'policy') h.config.deniedPaths.push('/new-policy');
    else if (['off', 'reload'].includes(change)) await h.commands.get('automode').handler(change, h.ctx);
    else await h.emit(change, {}, h.ctx);
    assert.equal((await h.emit('tool_call', structuredClone(bashCall), h.ctx))?.block, true);
  });
}
test('protected writes and uncertain definitions honestly offer approval once only', async () => {
  const h = await manualHarness(['2', '3', '2', '3']);
  const custom = { toolName: 'unknown', input: {} };
  assert.equal(await h.emit('tool_call', custom, h.ctx), undefined);
  assert.equal((await h.emit('tool_call', custom, h.ctx))?.block, true);
  const protectedCall = { toolName: 'write', input: { path: '.gitignore', content: 'test' } };
  assert.equal(await h.emit('tool_call', protectedCall, h.ctx), undefined);
  assert.equal((await h.emit('tool_call', protectedCall, h.ctx))?.block, true);
  assert.ok(h.rendered.every(lines => lines.includes('session reuse unavailable')));
});
test('mutated pending input, metadata, or policy cannot unlock', async () => {
  for (const change of ['input','definition','policy']) {
    const h = await manualHarness(['1']); const call = structuredClone(bashCall);
    const original = h.ctx.ui.custom;
    h.ctx.ui.custom = factory => original((...args) => {
      const component = factory(...args);
      if (change === 'input') call.input.command = 'echo changed';
      if (change === 'definition') h.definition.description = 'changed';
      if (change === 'policy') h.config.deniedPaths.push('/changed');
      return component;
    });
    assert.equal((await h.emit('tool_call', call, h.ctx))?.block, true);
  }
});
test('simultaneous root calls serialize dialogs and each needs fresh consent', async () => {
  const h = await manualHarness(['1', '3']); let active = 0, max = 0;
  const original = h.ctx.ui.custom;
  h.ctx.ui.custom = async (...args) => { active++; max = Math.max(max, active); await new Promise(r => setTimeout(r, 10));
    try { return await original(...args); } finally { active--; } };
  const calls = await Promise.all([h.emit('tool_call', structuredClone(bashCall), h.ctx), h.emit('tool_call', structuredClone(bashCall), h.ctx)]);
  assert.equal(max, 1); assert.equal(calls[0], undefined); assert.equal(calls[1]?.block, true);
});
test('root grants never authorize delegated children or other root instances, including headless roots', async () => {
  const h = await manualHarness();
  await h.emit('tool_call', structuredClone(bashCall), h.ctx);
  h.ctx.hasUI = false;
  assert.equal(await h.emit('tool_call', structuredClone(bashCall), h.ctx), undefined, 'genuine previous exact consent can cover a headless root call');
  const bridge = globalThis.__childApprovalBridge;
  const guard = bridge.openChildGuard(h.ctx.sessionManager, { childId: 'child', sessionId: 'child-session', runId: 'run' });
  try {
    assert.equal((await guard.evaluate({ ...structuredClone(bashCall), cwd: h.ctx.cwd, toolCallId: 'child-call' })).decision, 'block');
  } finally { guard.close(); }
  const other = await manualHarness(['3']);
  assert.equal((await other.emit('tool_call', structuredClone(bashCall), other.ctx))?.block, true);
});
test('real native SDK metadata, production gate, and original UI cooperate without executing tools or calling a model', async () => {
  const { createAgentSession, SessionManager, SettingsManager, ModelRuntime } = await import('@earendil-works/pi-coding-agent');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const cwd = mkdtempSync(resolve(process.env.APPROVAL_ARTIFACTS ?? tmpdir(), 'approval-sdk-'));
  const extensions = await loadExtensions([resolve(root, 'extensions/auto-mode.ts')], cwd);
  assert.deepEqual(extensions.errors, []); assert.equal(extensions.extensions.length, 1);
  assert.deepEqual([...extensions.extensions[0].commands.keys()].sort(), ['auto-mode', 'automode']);
  assert.deepEqual([...extensions.extensions[0].tools.keys()], ['automode_inspect']);
  assert.equal(extensions.extensions[0].handlers.get('tool_call').length, 1, 'one gate, no donor hooks');
  const resourceLoader = { getExtensions: () => extensions, getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }), getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }), getSystemPrompt: () => '', getAppendSystemPrompt: () => [], extendResources() {}, async reload() {} };
  const modelRuntime = await ModelRuntime.create({ authPath: resolve(cwd, 'auth.json'), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  modelRuntime.streamSimple = () => { throw Error('no cloud calls allowed'); };
  const { session } = await createAgentSession({ cwd, agentDir: cwd, modelRuntime, resourceLoader,
    sessionManager: SessionManager.inMemory(cwd), settingsManager: SettingsManager.inMemory() });
  let prompts = 0, expanded = false;
  const ui = { notify() {}, setStatus() {}, setWidget() {}, theme,
    getToolsExpanded: () => expanded, setToolsExpanded: v => { expanded = v; },
    custom: factory => new Promise(done => {
      prompts++; const component = factory({ terminal: { columns: 80, rows: 24, write() {} }, requestRender() {} }, theme, keys, done);
      assert.match(component.render(80).join('\n'), /EXACT action/); component.handleInput('2');
    }) };
  try {
    await session.bindExtensions({ uiContext: ui, mode: 'tui' });
    await session.prompt('/automode off'); // Extension command only, no model prompt.
    const event = { type: 'tool_call', toolCallId: 'sdk-native', ...structuredClone(bashCall) };
    assert.equal(await session.extensionRunner.emitToolCall(event), undefined);
    assert.equal(await session.extensionRunner.emitToolCall(structuredClone(event)), undefined);
    assert.equal(prompts, 1);
    session.extensionRunner.setUIContext(undefined, 'json');
    assert.equal(await session.extensionRunner.emitToolCall(structuredClone(event)), undefined);
    assert.equal((await session.extensionRunner.emitToolCall({ ...event, input: { command: 'echo not consent' } }))?.block, true);
    assert.equal((await session.extensionRunner.emitToolCall({ ...event, input: { command: 'rm -rf /' } }))?.block, true);
    const child = globalThis.__childApprovalBridge.openChildGuard(session.sessionManager, { childId: 'native-child', sessionId: 'child', runId: 'run' });
    try { assert.equal((await child.evaluate({ ...event, cwd })).decision, 'block'); } finally { child.close(); }
  } finally { session.dispose(); rmSync(cwd, { recursive: true, force: true }); }
});
test('narrow 40x12 view pins all controls or denies, never offers clipped approval', async () => {
  const m = await mount({ columns: 40, rows: 12 }); const lines = m.component.render(40);
  if (lines.length) {
    assert.ok(lines.length <= 10); assert.ok(lines.every(l => visibleWidth(l) <= 40));
    assert.match(lines.join('\n'), /\(1\) Allow once/); assert.match(lines.join('\n'), /\(3\) Deny/);
    m.component.handleInput('1'); assert.equal(await m.pending, 'once');
  } else assert.equal(await m.pending, 'deny');
});
for (const lifecycle of ['off', 'reload', 'model_select', 'session_before_tree']) {
  test(`root ${lifecycle} invalidation closes an actually mounted dialog`, async () => {
    const h = await manualHarness(); let mounted, closed = 0;
    const waiting = new Promise(resolve => { mounted = resolve; });
    h.ctx.ui.custom = factory => new Promise(done => {
      const c = factory({ terminal: { columns: 80, rows: 24, write() {} }, requestRender() {} }, theme, keys,
        value => { closed++; done(value); });
      c.render(80); mounted(c);
    });
    const pending = h.emit('tool_call', structuredClone(bashCall), h.ctx);
    const c = await waiting;
    if (['off','reload'].includes(lifecycle)) await h.commands.get('automode').handler(lifecycle, h.ctx);
    else await h.emit(lifecycle, {}, h.ctx);
    assert.equal((await pending)?.block, true); assert.equal(closed, 1);
    c.handleInput('1'); assert.equal(closed, 1);
  });
}
test('native protected write cannot record or reuse session consent', async () => {
  const h = await manualHarness(['2','3']); const original = h.pi.getAllTools;
  h.pi.getAllTools = () => [...original(), { ...h.definition, name: 'write', sourceInfo: { ...h.definition.sourceInfo, path: 'builtin:write' } }];
  const call = { toolName: 'write', input: { path: '.gitignore', content: 'probe' } };
  assert.equal(await h.emit('tool_call', call, h.ctx), undefined);
  assert.match(h.rendered[0], /session reuse unavailable/);
  assert.equal((await h.emit('tool_call', call, h.ctx))?.block, true);
});
test('active loadout, model identity, session replacement and mode round trip revoke root consent', async () => {
  for (const change of ['active', 'model', 'session', 'mode']) {
    const h = await manualHarness(['2','3']); let active = ['bash'];
    h.pi.getActiveTools = () => active;
    await h.emit('tool_call', structuredClone(bashCall), h.ctx);
    if (change === 'active') active = [];
    else if (change === 'model') h.ctx.model.id = 'different';
    else if (change === 'session') await h.emit('session_start', {}, h.ctx);
    else { await h.commands.get('automode').handler('on', h.ctx); await h.commands.get('automode').handler('off', h.ctx); }
    assert.equal((await h.emit('tool_call', structuredClone(bashCall), h.ctx))?.block, true);
  }
});
test('missing UI, false positive UI promises, and ignored done callbacks cannot grant', async () => {
  const c = new AbortController(); const m = await mount({ signal: c.signal });
  m.component.render(80); c.abort(); assert.equal(await m.pending, 'deny');
  for (const ui of [{}, { custom: async () => ({ approved: true, state: 'approved_for_session' }) }]) {
    assert.equal(await adapter.requestDonorApproval({ mode: 'tui', hasUI: true, ui }, payload, new AbortController().signal, true, 100), 'deny');
  }
  let closed = 0;
  const ui = { custom: factory => { factory({ terminal: { columns: 80, rows: 24, write() {} }, requestRender() {} }, theme, keys, () => { closed++; }); return new Promise(() => {}); } };
  assert.equal(await adapter.requestDonorApproval({ mode: 'tui', hasUI: true, ui }, payload, new AbortController().signal, true, 30), 'deny');
  assert.equal(closed, 1);
});
test('protected symlink changes revoke usable consent and invalidate pending session decisions', async () => {
  const { mkdtempSync, mkdirSync, rmSync, symlinkSync, unlinkSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  for (const pending of [false, true]) {
    const cwd = mkdtempSync(resolve(process.env.APPROVAL_ARTIFACTS ?? tmpdir(), 'approval-path-'));
    try {
      mkdirSync(resolve(cwd, 'ordinary')); mkdirSync(resolve(cwd, '.git'));
      symlinkSync(resolve(cwd, 'ordinary'), resolve(cwd, 'alias'));
      const h = await manualHarness(['2', '3']); h.ctx.cwd = cwd;
      const originalTools = h.pi.getAllTools;
      h.pi.getAllTools = () => [...originalTools(), { ...h.definition, name: 'write', sourceInfo: { ...h.definition.sourceInfo, path: 'builtin:write' } }];
      const change = () => { unlinkSync(resolve(cwd, 'alias')); symlinkSync(resolve(cwd, '.git'), resolve(cwd, 'alias')); };
      const event = { toolName: 'write', input: { path: 'alias/probe.txt', content: 'not executed' } };
      if (pending) {
        const originalUi = h.ctx.ui.custom;
        h.ctx.ui.custom = factory => originalUi((...args) => {
          const c = factory(...args); const originalRender = c.render;
          return { ...c, render(width) { const lines = originalRender(width); change(); return lines; } };
        });
        assert.equal((await h.emit('tool_call', event, h.ctx))?.block, true);
      } else {
        assert.equal(await h.emit('tool_call', event, h.ctx), undefined);
        change();
        assert.equal((await h.emit('tool_call', event, h.ctx))?.block, true);
        assert.match(h.rendered.at(-1), /session reuse unavailable/);
      }
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  }
});
