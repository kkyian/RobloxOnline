// Synchronize restored Android wall time with the browser host. This does
// not change monotonic guest time, certificate checks, or application code.
export function createHostClockSync({ shell, now = () => Date.now(), intervalMs = 30000, schedule = setInterval, unschedule = clearInterval }) {
  let pending = null;
  let timer = null;
  const state = { state: 'idle', lastSync: null, lastCompletedAt: null, lastError: null, attempts: 0 };
  function status() { return { ...state, inFlight: pending !== null }; }
  function sync() {
    if (pending) return pending;
    pending = Promise.resolve().then(async () => {
      const epoch = now();
      if (!Number.isSafeInteger(epoch) || epoch <= 0 || epoch > 8.64e15) throw new Error('The host clock did not provide a valid epoch time');
      state.state = 'syncing';
      state.attempts++;
      const result = await shell(`cmd alarm set-time ${epoch}`);
      const output = `${result?.stdout ?? ''}\n${result?.stderr ?? ''}`.trim();
      if (result?.exitCode !== 0 || /permission denied|securityexception|not permitted|unknown command|\bfailed\b|\bfailure\b|error:|usage:/i.test(output)) {
        throw new Error(`Android clock update failed${output ? `: ${output.slice(0, 240)}` : ` (exit ${result?.exitCode ?? 'unknown'})`}`);
      }
      state.state = 'ready';
      state.lastSync = epoch;
      state.lastCompletedAt = now();
      state.lastError = null;
      return { ...state, inFlight: false };
    }).catch((error) => {
      state.state = 'error';
      state.lastError = error.message;
      throw error;
    }).finally(() => { pending = null; });
    return pending;
  }
  function start({ shouldSync = () => true, onError = () => {} } = {}) {
    if (timer !== null) return;
    timer = schedule(() => {
      if (!pending && shouldSync()) sync().catch(onError);
    }, intervalMs);
  }
  function stop() { if (timer !== null) unschedule(timer); timer = null; }
  return { sync, status, start, stop };
}
