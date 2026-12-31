import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';
const source = new URL('../../extensions/session-lifecycle.ts', import.meta.url);
const js = stripTypeScriptTypes(readFileSync(source, 'utf8'), { mode: 'strip' });
const mod = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);
const at = Date.UTC(2026, 9, 9, 20, 42, 5);
function fixture({ persisted = false, mode = 'tui', hintsSupported = true, activitySupported = true, registrationFailure } = {}) {
  const handlers = new Map(), entries = [], registrations = [];
  let renderer, hints, activity;
  const pi = {
    on: (name, handler) => handlers.set(name, handler),
    appendEntry: (customType, data) => entries.push({ type: 'custom', customType, data }),
    registerEntryRenderer: (_name, fn) => renderer = fn,
    sendMessage() { throw Error('must not inject startup into model context'); },
  };
  if (hintsSupported) pi.registerEntryHints = (name, fn) => {
    if (registrationFailure?.api === 'hints') throw registrationFailure.error;
    registrations.push(['hints', name]); hints = fn;
  };
  if (activitySupported) pi.registerEntryActivity = (name, fn) => {
    if (registrationFailure?.api === 'activity') throw registrationFailure.error;
    registrations.push(['activity', name]); activity = fn;
    return () => {};
  };
  mod.registerSessionLifecycle(pi, { now: () => at, persisted: () => persisted });
  const ctx = { mode, sessionManager: { getSessionId: () => 'session', getSessionFile: () => '/session.jsonl' } };
  return { entries, registrations, hints: entry => hints?.(entry), activity: entry => activity?.(entry),
    emit: reason => handlers.get('session_start')({ reason }, ctx),
    render: (entry, width = 100, theme = { fg: (_tone, text) => text }) => renderer(entry, { expanded: false }, theme)?.render(width) };
}
for (const [hintsSupported, activitySupported] of [[true, true], [false, false], [true, false], [false, true]]) {
  test(`entry registrations independently respect API availability: hints=${hintsSupported}, activity=${activitySupported}`, () => {
    const h = fixture({ hintsSupported, activitySupported }); h.emit('startup');
    assert.deepEqual(h.registrations, [
      ...(hintsSupported ? [['hints', mod.SESSION_LIFECYCLE_ENTRY]] : []),
      ...(activitySupported ? [['activity', mod.SESSION_LIFECYCLE_ENTRY]] : []),
    ]);
    assert.equal(h.entries.length, 1);
    const tones = [];
    const rendered = h.render(h.entries[0], 100, { fg: (tone, text) => { tones.push(tone); return text; } })[0];
    assert.deepEqual(tones, ['dim']);
    assert.match(rendered, /^─── Started at .* ───$/);
    const label = rendered.slice('─── '.length, -' ───'.length);
    assert.deepEqual(h.hints(h.entries[0]), hintsSupported
      ? { label, status: 'info' } : undefined);
    assert.deepEqual(h.activity(h.entries[0]), activitySupported
      ? { disposition: 'communication', origin: 'extension', reason: 'infrastructure' } : undefined);
    for (const data of [null, {}, { version: 1, action: 'fake', at }]) {
      assert.equal(h.hints({ data }), undefined);
      assert.equal(h.activity({ data }), undefined);
    }
  });
}
for (const api of ['hints', 'activity']) {
  test(`genuine ${api} registration failures propagate`, () => {
    const error = new Error(`duplicate ${api} registration`);
    assert.throws(() => fixture({ registrationFailure: { api, error } }), thrown => thrown === error);
  });
}

