// The map view a person chose for opening a Favorite Commute: its center and zoom.
// Docs: docs/user-flows.md#3-editing-a-favorite-commute
// @req REQ-FAV-6
//
// Saved with the account (the favorite's "view" field, src/store.js), so it survives signing out,
// reinstalling or a new phone (owner, 2026-12-24). This device keeps a copy per account and
// Favorite Commute, so the commute screen can read it at once.

import { storagePrefix } from '../config.js';

const key = (user, slot) => `${storagePrefix}view.${user?.uid || 'local'}.${slot}`;

// { lat, lon, zoom } or null
export function validView(v) {
  return !!v && typeof v === 'object' && Number.isFinite(v.lat) && Number.isFinite(v.lon) && Number.isFinite(v.zoom);
}

export function readView(user, slot) {
  try {
    const v = JSON.parse(localStorage.getItem(key(user, slot)));
    return validView(v) ? v : null;
  } catch {
    return null;
  }
}

export function writeView(user, slot, view) {
  try { localStorage.setItem(key(user, slot), JSON.stringify(view)); } catch {}
}

export function clearView(user, slot) {
  try { localStorage.removeItem(key(user, slot)); } catch {}
}
