'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Pilot = require('../daemon/pilot.js');

test('starts disengaged; nextInstruction resolves to stop when off', async () => {
  const p = new Pilot();
  assert.equal(p.engaged, false);
  assert.deepEqual(await p.nextInstruction(1000), { action: 'stop' });
});

test('autostart session binds remote control; ordinary session does not', () => {
  const p = new Pilot();
  const ordinary = p.registerSession({ session_id: 'a', cwd: '/x' });
  assert.deepEqual(ordinary, { bound: false });
  assert.equal(p.engaged, false);
  assert.ok(p.knownSessions.has('a')); // still remembered so /begin can target it

  const auto = p.registerSession({ session_id: 'b', cwd: '/y', autostart: true });
  assert.deepEqual(auto, { bound: true });
  assert.equal(p.isBound('b'), true);
  assert.equal(p.isBound('a'), false);
});

test('engage() arms when no session is known, binds newest when one exists', () => {
  const p = new Pilot();
  assert.deepEqual(p.engage(), { armed: true, cli: null });
  assert.equal(p.armNext, true);

  const p2 = new Pilot();
  p2.registerSession({ session_id: 'old', cwd: '/o' });
  p2.registerSession({ session_id: 'new', cwd: '/n' });
  assert.deepEqual(p2.engage(), { armed: false, cli: 'claude' });
  assert.equal(p2.boundSessionId, 'new');
  assert.equal(p2.armNext, true); // stays armed so a different live session can re-adopt
});

test('engage(cliType) binds only a session of the chosen CLI', () => {
  // A Claude and a Gemini session are both known; picking gemini must not
  // grab the (newer) claude one.
  const p = new Pilot();
  p.registerSession({ session_id: 'c', cwd: '/c', cli: 'claude' });
  p.registerSession({ session_id: 'g', cwd: '/g', cli: 'gemini' });
  const r = p.engage('gemini');
  assert.equal(r.armed, false);
  assert.equal(r.cli, 'gemini');
  assert.equal(p.boundSessionId, 'g');
  assert.equal(p.session.cli, 'gemini');
});

test('engage(cliType) arms when no matching CLI is known', () => {
  const p = new Pilot();
  p.registerSession({ session_id: 'c', cwd: '/c', cli: 'claude' });
  const r = p.engage('gemini');
  assert.deepEqual(r, { armed: true, cli: 'gemini' });
  assert.equal(p.boundSessionId, null);
  assert.equal(p.armCliType, 'gemini');
  // A claude turn must not satisfy a gemini arm.
  assert.equal(p.cliMatches('claude'), false);
  assert.equal(p.cliMatches('gemini'), true);
});

test('armed gemini adopts a gemini registerSession, ignores claude', () => {
  const p = new Pilot();
  p.engage('gemini'); // armed, no session yet
  const claude = p.registerSession({ session_id: 'c', cwd: '/c', cli: 'claude' });
  assert.equal(claude.bound, false);
  assert.equal(p.engaged, false);
  const gem = p.registerSession({ session_id: 'g', cwd: '/g', cli: 'gemini' });
  assert.equal(gem.bound, true);
  assert.equal(p.boundSessionId, 'g');
});

test('untagged session defaults to claude', () => {
  const p = new Pilot();
  p.registerSession({ session_id: 'x', cwd: '/x' });
  assert.equal(p.knownSessions.get('x').cli, 'claude');
});

test('pushInstruction dispatches to a parked waiter, otherwise queues', async () => {
  const p = new Pilot();
  p.registerSession({ session_id: 's', autostart: true });

  // No waiter parked yet -> queued at position 1.
  assert.deepEqual(p.pushInstruction('first'), { dispatched: false, position: 1 });

  // A parked turn-ended request picks up the queued instruction immediately.
  assert.deepEqual(await p.nextInstruction(1000), { action: 'continue', instruction: 'first' });

  // Now park a waiter, then push -> dispatched, not queued.
  const pending = p.nextInstruction(1000);
  assert.deepEqual(p.pushInstruction('second'), { dispatched: true, position: 0 });
  assert.deepEqual(await pending, { action: 'continue', instruction: 'second' });
});