test('new interactive startup records a visible Started divider and exact observed timestamp', () => {
  const h = fixture(); h.emit('startup');
  assert.equal(h.entries.length, 1);
  assert.equal(h.entries[0].data.action, 'started');
  assert.equal(h.entries[0].data.at, at);
  assert.match(h.render(h.entries[0])[0], /^─── Started at .*2026.* ───$/);
  // Falls back to dim ANSI when theme is absent.
  assert.match(h.render(h.entries[0], 100, null)[0], /^\x1b\[2m─── Started at .* ───\x1b\[22m$/);
});
test('startup opening a persisted session records Resumed rather than claiming jail identity', () => {
  const h = fixture({ persisted: true }); h.emit('startup');
  assert.equal(h.entries[0].data.action, 'resumed');
  assert.match(h.render(h.entries[0])[0], /^─── Resumed at .* ───$/);
  assert.doesNotMatch(JSON.stringify(h.entries), /jail|YOLO_SESSION_ID/);
});
for (const [reason, action] of [['new', 'started'], ['resume', 'resumed'], ['fork', 'forked']]) {
  test(`explicit ${reason} lifecycle uses ${action}`, () => {
    const h = fixture({ persisted: true }); h.emit(reason);
    assert.equal(h.entries[0].data.action, action);
  });
}
test('reload does not add a misleading restart boundary', () => {
  const h = fixture(); h.emit('reload'); assert.equal(h.entries.length, 0);
});
test('duplicate startup delivery is idempotent, but a fresh extension instance records another opening', () => {
  const h = fixture({ persisted: true }); h.emit('startup'); h.emit('startup');
  assert.equal(h.entries.length, 1);
  const next = fixture({ persisted: true }); next.emit('startup'); assert.equal(next.entries.length, 1);
});
for (const mode of ['print', 'rpc']) test(`${mode} does not create interactive startup notices`, () => {
  const h = fixture({ mode }); h.emit('startup'); assert.equal(h.entries.length, 0);
});
test('actual SDK persists and displays the restart boundary, and excludes it from model context', async () => {
  const candidates = [
    process.env.PI_SUBAGENTS_ACTIVITY_SDK,
    process.env.PI_CODING_AGENT_PACKAGE_ROOT,
    join(process.env.HOME ?? homedir(), '.local/share/pi-fork/node_modules/@earendil-works/pi-coding-agent'),
    join(execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim(), '@earendil-works/pi-coding-agent'),
  ].filter(Boolean);
  const sdkPath = candidates.find((candidate) => existsSync(join(candidate, 'dist/index.js')));
  assert.ok(sdkPath, 'a Pi SDK install is available for the SDK integration case');
  const { SessionManager, createEventBus, createExtensionRuntime } = await import(pathToFileURL(join(sdkPath, 'dist/index.js')).href);
  const { loadExtensionFromFactory } = await import(pathToFileURL(join(sdkPath, 'dist/core/extensions/loader.js')).href);
  const dir = mkdtempSync(join(tmpdir(), 'session-lifecycle-sdk-'));
  try {
    const manager = SessionManager.create('/tmp', dir);
    assert.equal(existsSync(manager.getSessionFile()), false, 'a fresh session has no saved conversation before startup');
    const runtime = createExtensionRuntime();
    runtime.appendEntry = (name, data) => manager.appendCustomEntry(name, data);
    const extension = await loadExtensionFromFactory(api => mod.registerSessionLifecycle(api, { now: () => at, persisted: file => !!file && existsSync(file) }), '/tmp', createEventBus(), runtime);
    const start = extension.handlers.get('session_start')[0];
    await start({ type: 'session_start', reason: 'startup' }, { mode: 'tui', sessionManager: manager });
    assert.equal(manager.getBranch().at(-1).data.action, 'started');
    manager.appendMessage({ role: 'assistant', content: [{ type: 'text', text: 'fixture conversation' }], api: 'faux', provider: 'faux', model: 'faux', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop', timestamp: at });
    const reopened = SessionManager.open(manager.getSessionFile());
    const nextRuntime = createExtensionRuntime();
    nextRuntime.appendEntry = (name, data) => reopened.appendCustomEntry(name, data);
    const next = await loadExtensionFromFactory(api => mod.registerSessionLifecycle(api, { now: () => at + 60_000, persisted: file => !!file && existsSync(file) }), '/tmp', createEventBus(), nextRuntime);
    await next.handlers.get('session_start')[0]({ type: 'session_start', reason: 'startup' }, { mode: 'tui', sessionManager: reopened });
    const saved = SessionManager.open(reopened.getSessionFile());
    const marker = saved.getBranch().at(-1);
    assert.equal(marker.customType, mod.SESSION_LIFECYCLE_ENTRY);
    assert.equal(marker.data.action, 'resumed');
    assert.equal(marker.data.at, at + 60_000);
    const renderer = next.entryRenderers.get(mod.SESSION_LIFECYCLE_ENTRY);
    assert.ok(renderer, 'the supported SDK entry renderer is registered');
    assert.match(renderer(marker, { expanded: false }, { fg: (_tone, text) => text }).render(100)[0], /^─── Resumed at .* ───$/);
    if (next.entryHints) {
      const hints = next.entryHints.get(mod.SESSION_LIFECYCLE_ENTRY);
      assert.ok(hints, 'entry hints are registered on a supporting SDK');
      assert.match(hints(marker).label, /^Resumed at /);
      assert.equal(hints(marker).status, 'info');
    }
    if (next.entryActivity) {
      const activity = next.entryActivity.get(mod.SESSION_LIFECYCLE_ENTRY);
      assert.ok(activity, 'entry activity is registered on a supporting SDK');
      assert.deepEqual(activity(marker), { disposition: 'communication', origin: 'extension', reason: 'infrastructure' });
    }
    assert.doesNotMatch(JSON.stringify(saved.buildSessionContext().messages), /session-lifecycle-v1|Resumed at|Started at/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('invalid saved data is not rendered; narrow rendering stays within width', () => {
  const h = fixture(); h.emit('startup');
  for (const data of [null, {}, { version: 1, action: 'started', at: NaN }, { version: 1, action: 'fake', at }]) {
    assert.equal(h.render({ data }), undefined);
  }
  assert.ok(h.render(h.entries[0], 12)[0].length <= 12);
});

test('pruneAgentStorage prunes stale ephemeral tillr/subagent sessions and caps logs while preserving user sessions', async () => {
  const root = mkdtempSync(join(tmpdir(), 'matt-pi-retention-'));
  const now = Date.parse('2026-04-16T12:00:00Z');
  const setAge = (p, ageMs) => {
    const t = new Date(now - ageMs);
    utimesSync(p, t, t);
  };
  try {
    const sessions = join(root, 'sessions');
    const oldTillr = join(sessions, '--workspace-.tillr-items-item-1-worktree--');
    const freshTillr = join(sessions, '--workspace-.tillr-items-item-2-worktree--');
    const userProj = join(sessions, '--workspace--');
    const oldSub = join(userProj, 'subagent-session-old');
    const artifacts = join(userProj, 'subagent-artifacts');
    const logs = join(root, 'logs');
    for (const d of [oldTillr, freshTillr, userProj, oldSub, artifacts, logs]) mkdirSync(d, { recursive: true });

    const userSession = join(userProj, '2026-01-01_user.jsonl');
    writeFileSync(userSession, '{"type":"session"}\n');
    setAge(userSession, 90 * 24 * 3600_000);

    const oldTillrFile = join(oldTillr, 'worker.jsonl');
    writeFileSync(oldTillrFile, '{}\n');
    setAge(oldTillrFile, 48 * 3600_000);
    setAge(oldTillr, 48 * 3600_000);

    const freshTillrFile = join(freshTillr, 'worker.jsonl');
    writeFileSync(freshTillrFile, '{}\n');
    setAge(freshTillrFile, 2 * 3600_000);
    setAge(freshTillr, 2 * 3600_000);

    const oldSubFile = join(oldSub, 'child.jsonl');
    writeFileSync(oldSubFile, '{}\n');
    setAge(oldSubFile, 10 * 24 * 3600_000);
    setAge(oldSub, 10 * 24 * 3600_000);

    const oldArt = join(artifacts, 'old_output.md');
    writeFileSync(oldArt, 'old');
    setAge(oldArt, 10 * 24 * 3600_000);

    const freshArt = join(artifacts, 'fresh_output.md');
    writeFileSync(freshArt, 'fresh');
    setAge(freshArt, 2 * 3600_000);

    const oldLog = join(logs, 'old.log');
    writeFileSync(oldLog, 'x'.repeat(200));
    setAge(oldLog, 20 * 24 * 3600_000);

    const bigLog = join(logs, 'big.log');
    writeFileSync(bigLog, 'y'.repeat(200));
    setAge(bigLog, 2 * 3600_000);

    const activeLog = join(logs, 'active.log');
    writeFileSync(activeLog, 'z'.repeat(150));
    setAge(activeLog, 60_000);

    const res = await mod.pruneAgentStorage(root, { nowMs: now, logMaxBytes: 180, minIntervalMs: 3600_000 });
    assert.equal(res.skipped, false);
    assert.equal(res.ephemeralDirsRemoved, 1);
    assert.equal(res.subagentDirsRemoved, 2);
    assert.equal(res.logFilesRemoved, 2);
    assert.equal(existsSync(oldTillr), false);
    assert.equal(existsSync(freshTillr), true);
    assert.equal(existsSync(userSession), true);
    assert.equal(existsSync(oldSub), false);
    assert.equal(existsSync(oldArt), false);
    assert.equal(existsSync(freshArt), true);
    assert.equal(existsSync(oldLog), false);
    assert.equal(existsSync(bigLog), false);
    assert.equal(existsSync(activeLog), true);

    // Rate-limited within minIntervalMs
    const second = await mod.pruneAgentStorage(root, { nowMs: now + 60_000, minIntervalMs: 3600_000 });
    assert.equal(second.skipped, true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('pruneAgentStorage checks nested subagent-artifacts mtimes and resolveAgentDir expands tilde', async () => {
  const root = mkdtempSync(join(process.env.YOLO_DURABLE_DIR || tmpdir(), 'session-nested-'));
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  try {
    const now = Date.now();
    const setAge = (p, ageMs) => {
      const t = new Date(now - ageMs);
      utimesSync(p, t, t);
    };
    const nestedArtDir = join(root, 'sessions', 'proj', 'subagent-artifacts', 'nested-run');
    const deepFile = join(nestedArtDir, 'deep', 'result.txt');
    mkdirSync(join(nestedArtDir, 'deep'), { recursive: true });
    writeFileSync(deepFile, 'fresh');
    setAge(deepFile, 60_000); // fresh nested file
    setAge(nestedArtDir, 30 * 24 * 3600_000); // old parent dir mtime

    const res = await mod.pruneAgentStorage(root, { nowMs: now, minIntervalMs: 0 });
    assert.equal(res.subagentDirsRemoved, 0);
    assert.equal(existsSync(deepFile), true, 'fresh nested file spares subagent-artifacts subdir');

    process.env.PI_CODING_AGENT_DIR = '~/custom-pi-agent';
    assert.equal(mod.resolveAgentDir(), join(homedir(), 'custom-pi-agent'));
  } finally {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    rmSync(root, { recursive: true, force: true });
  }
});
