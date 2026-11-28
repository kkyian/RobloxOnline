export const TEMPORARY_SESSION_NOTICE = 'Temporary session: closing or reloading this page loses all Android changes. Save state is unavailable.';

/** Only an explicit temporary=1 selects an in-memory session. */
export function temporarySession(query) {
  return query.get('temporary') === '1';
}

/** Temporary sessions must not create image caches, overlays or recordings in OPFS. */
export function sessionStorageOptions(config) {
  const temporary = config.temporary === true;
  return { temporary, opfs: temporary ? false : config.opfs, persist: temporary ? false : config.persist };
}

export function snapshotStorageKind(config) {
  if (!config.snapshot) return null;
  return config.temporary === true ? 'memory' : config.opfs ? 'opfs' : null;
}

export function snapshotSavesAllowed(config) {
  return config.temporary !== true && config.prepare !== true;
}