test('interrupt takes priority over the queue at the turn boundary', async () => {
  const p = new Pilot();
  p.registerSession({ session_id: 's', autostart: true });
  // No waiter parked, so both the instruction and the interrupt are stashed.
  assert.deepEqual(p.pushInstruction('queued'), { dispatched: false, position: 1 });
  assert.deepEqual(p.requestInterrupt('now-this'), { dispatched: false });
  // The interrupt is applied ahead of the queue at the next boundary.
  assert.deepEqual(await p.nextInstruction(1000), { action: 'continue', instruction: 'now-this' });
  // Queue still intact behind the interrupt.
  assert.deepEqual(await p.nextInstruction(1000), { action: 'continue', instruction: 'queued' });
});

test('clearQueue drops queued instructions and reports the count', () => {
  const p = new Pilot();
  p.registerSession({ session_id: 's', autostart: true });
  p.pushInstruction('a');
  p.pushInstruction('b');
  assert.equal(p.pendingCount(), 2);
  assert.equal(p.clearQueue(), 2);
  assert.equal(p.pendingCount(), 0);
  assert.equal(p.clearQueue(), 0);
});

test('requestStop resolves parked waiters with stop', async () => {
  const p = new Pilot();
  p.registerSession({ session_id: 's', autostart: true });
  const pending = p.nextInstruction(5000);
  p.requestStop();
  assert.deepEqual(await pending, { action: 'stop' });
});

test('nextInstruction times out to a wait action and flags the heartbeat ack', async () => {
  const p = new Pilot();
  p.registerSession({ session_id: 's', autostart: true });
  assert.deepEqual(await p.nextInstruction(5), { action: 'wait' });
  assert.equal(p.expectHeartbeatAck, true);
});

test('allow-all approval is remembered and cleared by /manual', () => {
  const p = new Pilot();
  assert.equal(p.isAutoApproved('Edit'), false);
  p.allowAllTool('Edit');
  assert.equal(p.isAutoApproved('Edit'), true);
  assert.equal(p.clearAutoApprove(), 1);
  assert.equal(p.isAutoApproved('Edit'), false);
});

test('createPermission denies on timeout and resolvePermission answers early', async () => {
  const p = new Pilot();
  const { promise } = p.createPermission(5);
  const decision = await promise;
  assert.equal(decision.decision, 'deny');

  const p2 = new Pilot();
  const req = p2.createPermission(5000);
  assert.equal(p2.resolvePermission(req.id, 'allow'), true);
  assert.equal((await req.promise).decision, 'allow');
  assert.equal(p2.resolvePermission(req.id, 'allow'), false); // stale id
});

test('multi-question flow collects answers into a summary', async () => {
  const p = new Pilot();
  const questions = [
    { header: 'Color', question: 'Which color?', options: [] },
    { header: 'Size', question: 'Which size?', options: [] }
  ];
  const q = p.createQuestion(questions, 5000);
  const step1 = p.answerQuestion(q.id, 'blue');
  assert.equal(step1.finished, false);
  const step2 = p.answerQuestion(q.id, 'large');
  assert.equal(step2.finished, true);
  const result = await q.promise;
  assert.match(result.answer, /Color: blue/);
  assert.match(result.answer, /Size: large/);
});

test('disengage frees waiters and pending prompts', async () => {
  const p = new Pilot();
  p.registerSession({ session_id: 's', autostart: true });
  const parked = p.nextInstruction(5000);
  const perm = p.createPermission(5000);
  p.disengage();
  assert.equal(p.engaged, false);
  assert.deepEqual(await parked, { action: 'stop' });
  assert.equal((await perm.promise).decision, 'ask');
});

test('snapshot/restore round-trips engagement and known sessions', () => {
  const p = new Pilot();
  p.registerSession({ session_id: 's', cwd: '/w', autostart: true });
  p.verbose = true;
  const snap = p.snapshot();

  const restored = new Pilot();
  restored.restore(snap);
  assert.equal(restored.engaged, true);
  assert.equal(restored.boundSessionId, 's');
  assert.equal(restored.verbose, true);
  assert.ok(restored.knownSessions.has('s'));
  // Transient per-turn state is intentionally not restored.
  assert.equal(restored.pendingCount(), 0);
});
