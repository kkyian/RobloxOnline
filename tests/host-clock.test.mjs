import assert from 'node:assert/strict';
import { createHostClockSync } from '../node/host-clock.mjs';
const epoch = Date.UTC(2026, 10, 28, 8, 0, 0);
const success = () => ({ exitCode: 0, stdout: '', stderr: '' });

const calls = [];
const normal = createHostClockSync({ now: () => epoch, shell: async (cmd) => { calls.push(cmd); return success(); } });
const normalResult = await normal.sync();
assert.deepEqual(calls, [`cmd alarm set-time ${epoch}`]);
assert.equal(normalResult.inFlight, false);
assert.deepEqual(normal.status(), { state: 'ready', lastSync: epoch, lastCompletedAt: epoch, lastError: null, attempts: 1, inFlight: false });

for (const invalid of [NaN, Infinity, -1, 0, 1.5, Number.MAX_SAFE_INTEGER, '123']) {
  let invoked = false;
  const clock = createHostClockSync({ now: () => invalid, shell: async () => { invoked = true; return success(); } });
  await assert.rejects(clock.sync(), /valid epoch/);
  assert.equal(invoked, false);
  assert.equal(clock.status().inFlight, false);
}

let attempt = 0;
const retry = createHostClockSync({ now: () => epoch, shell: async () => ++attempt === 1 ? { exitCode: 1, stderr: 'Permission denied' } : success() });
await assert.rejects(retry.sync(), /Permission denied/);
assert.equal(retry.status().state, 'error');
assert.equal(retry.status().inFlight, false);
await retry.sync();
assert.equal(retry.status().state, 'ready');
assert.equal(retry.status().lastError, null);
assert.equal(retry.status().attempts, 2);

const reportedFailure = createHostClockSync({ now: () => epoch, shell: async () => ({ exitCode: 0, stdout: 'Error: cannot set time' }) });
await assert.rejects(reportedFailure.sync(), /cannot set time/);
const transportFailure = createHostClockSync({ now: () => epoch, shell: async () => { throw new Error('ADB transport closed'); } });
await assert.rejects(transportFailure.sync(), /ADB transport closed/);
assert.equal(transportFailure.status().inFlight, false);

let release;
let shellCalls = 0;
const coalesced = createHostClockSync({ now: () => epoch, shell: () => { shellCalls++; return new Promise((resolve) => { release = resolve; }); } });
const first = coalesced.sync();
assert.equal(coalesced.sync(), first);
await Promise.resolve();
assert.equal(shellCalls, 1);
assert.equal(coalesced.status().inFlight, true);
release(success());
await first;
assert.equal(coalesced.status().inFlight, false);

let tick;
let schedules = 0;
let stopped = null;
let allowed = false;
let periodicCalls = 0;
let releasePeriodic;
const periodic = createHostClockSync({
  now: () => epoch,
  shell: () => { periodicCalls++; return new Promise((resolve) => { releasePeriodic = resolve; }); },
  schedule: (callback, ms) => { tick = callback; schedules++; assert.equal(ms, 30000); return 17; },
  unschedule: (timer) => { stopped = timer; },
});
periodic.start({ shouldSync: () => allowed });
periodic.start();
assert.equal(schedules, 1);
tick();
await Promise.resolve();
assert.equal(periodicCalls, 0, 'Busy/hidden state must not enqueue IPC');
allowed = true;
tick();
await Promise.resolve();
assert.equal(periodicCalls, 1);
tick();
await Promise.resolve();
assert.equal(periodicCalls, 1, 'Timer must not overlap an in-flight sync');
const periodicPending = periodic.sync();
releasePeriodic(success());
await periodicPending;
periodic.stop();
assert.equal(stopped, 17);

console.log('Host clock tests passed: validated epoch command, failure/output handling, retry after failure, coalesced requests, diagnostics, and non-overlapping guarded 30-second timer.');
