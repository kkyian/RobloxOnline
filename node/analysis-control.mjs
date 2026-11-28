/** Android's inspector is opt-in through Tools; Linux keeps its existing default. */
export function analysisEnabledForTools({ android = false, toolsOpen = false } = {}) {
  return !android || toolsOpen === true;
}

/** Host diagnostics only: changing this never injects an event into the guest. */
export function createAnalysisControl({ enabled = true, network = false, onCapture, onPublish }) {
  let active = enabled !== false; // Direct Worker callers retain the legacy default.
  return {
    start() {
      if (network) onCapture(active);
    },
    setEnabled(value) {
      if (typeof value !== 'boolean' || value === active) return false;
      active = value;
      if (network) onCapture(active);
      if (active) onPublish(true);
      return true;
    },
    publish(force = false) {
      if (!active) return false;
      onPublish(force);
      return true;
    },
  };
}
