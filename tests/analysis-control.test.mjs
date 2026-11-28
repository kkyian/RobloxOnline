import test from 'node:test';
import assert from 'node:assert/strict';
import { analysisEnabledForTools, createAnalysisControl } from '../node/analysis-control.mjs';

test('Android analysis follows Tools while Linux retains its default', () => {
  assert.equal(analysisEnabledForTools({ android: true, toolsOpen: false }), false);
  assert.equal(analysisEnabledForTools({ android: true, toolsOpen: true }), true);
  assert.equal(analysisEnabledForTools({ android: false, toolsOpen: false }), true);
  assert.equal(analysisEnabledForTools({ android: false, toolsOpen: true }), true);
  assert.equal(analysisEnabledForTools(), true);
});

function fixture(options = {}) {
  const captureChanges = [];
  const published = [];
  const frames = [];
  let captureOn = false;
  let expensiveReads = 0;
  const control = createAnalysisControl({
    network: true,
    onCapture(enabled) { captureOn = enabled; captureChanges.push(enabled); },
    onPublish(force) {
      expensiveReads++; // Models the expensive inspector/timeline read boundary.
      published.push({ force, frames: frames.length });
    },
    ...options,
  });
  return {
    control, captureChanges, published, frames,
    receiveFrame: (number) => { if (captureOn) frames.push(number); },
    get expensiveReads() { return expensiveReads; },
  };
}

test('closed Android Tools disables capture and every automatic analysis publication', () => {
  const f = fixture({ enabled: analysisEnabledForTools({ android: true }) });
  f.control.start();
  f.receiveFrame(1);
  assert.equal(f.control.publish(), false);
  assert.equal(f.control.publish(true), false);
  assert.deepEqual(f.captureChanges, [false]);
  assert.equal(f.expensiveReads, 0);
  assert.deepEqual(f.frames, []);
});

test('opening Tools refreshes once; closing preserves captured data for explicit reads and reopening', () => {
  const f = fixture({ enabled: false });
  f.control.start();
  assert.equal(f.control.setEnabled(true), true);
  assert.deepEqual(f.published, [{ force: true, frames: 0 }]);
  f.receiveFrame(7);
  f.control.publish();
  assert.deepEqual(f.published.at(-1), { force: false, frames: 1 });
  assert.equal(f.control.setEnabled(false), true);
  f.receiveFrame(8);
  const readsBefore = f.expensiveReads;
  f.control.publish(true);
  assert.equal(f.expensiveReads, readsBefore);
  assert.deepEqual(f.frames, [7]); // Existing data remains available to explicit inspector reads.
  assert.equal(f.control.setEnabled(true), true);
  assert.deepEqual(f.published.at(-1), { force: true, frames: 1 });
  f.receiveFrame(9);
  assert.deepEqual(f.frames, [7, 9]);
  assert.deepEqual(f.captureChanges, [false, true, false, true]);
});

test('direct Worker callers without the new flag retain enabled capture and analysis', () => {
  const f = fixture();
  f.control.start();
  f.receiveFrame(1);
  assert.equal(f.control.publish(), true);
  assert.deepEqual(f.captureChanges, [true]);
  assert.deepEqual(f.published, [{ force: false, frames: 1 }]);
});

test('analysis without a network never touches capture', () => {
  const f = fixture({ network: false });
  f.control.start();
  f.control.publish();
  f.control.setEnabled(false);
  f.control.setEnabled(true);
  assert.deepEqual(f.captureChanges, []);
  assert.equal(f.expensiveReads, 2);
});

test('duplicate and malformed controls do not restart capture or force repeated work', () => {
  const f = fixture({ enabled: false });
  f.control.start();
  for (const value of [false, null, undefined, 0, 1, 'true', {}, []]) {
    assert.equal(f.control.setEnabled(value), false);
  }
  assert.equal(f.control.setEnabled(true), true);
  assert.equal(f.control.setEnabled(true), false);
  assert.deepEqual(f.captureChanges, [false, true]);
  assert.equal(f.expensiveReads, 1);
});
