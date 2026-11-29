import test from 'node:test';
import assert from 'node:assert/strict';
import { createAppLaunch } from '../node/app-launch.mjs';
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };

test('duplicate clicks share clock synchronization and exactly one launch', async () => {
  const clock = deferred(), launch = deferred(), states = [], order = [];
  const control = createAppLaunch({ syncClock: () => { order.push('clock'); return clock.promise; }, open: () => { order.push('open'); return launch.promise; }, onState: state => states.push(state) });
  const first = control.launch();
  assert.equal(control.state().busy, true);
  assert.equal(control.launch(), first);
  await Promise.resolve();
  assert.deepEqual(order, ['clock']);
  clock.resolve();
  await new Promise(setImmediate);
  assert.deepEqual(order, ['clock', 'open']);
  assert.equal(control.launch(), first);
  launch.resolve({ component: 'example.app/.Main' });
  assert.deepEqual(await first, { component: 'example.app/.Main' });
  assert.deepEqual(states.map(state => [state.phase, state.busy]), [['requesting', true], ['requested', false]]);
});

test('clock failure prevents launch, clears busy and allows a successful retry', async () => {
  let syncs = 0, opens = 0;
  const control = createAppLaunch({ syncClock: () => { if (++syncs === 1) throw new Error('clock unavailable'); }, open: () => ++opens });
  await assert.rejects(control.launch(), /clock unavailable/);
  assert.deepEqual(control.state(), { phase: 'error', busy: false, error: 'clock unavailable' });
  assert.equal(opens, 0);
  assert.equal(await control.launch(), 1);
  assert.equal(control.state().phase, 'requested');
});

test('launch rejection is reported once for coalesced callers and a later click retries', async () => {
  const gate = deferred(), states = [];
  let opens = 0;
  const control = createAppLaunch({ syncClock: () => {}, open: () => ++opens === 1 ? gate.promise : 'requested', onState: state => states.push(state) });
  const first = control.launch(), second = control.launch();
  assert.equal(first, second);
  gate.reject(new Error('no launcher activity'));
  await assert.rejects(first, /no launcher activity/);
  assert.equal(states.filter(state => state.phase === 'error').length, 1);
  assert.equal(control.state().busy, false);
  assert.equal(await control.launch(), 'requested');
  assert.equal(opens, 2);
});
