/** One clock-sync and launch request at a time, shared by repeated clicks. */
export function createAppLaunch({ syncClock, open, onState = () => {} }) {
  let pending = null;
  let state = { phase: 'idle', busy: false, error: null };
  const publish = (next) => { state = next; onState({ ...state }); };
  return {
    state: () => ({ ...state }),
    launch() {
      if (pending) return pending;
      pending = Promise.resolve().then(syncClock).then(open).then(
        result => { publish({ phase: 'requested', busy: false, error: null }); return result; },
        error => { publish({ phase: 'error', busy: false, error: String(error?.message ?? error) }); throw error; },
      ).finally(() => { pending = null; });
      publish({ phase: 'requesting', busy: true, error: null });
      return pending;
    },
  };
}
