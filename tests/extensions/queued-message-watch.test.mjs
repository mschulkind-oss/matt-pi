import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';

const source = new URL('../../extensions/queued-message-watch.ts', import.meta.url);
const js = stripTypeScriptTypes(readFileSync(source, 'utf8'), { mode: 'strip' });
const mod = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);

function fixture({ hintsSupported = true, activitySupported = true, mode = 'tui' } = {}) {
  let now = 1_000_000;
  const handlers = new Map();
  const eventListeners = new Map();
  const entries = [];
  const emitted = [];
  const statuses = new Map();
  const widgets = new Map();
  let intervalCallback;
  let cleared = 0;
  let activity;
  const registrations = [];
  const pi = {
    on: (name, handler) => handlers.set(name, handler),
    appendEntry: (customType, data) => entries.push({ type: 'custom', customType, data }),
    registerEntryRenderer: (name) => { registrations.push(['renderer', name]); },
    events: {
      on: (channel, fn) => {
        if (!eventListeners.has(channel)) eventListeners.set(channel, new Set());
        eventListeners.get(channel).add(fn);
        return () => eventListeners.get(channel)?.delete(fn);
      },
      emit: (channel, payload) => {
        emitted.push([channel, payload]);
        for (const fn of eventListeners.get(channel) ?? []) fn(payload);
      },
    },
  };
  if (hintsSupported) pi.registerEntryHints = (name) => { registrations.push(['hints', name]); };
  if (activitySupported) pi.registerEntryActivity = (name, fn) => { registrations.push(['activity', name]); activity = fn; return () => {}; };
  let pending = false;
  let idle = true;
  const ui = {
    setStatus: (key, text) => { text === undefined ? statuses.delete(key) : statuses.set(key, text); },
    setSemanticSurface: (key, slot, node, options) => { node === undefined ? widgets.delete(key) : widgets.set(key, { content: node.items[0].value, options: { placement: slot, ...options } }); },
  };
  const ctx = {
    mode,
    hasUI: mode === 'tui',
    ui,
    cwd: '/work',
    isIdle: () => idle,
    hasPendingMessages: () => pending,
    signal: undefined,
  };
  mod.registerQueuedMessageWatch(pi, {
    now: () => now,
    setInterval: (fn) => { intervalCallback = fn; return 1; },
    clearInterval: () => { cleared++; },
  });
  const emit = (name, event = {}) => handlers.get(name)?.(event, ctx);
  return {
    entries, emitted, statuses, widgets, registrations, ctx, emit,
    setPending: (value) => { pending = value; },
    setIdle: (value) => { idle = value; },
    setPhase: (value) => {
      pi.events.emit('response_metrics:update', value === undefined ? undefined : { facts: { phase: value } });
    },
    advance: (ms) => { now += ms; },
    tick: () => intervalCallback?.(),
    cleared: () => cleared,
    activity: (entry) => activity?.(entry),
  };
}

test('entry registrations keep journal entries out of the transcript and respect activity API availability', () => {
  for (const [hintsSupported, activitySupported] of [[true, true], [false, false], [true, false], [false, true]]) {
    const h = fixture({ hintsSupported, activitySupported });
    h.emit('session_start', {});
    // Never registers an entry renderer or entry hints (ephemeral UI only; JSONL stays silent).
    assert.deepEqual(h.registrations, [
      ...(activitySupported ? [['activity', mod.QUEUED_MESSAGE_ENTRY]] : []),
    ]);
    for (const data of [null, {}, { version: 1, phase: 'waiting', observedAt: 1, blocker: { kind: 'bogus' } }]) {
      assert.equal(h.activity({ data }), undefined);
    }
  }
});

