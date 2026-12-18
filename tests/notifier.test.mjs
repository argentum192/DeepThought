import test from 'node:test';
import assert from 'node:assert/strict';
import { AutoStopNotifier } from '../src/ui/audio.js';

function audio() {
  const oscillators = [];
  const context = {
    state: 'running',
    currentTime: 0,
    destination: {},
    createOscillator() {
      const osc = {
        frequency: {},
        connect() {},
        disconnect() {},
        start(t) {
          this.startTime = t;
        },
        stop() {},
      };
      oscillators.push(osc);
      return osc;
    },
    createGain() {
      return {
        gain: {
          setValueAtTime() {},
          linearRampToValueAtTime() {},
          exponentialRampToValueAtTime() {},
        },
        connect() {},
        disconnect() {},
      };
    },
  };
  return { context, oscillators };
}
test('alarm plays three pairs once per run, resets on restart, and respects opt-out', async () => {
  const a = audio(),
    alarm = new AutoStopNotifier(() => a.context);
  await alarm.unlock();
  assert.equal(alarm.transition({ state: 'error' }), null);
  const end = { state: 'error', idle: true, autoStopped: true };
  assert.equal(alarm.transition(end), true);
  assert.equal(a.oscillators.length, 6);
  assert.equal(alarm.transition(end), null);
  assert.equal(a.oscillators.length, 6);
  alarm.transition({ state: 'connecting' });
  assert.equal(alarm.transition(end, false), null);
  assert.equal(a.oscillators.length, 6);
  alarm.transition({ state: 'connecting' });
  assert.equal(alarm.transition({ ...end, autoStopped: false }), null);
  assert.equal(alarm.transition(end), true);
  assert.equal(a.oscillators.length, 12);
});
test('unavailable audio reports failure without throwing or claiming a sound played', () => {
  const alarm = new AutoStopNotifier();
  assert.equal(alarm.transition({ state: 'error', idle: true, autoStopped: true }), false);
});
