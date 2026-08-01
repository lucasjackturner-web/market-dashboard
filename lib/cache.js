// A tiny in-memory cache with two ideas in it:
//
//  1. Entries have a "fresh until" time. Past that they are STALE, not gone.
//  2. Stale data is still served. On a free API tier you will regularly be out
//     of budget, and showing slightly old prices with an honest "as of" label
//     beats showing an error.
//
// Everything lives in memory, so restarting the server clears it. That is fine
// for a dashboard; it just means the first load after a restart costs an API
// call.

const store = new Map();

export function get(key) {
  return store.get(key) ?? null;
}

export function set(key, value, ttlMs) {
  const now = Date.now();
  store.set(key, {
    value,
    storedAt: now,
    freshUntil: now + ttlMs,
  });
  return store.get(key);
}

/** True if we have nothing at all, or what we have is past its TTL. */
export function needsRefresh(key) {
  const entry = store.get(key);
  if (!entry) return true;
  return Date.now() >= entry.freshUntil;
}

/** Age of the cached value in milliseconds, or null if there is no entry. */
export function ageMs(key) {
  const entry = store.get(key);
  if (!entry) return null;
  return Date.now() - entry.storedAt;
}

export function isStale(key) {
  const entry = store.get(key);
  if (!entry) return true;
  return Date.now() >= entry.freshUntil;
}