test('a queued wait opens one journal entry naming the in-flight tool and shows ephemeral status + aboveEditor widget', () => {
  const h = fixture();
  h.emit('session_start', {});
  assert.equal(h.entries.length, 0);
  h.setIdle(false);
  h.emit('tool_execution_start', { toolName: 'bash', toolCallId: 'c1' });
  h.setPending(true);
  h.tick();
  assert.equal(h.entries.length, 1);
  const open = h.entries[0];
  assert.equal(open.customType, 'queued-message-v1');
  assert.deepEqual(open.data, { version: 1, phase: 'waiting', observedAt: 1_000_000, blocker: { kind: 'in-flight-tool', tool: 'bash' } });
  assert.match(mod.describeFacts(open.data), /Queued message waiting · holding: tool bash/);
  assert.deepEqual(h.activity(open), { disposition: 'communication', origin: 'extension', reason: 'infrastructure' });
  assert.equal(h.statuses.get('queued-message-watch'), 'queued, oldest 0s · holding: tool bash · sends after tool');
  assert.equal(h.widgets.get('queued-message-watch'), undefined);
});

test('at most one entry while the queue stays pending, and the age keeps updating', () => {
  const h = fixture();
  h.emit('session_start', {});
  h.setIdle(false);
  h.setPending(true);
  h.tick();
  assert.equal(h.entries.length, 1);
  for (let second = 1; second <= 5; second++) {
    h.advance(1000);
    h.tick();
    assert.equal(h.entries.length, 1, `no new entry at second ${second}`);
  }
  assert.match(h.statuses.get('queued-message-watch'), /queued, oldest 5s/);
});

test('draining through a run closes the wait as a guessed send with the measured wait', () => {
  const h = fixture();
  h.emit('session_start', {});
  h.setIdle(false);
  h.setPending(true);
  h.tick();
  h.advance(230_000);
  h.emit('agent_start', {});
  h.setPending(false);
  h.emit('agent_end', {});
  assert.equal(h.entries.length, 2);
  const close = h.entries[1];
  assert.equal(close.data.phase, 'settled');
  assert.equal(close.data.outcome, 'maybe-sent');
  assert.equal(close.data.waitMs, 230_000);
  assert.equal(close.data.observedAt, 1_000_000);
  assert.equal(
    mod.describeFacts(close.data),
    'Queued message UNVERIFIED after 3m50s · maybe-sent, guessed from agent_start, pi reports no delivery · held by: streaming turn',
  );
  assert.equal(h.statuses.has('queued-message-watch'), false);
  assert.equal(h.widgets.has('queued-message-watch'), false);
});

test('a queue cleared with no run in between closes as a guessed drop', () => {
  const h = fixture();
  h.emit('session_start', {});
  h.setIdle(true);
  h.setPending(true);
  h.tick();
  assert.deepEqual(h.entries[0].data.blocker, { kind: 'none-identified' });
  assert.match(h.statuses.get('queued-message-watch'), /holding: nothing identified/);
  h.advance(3000);
  h.setPending(false);
  h.tick();
  assert.equal(h.entries.length, 2);
  assert.equal(h.entries[1].data.outcome, 'maybe-dropped');
  assert.equal(h.entries[1].data.waitMs, 3000);
  assert.match(mod.describeFacts(h.entries[1].data), /maybe-dropped, no run event seen, pi reports no delivery/);
});

test('compaction and the streaming turn (including state-machine phase) are named as the blocker', () => {
  const h = fixture();
  h.emit('session_start', {});
  h.emit('session_before_compact', {});
  h.setPending(true);
  h.tick();
  assert.deepEqual(h.entries[0].data.blocker, { kind: 'compacting' });
  assert.equal(h.statuses.get('queued-message-watch'), 'queued, oldest 0s · holding: compaction · sends after compaction');
  h.emit('session_compact', {});
  h.setIdle(false);
  h.setPhase('streaming');
  h.emit('turn_start', { turnIndex: 4 });
  h.setPending(true);
  h.tick();
  assert.equal(
    h.statuses.get('queued-message-watch'),
    'queued, oldest 0s · holding: streaming turn 4 (streaming) · sends after turn',
  );
});

