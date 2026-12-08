/**
 * IndexedDB ラッパー
 *
 * オブジェクトストア:
 *   items  — 品目マスタのローカルキャッシュ（keyPath: id）
 *   logs   — 購入履歴のローカルキャッシュ（keyPath: key = 購入ID、旧履歴は itemId|at）
 *   queue  — 未送信の更新キュー（autoIncrement）
 *   meta   — 設定値（APIのURL、最終同期時刻など）
 *   images — 品目写真のサムネイルキャッシュ（keyPath: id = DriveのファイルID、value: { id, blob }）
 */
const DB_NAME = 'stock-pwa';
const DB_VERSION = 2;

let _db = null;

function openDB() {
  if (_db) return Promise.resolve(_db);
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('items')) db.createObjectStore('items', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('logs')) db.createObjectStore('logs', { keyPath: 'key' });
      if (!db.objectStoreNames.contains('queue')) db.createObjectStore('queue', { keyPath: 'seq', autoIncrement: true });
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'k' });
      if (!db.objectStoreNames.contains('images')) db.createObjectStore('images', { keyPath: 'id' });
    };
    req.onsuccess = () => { _db = req.result; resolve(_db); };
    req.onerror = () => reject(req.error);
  });
}

function transaction(stores, mode, fn) {
  return openDB().then(db => new Promise((resolve, reject) => {
    const t = db.transaction(stores, mode);
    let out;
    try { out = fn(t); } catch (e) { t.abort(); reject(e); return; }
    t.oncomplete = () => resolve(out && out.result !== undefined ? out.result : out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}

function tx(store, mode, fn) {
  return transaction(store, mode, t => fn(t.objectStore(store)));
}

/** 通常編集の差分。棚卸しの絶対在庫は、編集の起点も送り、同時購入を巻き戻さない。 */
export function itemPatch(previous, next) {
  const patch = { id: next.id, updatedAt: next.updatedAt };
  for (const [field, value] of Object.entries(next)) {
    if (!previous || JSON.stringify(value) !== JSON.stringify(previous[field])) patch[field] = value;
  }
  // シートでは1つのセル。手動↔自動の切り替えだけでも、由来と値を一緒に送る。
  if (next.urgency !== undefined && (patch.urgency !== undefined || patch.autoUnneeded !== undefined || patch.legacyUnneeded !== undefined)) {
    patch.urgency = next.urgency;
    if (next.autoUnneeded !== undefined) patch.autoUnneeded = next.autoUnneeded;
    if (next.legacyUnneeded !== undefined) patch.legacyUnneeded = next.legacyUnneeded;
  }
  if (previous && patch.stock !== undefined) patch.baseStock = previous.stock;
  return patch;
}

// 旧アプリの未送信分だけを変換。履歴と購入直後の在庫を両方送ると二重反映になる。
// 変換自体も一括保存し、購入送信の途中でアプリが閉じても絶対在庫を送り直さない。
function migrateQueuedPurchases(rows, store) {
  const purchases = new Map();
  const snapshots = new Map();
  for (const row of rows) {
    const p = row.payload;
    if (row.kind === 'log' && !p.purchaseId) {
      row.payload = { ...p, purchaseId: crypto.randomUUID(), fromLegacyQueue: true };
      store.put(row);
      purchases.set(p.itemId, p);
    } else if (row.kind === 'item' && !row.isPatch) {
      const log = purchases.get(p.id);
      const previous = snapshots.get(p.id);
      if (log && p.stock === log.stockAfter && p.planQty === null && p.dueDate === '') {
        store.delete(row.seq);
        snapshots.set(p.id, p);
      } else if (previous) {
        store.put({ ...row, isPatch: true, payload: itemPatch(previous, p) });
        snapshots.set(p.id, p);
      }
      purchases.delete(p.id);
    }
  }
}

export const DB = {
  getAll(store) {
    return tx(store, 'readonly', s => s.getAll());
  },

  put(store, value) {
    return tx(store, 'readwrite', s => s.put(value));
  },

  putAll(store, values) {
    return tx(store, 'readwrite', s => { values.forEach(v => s.put(v)); });
  },

  clear(store) {
    return tx(store, 'readwrite', s => s.clear());
  },

  delete(store, key) {
    return tx(store, 'readwrite', s => s.delete(key));
  },

  // ---- meta（設定） ----
  async getMeta(k, fallback = null) {
    const row = await tx('meta', 'readonly', s => s.get(k));
    return row && row.v !== undefined ? row.v : fallback;
  },

  setMeta(k, v) {
    return DB.put('meta', { k, v });
  },

  // ---- queue（未送信の更新） ----
  /** 購入時は仮の在庫・履歴・送信待ちの購入を一括保存する。 */
  saveChange(item, change) {
    const purchase = change.kind === 'log';
    const stores = purchase ? ['items', 'logs', 'queue'] : ['items', 'queue'];
    return transaction(stores, 'readwrite', t => {
      t.objectStore('items').put(item);
      if (purchase) t.objectStore('logs').put(change.payload);
      t.objectStore('queue').add(change);
    });
  },

  // 照合と全明細の書き込みを同じトランザクションに収める。別タブでの同時確定にも対応。
  async saveReceipt(prefix, purchases) {
    const count = await transaction(['items', 'logs', 'queue'], 'readwrite', t => {
      const logs = t.objectStore('logs');
      const existing = logs.count(IDBKeyRange.bound(prefix, prefix + '\uffff'));
      existing.onsuccess = () => {
        if (existing.result) return;
        for (const { item, log } of purchases) {
          t.objectStore('items').put(item);
          logs.add(log);
          t.objectStore('queue').add({ kind: 'log', payload: log });
        }
      };
      return existing;
    });
    return count === 0;
  },

  /** 通信中に入った別の購入・編集を古い応答で消さない。判定とキャッシュ更新は同じトランザクション。 */
  async cacheIfQueueEmpty(items, logs, stores, lastSync) {
    const count = await transaction(['items', 'logs', 'queue', 'meta'], 'readwrite', t => {
      const pending = t.objectStore('queue').count();
      pending.onsuccess = () => {
        if (pending.result) return;
        for (const [name, rows] of [['items', items], ['logs', logs]]) {
          const store = t.objectStore(name);
          store.clear();
          rows.forEach(row => store.put(row));
        }
        t.objectStore('meta').put({ k: 'stores', v: stores });
        t.objectStore('meta').put({ k: 'lastSync', v: lastSync });
      };
      return pending;
    });
    return count === 0;
  },

  async takeQueue() {
    return await DB.getAll('queue');
  },

  async queueForSync() {
    const rows = await DB.takeQueue();
    if (!rows.some(q => q.kind === 'log' && !q.payload.purchaseId)) return rows;
    await tx('queue', 'readwrite', store => {
      const req = store.getAll();
      req.onsuccess = () => migrateQueuedPurchases(req.result, store);
    });
    return DB.takeQueue();
  },

  async removeQueue(seqs) {
    return tx('queue', 'readwrite', s => { seqs.forEach(q => s.delete(q)); });
  }
};

export const logKey = (itemId, at) => `${itemId}|${at}`;
