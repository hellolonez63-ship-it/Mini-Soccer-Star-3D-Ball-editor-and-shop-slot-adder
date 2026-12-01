/**
 * IndexedDB wrapper for large binaries (OBB files are hundreds of MB, far past
 * localStorage's ~5 MB limit). Also mirrors the last conversion result so a
 * reload does not lose the baked texture.
 */

const DB_NAME = 'kjsma';
const DB_VERSION = 1;

function open() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('blobs')) db.createObjectStore('blobs');
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(store, mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const s = t.objectStore(store);
    let result;
    try {
      result = fn(s);
    } catch (err) {
      reject(err);
      return;
    }
    t.oncomplete = () => resolve(result && result.result !== undefined ? result.result : result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

export const store = {
  putBlob: (key, value) => tx('blobs', 'readwrite', (s) => s.put(value, key)),
  getBlob: (key) => tx('blobs', 'readonly', (s) => s.get(key)),
  deleteBlob: (key) => tx('blobs', 'readwrite', (s) => s.delete(key)),
  putMeta: (key, value) => tx('meta', 'readwrite', (s) => s.put(value, key)),
  getMeta: (key) => tx('meta', 'readonly', (s) => s.get(key)),
  keys: () => tx('blobs', 'readonly', (s) => s.getAllKeys()),
};

/** Rough storage estimate, when the browser exposes it. */
export async function storageEstimate() {
  if (!navigator.storage?.estimate) return null;
  try {
    const { usage = 0, quota = 0 } = await navigator.storage.estimate();
    return { usage, quota };
  } catch {
    return null;
  }
}

export function formatBytes(n) {
  if (!Number.isFinite(n)) return '—';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v < 10 && i > 0 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}