test('the status line renders a supplied count and unqueue condition', () => {
  assert.equal(
    mod.formatQueuedStatus(230_000, { kind: 'in-flight-tool', tool: 'bash' }, 2),
    '2 queued, oldest 3m50s · holding: tool bash · sends after tool',
  );
  assert.equal(
    mod.formatQueuedStatus(5_000, { kind: 'none-identified' }),
    'queued, oldest 5s · holding: nothing identified',
  );
});

test('a wait closed with no run event settles as inferred, never observed fact', () => {
  const h = fixture();
  h.emit('session_start', {});
  h.setIdle(true);
  h.setPending(true);
  h.tick();
  assert.equal(h.entries.length, 1);
  h.advance(3000);
  // No agent_start / turn_start fires: the queue simply drains.
  h.setPending(false);
  h.tick();
  assert.equal(h.entries.length, 2);
  const close = h.entries[1];
  assert.equal(close.data.phase, 'settled');
  assert.equal(close.data.outcome, 'maybe-dropped');
  assert.equal(close.data.outcomeBasis, 'inferred');
  assert.deepEqual(close.data.outcomeSignals, []);
  assert.match(mod.describeFacts(close.data), /UNVERIFIED after 3s · maybe-dropped, no run event seen/);
});

test('a settled outcome is stored and described as an unverified guess, never a sent/dropped fact', () => {
  // Item 212: the settled label is GUESSED from run events seen mid-wait. A message the
  // already-running turn consumed fires no new run event, and a run that starts for an
  // unrelated reason fires one — so the label is wrong in both directions. Until a fork
  // accessor observes the drain, the record may not read as a delivery report at all.
  const h = fixture();
  h.emit('session_start', {});
  h.setIdle(false);
  h.setPending(true);
  h.tick();
  h.advance(230_000);
  h.emit('agent_start', {});
  h.setPending(false);
  h.emit('agent_end', {});
  assert.equal(h.entries.length, 2);
  const close = h.entries[1];
  assert.equal(close.data.outcome, 'maybe-sent');
  const text = mod.describeFacts(close.data);
  assert.match(text, /^Queued message UNVERIFIED after 3m50s/);
  assert.doesNotMatch(text, /Queued message (sent|dropped)/);
});

test('a run mid-wait records which signals the inference used', () => {
  const h = fixture();
  h.emit('session_start', {});
  h.setIdle(false);
  h.setPending(true);
  h.tick();
  h.emit('agent_start', {});
  h.setPending(false);
  h.emit('agent_end', {});
  assert.equal(h.entries.length, 2);
  const close = h.entries[1];
  assert.equal(close.data.outcome, 'maybe-sent');
  assert.equal(close.data.outcomeBasis, 'inferred');
  assert.deepEqual(close.data.outcomeSignals, ['agent_start']);
  assert.match(mod.describeFacts(close.data), /guessed from agent_start/);
  // Entries written before the label carried the doubt stored the bare verb. They are the
  // same guess: they decode onto the maybe- value and describe identically, never as a fact.
  for (const [legacyOutcome, expected] of [['sent', 'maybe-sent'], ['dropped', 'maybe-dropped']]) {
    const legacy = { version: 1, phase: 'settled', observedAt: 1, waitMs: 1000, outcome: legacyOutcome, blocker: { kind: 'none-identified' } };
    const decoded = mod.decodeFacts(legacy);
    assert.equal(decoded.outcome, expected);
    assert.match(mod.describeFacts(decoded), new RegExp(`^Queued message UNVERIFIED after 1s · ${expected}, no run event seen`));
  }
});

test('parallel tools completing out of order keep the named blocker correct', () => {
  const h = fixture();
  h.emit('session_start', {});
  h.setIdle(false);
  h.emit('tool_execution_start', { toolName: 'bash', toolCallId: 'c1' });
  h.emit('tool_execution_start', { toolName: 'rg', toolCallId: 'c2' });
  h.setPending(true);
  h.tick();
  assert.deepEqual(h.entries[0].data.blocker, { kind: 'in-flight-tool', tool: 'bash' });
  // rg finishes first: the head (bash) must survive a named end for c2.
  h.emit('tool_execution_end', { toolCallId: 'c2' });
  assert.match(h.statuses.get('queued-message-watch'), /holding: tool bash/);
  // An end for an unknown id falls back to the head rather than leaking.
  h.emit('tool_execution_start', { toolName: 'rg', toolCallId: 'c2' });
  h.emit('tool_execution_end', { toolCallId: 'c9' });
  assert.match(h.statuses.get('queued-message-watch'), /holding: tool rg/);
  // An end with no id drops the head.
  h.emit('tool_execution_end', {});
  assert.match(h.statuses.get('queued-message-watch'), /holding: streaming turn|holding: nothing identified/);
});

test('a non-tui session records nothing and a shutdown drops an open wait', () => {
  const h = fixture({ mode: 'printer' });
  h.emit('session_start', {});
  h.setPending(true);
  h.tick();
  assert.equal(h.entries.length, 0);

  const tui = fixture();
  tui.emit('session_start', {});
  tui.setPending(true);
  tui.tick();
  assert.equal(tui.entries.length, 1);
  tui.advance(1500);
  tui.emit('session_shutdown', {});
  assert.equal(tui.entries.length, 2);
  assert.equal(tui.entries[1].data.outcome, 'maybe-dropped');
  assert.equal(tui.entries[1].data.waitMs, 1500);
  assert.equal(tui.statuses.has('queued-message-watch'), false);
  assert.equal(tui.cleared() >= 1, true);
});

test('latestPhase is reset on session_start and agent_start so prior streaming phase does not leak', () => {
  const h = fixture();
  h.emit('session_start', {});
  h.setIdle(false);
  h.setPhase('streaming');

  // Switching sessions without response-metrics emitting must not leak prior phase
  h.emit('session_start', {});
  h.setPending(true);
  h.tick();
  assert.deepEqual(h.entries[0].data.blocker, { kind: 'streaming-turn' });
  assert.equal('phase' in h.entries[0].data.blocker, false);

  // Starting a new agent run without response-metrics emitting must also clear prior phase
  h.setPending(false);
  h.tick();
  h.setPhase('streaming');
  h.emit('agent_start', {});
  h.setPending(true);
  h.tick();
  assert.deepEqual(h.entries[2].data.blocker, { kind: 'streaming-turn' });
  assert.equal('phase' in h.entries[2].data.blocker, false);
});

test('agent_settled clears compacting, inFlightTools, and latestPhase; terminal phases are ignored; session_start clears stale status', () => {
  const h = fixture();
  h.emit('session_start', {});
  h.setIdle(false);
  h.emit('tool_execution_start', { toolName: 'bash', toolCallId: 'c1' });
  h.emit('session_before_compact', {});
  h.setPhase('streaming');
  h.setPending(true);
  h.tick();
  assert.equal(h.statuses.has('queued-message-watch'), true);

  // Terminal phase from response_metrics:update must not be retained as an active phase.
  h.setPhase('finished');
  h.emit('agent_settled', {});
  h.setIdle(true);
  h.tick();
  assert.match(h.statuses.get('queued-message-watch'), /nothing identified/);
  h.setPending(false);
  h.tick();
  const settledBlocker = h.entries.at(-1).data.blocker;
  assert.deepEqual(settledBlocker, { kind: 'none-identified' });

  // session_start clears stale status line from previous session before discarding wait.
  h.setPending(true);
  h.tick();
  assert.equal(h.statuses.has('queued-message-watch'), true);
  h.setPending(false);
  h.emit('session_start', {});
  assert.equal(h.statuses.has('queued-message-watch'), false);
});
