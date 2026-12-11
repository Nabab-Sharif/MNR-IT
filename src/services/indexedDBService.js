// IndexedDB Service for MNR IT Management System
// Provides persistent storage with better capacity than localStorage
import { supabase } from "@/integrations/supabase/client";
import { enqueue, isOfflineError, newId } from "@/lib/offlineQueue";
import { logActivity } from "@/lib/activityLog";
import { entityLabel } from "@/lib/entityLabels";
import { fetchAfterLatestMutation } from "@/lib/fetchAfterLatestMutation";
import { allRequestedRowsDeleted } from "@/lib/cloudDeleteAcknowledgement";
import { getCCTVChecklistCloudCutoff, mergeCCTVChecklistRows, splitCCTVChecklistRows } from "@/lib/cctvChecklistRetention";

// In-memory getAll cache — makes navigation instant by returning last-known
// data immediately and refreshing in the background (stale-while-revalidate).
const _getAllCache = new Map();     // storeName -> array
const _getAllInflight = new Map();  // storeName -> Promise
const _getAllMutationVersion = new Map(); // storeName -> local cloud-write version
let _cctvArchiveWarningShown = false;
function markGetAllMutation(storeName) {
  _getAllMutationVersion.set(storeName, (_getAllMutationVersion.get(storeName) || 0) + 1);
}
export function invalidateGetAll(storeName) {
  // Keep the persisted snapshot so pages still render offline; only drop the
  // in-memory copy so the next read revalidates.
  if (storeName) _getAllCache.delete(storeName);
  else _getAllCache.clear();
}
function readSnap(storeName) {
  try {
    const rows = JSON.parse(localStorage.getItem("mnr_snap_" + storeName) || "null");
    return Array.isArray(rows) ? rows : null;
  } catch { return null; }
}
// Apply a local change (used while offline) and notify listening pages.
function patchLocal(storeName, mutate) {
  const base = _getAllCache.get(storeName) || readSnap(storeName);
  // No full copy in memory (e.g. large store whose snapshot lives in
  // IndexedDB): never build a partial list — it would show only the changed
  // row (“1 report”) until the next refresh. Let the next getAll reload.
  if (!base) return null;
  const rows = mutate([...base]);
  _getAllCache.set(storeName, rows);
  saveSnapshot(storeName, rows);
  try { window.dispatchEvent(new CustomEvent("mnr-data-refreshed", { detail: { storeName, rows } })); } catch {}
  return rows;
}
function upsertLocal(storeName, row) {
  markGetAllMutation(storeName);
  patchLocal(storeName, (rows) => {
    const i = rows.findIndex((r) => r && r.id === row.id);
    if (i >= 0) rows[i] = { ...rows[i], ...row }; else rows.push(row);
    return rows;
  });
}
function removeLocal(storeName, ids) {
  markGetAllMutation(storeName);
  const set = new Set(ids);
  patchLocal(storeName, (rows) => rows.filter((r) => !set.has(r && r.id)));
}

// Persistent snapshot cache (localStorage) so a hard refresh renders the
// last-known cloud data instantly while fresh rows load in the background.
const SNAP_PREFIX = "mnr_snap_";
const MAX_SNAP_BYTES = 1.5 * 1024 * 1024;
function saveSnapshot(storeName, rows) {
  // Large collections (e.g. 6.5k CCTV checklists ≈ 35MB of JSON) blow past
  // the localStorage quota — keep their snapshots in IndexedDB instead so a
  // hard refresh can still render instantly and only revalidate in background.
  try {
    const json = JSON.stringify(rows);
    if (json.length <= MAX_SNAP_BYTES) localStorage.setItem(SNAP_PREFIX + storeName, json);
  } catch { /* quota — ignore */ }
  writeSnapshotDB(storeName, rows);
}
// IndexedDB-backed snapshot store (no size cap).
// The class instance registers itself below so these module helpers can
// reuse its connection logic.
let _serviceSelf = null;
async function readSnapshotDB(storeName) {
  try {
    const db = await _serviceSelf.ensureDB();
    return await new Promise((resolve, reject) => {
      const req = db.transaction('mnr_snapshots', 'readonly').objectStore('mnr_snapshots').get(storeName);
      req.onsuccess = () => resolve((req.result && req.result.rows) || null);
      req.onerror = () => reject(req.error);
    });
  } catch { return null; }
}
async function writeSnapshotDB(storeName, rows) {
  try {
    if (!_serviceSelf) return;
    const db = await _serviceSelf.ensureDB();
    await new Promise((resolve, reject) => {
      const req = db.transaction('mnr_snapshots', 'readwrite').objectStore('mnr_snapshots').put({ store: storeName, rows });
      req.onsuccess = () => resolve(true);
      req.onerror = () => reject(req.error);
    });
  } catch { /* ignore */ }
}
function primeSnapshots() {
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(SNAP_PREFIX)) continue;
      const rows = JSON.parse(localStorage.getItem(key) || "null");
      if (Array.isArray(rows)) _getAllCache.set(key.slice(SNAP_PREFIX.length), rows);
    }
  } catch { /* ignore */ }
}
primeSnapshots();

// Synchronous read of every cached collection — used to hydrate the Redux
// store before first paint so pages render with data instantly.
export function readSnapshots() {
  const out = {};
  _getAllCache.forEach((rows, storeName) => { out[storeName] = rows; });
  return out;
}

export async function readSnapshotsFromDB() {
  const db = await _serviceSelf.ensureDB();
  const records = await new Promise((resolve, reject) => {
    const request = db.transaction("mnr_snapshots", "readonly").objectStore("mnr_snapshots").getAll();
    request.onsuccess = () => resolve(request.result || []);
    request.onerror = () => reject(request.error);
  });
  records.forEach(({ store, rows }) => {
    if (store && Array.isArray(rows)) _getAllCache.set(store, rows);
  });
  return readSnapshots();
}

// Fire-and-forget notification logging for the super admin live feed.
function fireLog(storeName, action, record) {
  try {
    let act = action;
    let entity = entityLabel(storeName);
    let entity_id = (record && (record.id || record.name)) || null;
    let description = null;

    // Sticker roll/pcs receive & issue transactions live in one store — split by type.
    if (storeName === "buyer_transactions" || storeName === "sticker_transactions") {
      const t = record && record.type;
      if (t && t.endsWith("_issue")) act = "issue";
      else if (t && t.endsWith("_receive")) act = "receive";
      const qty = record && (record.roll || record.pcs);
      const unit = record && record.roll ? "roll" : record && record.pcs ? "pcs" : "";
      const kind = t ? t.replace(/_(issue|receive)$/, "") : "sticker";
      description = `${kind} ${act}${qty ? ` — ${qty} ${unit}` : ""}`;
      entity = "Sticker";
    }

    logActivity({ action: act, entity, entity_id: entity_id ? String(entity_id) : null, description });
  } catch { /* never break UX */ }
}

// Stores that live in Supabase (cloud) instead of IndexedDB.
// Maps local storeName -> supabase table name.
const CLOUD_STORES = {
  buyers: "sticker_buyers",
  buyer_transactions: "sticker_transactions",
  units: "units_cloud",
  departments: "departments_cloud",
  it_assets: "it_assets_cloud",
  accessories: "accessories_cloud",
  switches: "switches_cloud",
  switch_ports: "switch_ports_cloud",
  switch_locations: "switch_locations_cloud",
  switch_gates: "switch_gates_cloud",
  nvrs: "nvrs_cloud",
  cctv_checklists: "cctv_checklists_cloud",
  cctv_cameras: "cctv_cameras_cloud",
};

const isCloud = (storeName) => Object.prototype.hasOwnProperty.call(CLOUD_STORES, storeName);
const cloudTable = (storeName) => CLOUD_STORES[storeName];

// Tables that store payload in a single `data` jsonb column (flexible-schema stores).
const JSONB_STORES = new Set([
  "units", "departments", "it_assets", "accessories",
  "switches", "switch_ports", "switch_locations", "switch_gates",
  "nvrs", "cctv_checklists", "cctv_cameras",
]);
const isJsonb = (storeName) => JSONB_STORES.has(storeName);
const flattenRow = (r) => {
  const out = { id: r.id, created_at: r.created_at, updated_at: r.updated_at, ...(r.data || {}) };
  out.id = r.id;
  if (typeof out.nvr_id === "number") out.nvr_id = String(out.nvr_id);
  return out;
};
const splitRow = (data) => {
  const { id, created_at: _c, updated_at: _u, ...rest } = data || {};
  return { id, payload: stripEmpty(rest) };
};

function stripEmpty(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v === "" || v === undefined) continue;
    out[k] = v;
  }
  return out;
}

class IndexedDBService {
  constructor() {
    this.dbName = 'mnr_it_management';
    this.version = 11;
    this.db = null;
    this.dbPromise = null;
    _serviceSelf = this;
  }

  async initDB() {
    if (this.db) return this.db;
    if (this.dbPromise) return this.dbPromise;

    this.dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(this.dbName, this.version);

      request.onerror = () => {
        this.dbPromise = null;
        reject(request.error);
      };
      request.onblocked = () => {
        this.dbPromise = null;
        reject(new Error('Local data is blocked by another open tab. Close older tabs and try again.'));
      };
      request.onsuccess = () => {
        this.db = request.result;
        this.db.onversionchange = () => this.close();
        resolve(this.db);
      };

      request.onupgradeneeded = (event) => {
        const db = event.target.result;

        // Create object stores if they don't exist
        if (!db.objectStoreNames.contains('users')) {
          db.createObjectStore('users', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('departments')) {
          db.createObjectStore('departments', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('accessories')) {
          db.createObjectStore('accessories', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('it_assets')) {
          db.createObjectStore('it_assets', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('units')) {
          db.createObjectStore('units', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('products')) {
          db.createObjectStore('products', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('user_activities')) {
          db.createObjectStore('user_activities', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('schedules')) {
          db.createObjectStore('schedules', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('printers')) {
          db.createObjectStore('printers', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('ip_phones')) {
          db.createObjectStore('ip_phones', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('wifi_networks')) {
          db.createObjectStore('wifi_networks', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('ip_addresses')) {
          db.createObjectStore('ip_addresses', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('cctv_cameras')) {
          db.createObjectStore('cctv_cameras', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('nvrs')) {
          db.createObjectStore('nvrs', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('cctv_checklists')) {
          db.createObjectStore('cctv_checklists', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('cctv_checklists_archive')) {
          db.createObjectStore('cctv_checklists_archive', { keyPath: 'id' });
        }
        // Switch Port Mapping stores
        if (!db.objectStoreNames.contains('switches')) {
          db.createObjectStore('switches', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('switch_ports')) {
          db.createObjectStore('switch_ports', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('switch_locations')) {
          db.createObjectStore('switch_locations', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('switch_gates')) {
          db.createObjectStore('switch_gates', { keyPath: 'id' });
        }
        // Server Racks (Main + Sub floor racks)
        if (!db.objectStoreNames.contains('racks')) {
          db.createObjectStore('racks', { keyPath: 'id' });
        }
        // Sticker Printer - Buyers
        if (!db.objectStoreNames.contains('buyers')) {
          db.createObjectStore('buyers', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('buyer_transactions')) {
          db.createObjectStore('buyer_transactions', { keyPath: 'id' });
        }
        // Persistent snapshot cache for large cloud collections
        if (!db.objectStoreNames.contains('mnr_snapshots')) {
          db.createObjectStore('mnr_snapshots', { keyPath: 'store' });
        }
        // Crop tool - persistent PDF/image batches
        if (!db.objectStoreNames.contains('crop_batches')) {
          db.createObjectStore('crop_batches', { keyPath: 'id' });
        }
      };
    });
    return this.dbPromise;
  }

  async ensureDB() {
    if (!this.db) {
      await this.initDB();
    }
    return this.db;
  }

  getCachedSnapshot(storeName) {
    return readSnapshotDB(storeName).then((rows) => rows || readSnap(storeName));
  }

  saveCachedSnapshot(storeName, rows) {
    saveSnapshot(storeName, rows);
  }

  close() {
    try {
      if (this.db) {
        this.db.close();
      }
    } finally {
      this.db = null;
      this.dbPromise = null;
    }
  }

  async deleteDatabase() {
    // Close any open connection before deleting
    this.close();

    return new Promise((resolve, reject) => {
      const request = indexedDB.deleteDatabase(this.dbName);
      request.onsuccess = () => resolve(true);
      request.onerror = () => reject(request.error);
      request.onblocked = () => {
        // If another tab holds the connection, deletion will be blocked
        reject(new Error('Database deletion blocked: please close other tabs using this app and try again.'));
      };
    });
  }

  // One-time copy of data that used to live only in this browser (IndexedDB)
  // into the cloud table, so nothing is lost after moving a store to cloud.
  async migrateLocalStoreToCloud(storeName) {
    const flag = "mnr_cloudmig_" + storeName;
    if (localStorage.getItem(flag)) return;
    try {
      const db = await this.ensureDB();
      if (!db.objectStoreNames.contains(storeName)) { localStorage.setItem(flag, "1"); return; }
      const rows = await new Promise((resolve, reject) => {
        const req = db.transaction(storeName, "readonly").objectStore(storeName).getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
      });
      if (rows.length) {
        const payload = rows.map((r) => {
          const { id, created_at: _c, updated_at: _u, ...rest } = r || {};
          if (rest.nvr_id !== undefined && rest.nvr_id !== null) rest.nvr_id = String(rest.nvr_id);
          return { id: String(id), data: stripEmpty(rest) };
        });
        for (let i = 0; i < payload.length; i += 200) {
          const { error } = await supabase.from(cloudTable(storeName)).upsert(payload.slice(i, i + 200), { onConflict: "id", ignoreDuplicates: true });
          if (error) throw error;
        }
      }
      localStorage.setItem(flag, "1");
    } catch (e) {
      console.warn("[cloud-migrate]", storeName, e);
    }
  }

  async getAll(storeName) {
    if (["nvrs", "cctv_checklists", "cctv_cameras"].includes(storeName)) {
      await this.migrateLocalStoreToCloud(storeName);
    }
    const fetchFresh = async () => {
      if (isCloud(storeName)) {
        // On a hard refresh the auth session may still be restoring — a query
        // fired before it is ready returns zero rows under RLS (no error),
        // which would wipe the good snapshot. Wait briefly for the session.
        let session = (await supabase.auth.getSession()).data.session;
        if (!session) {
          for (let i = 0; i < 20 && !session; i++) {
            await new Promise((r) => setTimeout(r, 250));
            session = (await supabase.auth.getSession()).data.session;
          }
        }
        if (!session) throw new Error("no-auth-session");
        // The REST API caps a plain select at 1000 rows — tables larger than
        // that silently returned only the OLDEST 1000 rows, so anything saved
        // later (new checklists, edits) never appeared. Page through ranges.
        const PAGE = 1000;
        let raw = [];
        for (let from = 0; ; from += PAGE) {
          const { data, error } = await supabase
            .from(cloudTable(storeName))
            .select("*")
            .order("created_at", { ascending: true })
            .order("id", { ascending: true })
            .range(from, from + PAGE - 1);
          if (error) throw error;
          raw = raw.concat(data || []);
          if (!data || data.length < PAGE) break;
        }
        let rows = raw.map(r => isJsonb(storeName) ? flattenRow(r) : r);
        if (storeName === "cctv_checklists") {
          const cutoff = getCCTVChecklistCloudCutoff();
          const { archive: cloudOlderRows } = splitCCTVChecklistRows(rows, cutoff);
          const cachedRows = _getAllCache.get(storeName) || readSnap(storeName) || await readSnapshotDB(storeName) || [];
          const { archive: cachedOlderRows } = splitCCTVChecklistRows(cachedRows, cutoff);
          const archiveRowsToStore = mergeCCTVChecklistRows(cachedOlderRows, cloudOlderRows);
          const removedFromCloud = new Set();

          if (archiveRowsToStore.length) {
            // Write the complete local archive before attempting any Cloud deletion.
            await this.bulkPut("cctv_checklists_archive", archiveRowsToStore);
          }
          if (cloudOlderRows.length) {
            for (let from = 0; from < cloudOlderRows.length; from += 200) {
              const batchIds = cloudOlderRows.slice(from, from + 200).map((row) => String(row.id));
              try {
                const { data, error } = await supabase
                  .from(cloudTable(storeName))
                  .delete()
                  .in("id", batchIds)
                  .select("id");
                if (error) break;
                const deletedIds = (data || []).map((row) => String(row.id));
                deletedIds.forEach((id) => removedFromCloud.add(id));
                if (!allRequestedRowsDeleted(batchIds, deletedIds)) break;
              } catch {
                break;
              }
            }
            if (removedFromCloud.size < cloudOlderRows.length && !_cctvArchiveWarningShown) {
              _cctvArchiveWarningShown = true;
              try { window.dispatchEvent(new CustomEvent("mnr-cctv-archive-warning")); } catch {}
            }
          }

          const archivedRows = await this.getLocalAll("cctv_checklists_archive");
          const cloudRowsStillPresent = rows.filter((row) => !removedFromCloud.has(String(row.id)));
          rows = mergeCCTVChecklistRows(archivedRows, cloudRowsStillPresent);
        }
        saveSnapshot(storeName, rows);
        return rows;
      }
      const db = await this.ensureDB();
      return new Promise((resolve, reject) => {
        const transaction = db.transaction(storeName, 'readonly');
        const store = transaction.objectStore(storeName);
        const request = store.getAll();
        request.onsuccess = () => {
          const rows = request.result || [];
          saveSnapshot(storeName, rows);
          resolve(rows);
        };
        request.onerror = () => reject(request.error);
      });
    };

    const fetchFreshStable = () => fetchAfterLatestMutation(
      fetchFresh,
      () => _getAllMutationVersion.get(storeName) || 0,
      (fresh) => {
        _getAllCache.set(storeName, fresh);
        try { window.dispatchEvent(new CustomEvent("mnr-data-refreshed", { detail: { storeName, rows: fresh } })); } catch {}
      },
    );

    // Hydrate from persistent snapshots first — localStorage for small stores
    // (primed at module load) and IndexedDB for large ones — so pages render
    // instantly and the cloud refresh continues in the background.
    if (!_getAllCache.has(storeName)) {
      const snap = readSnap(storeName) || await readSnapshotDB(storeName);
      if (snap && snap.length) _getAllCache.set(storeName, snap);
    }

    // Stale-while-revalidate: return cached copy immediately, refresh in background.
    if (_getAllCache.has(storeName)) {
      if (!_getAllInflight.has(storeName)) {
        const p = fetchFreshStable()
          .catch(() => _getAllCache.get(storeName) || readSnap(storeName) || [])
          .finally(() => _getAllInflight.delete(storeName));
        _getAllInflight.set(storeName, p);
      }
      return _getAllCache.get(storeName);
    }

    // First call — dedupe concurrent fetches.
    if (_getAllInflight.has(storeName)) return _getAllInflight.get(storeName);
    const p = fetchFreshStable()
      .catch((e) => {
        const snap = readSnap(storeName);
        if (snap) { _getAllCache.set(storeName, snap); return snap; }
        if (isCloud(storeName) && isOfflineError(e)) return [];
        throw e;
      })
      .finally(() => _getAllInflight.delete(storeName));
    _getAllInflight.set(storeName, p);
    return p;
  }

  async getLocalAll(storeName) {
    if (isCloud(storeName)) throw new Error(`Cannot read cloud store ${storeName} as a local store.`);
    const db = await this.ensureDB();
    const rows = await new Promise((resolve, reject) => {
      const request = db.transaction(storeName, "readonly").objectStore(storeName).getAll();
      request.onsuccess = () => resolve(request.result || []);
      request.onerror = () => reject(request.error);
    });
    _getAllCache.set(storeName, rows);
    saveSnapshot(storeName, rows);
    return rows;
  }

  async get(storeName, id) {
    if (isCloud(storeName)) {
      const local = () => (_getAllCache.get(storeName) || readSnap(storeName) || []).find((r) => r && r.id === id);
      let data, error;
      try {
        ({ data, error } = await supabase.from(cloudTable(storeName)).select("*").eq("id", id).maybeSingle());
      } catch (e) { if (isOfflineError(e)) return local(); throw e; }
      if (error) { if (isOfflineError(error)) return local(); throw error; }
      if (!data) return undefined;
      return isJsonb(storeName) ? flattenRow(data) : data;
    }
    const db = await this.ensureDB();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(storeName, 'readonly');
      const store = transaction.objectStore(storeName);
      const request = store.get(id);

      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async add(storeName, data) {
    // Cloud stores patch the cached list in place after the write succeeds;
    // dropping it forced a full reload (and briefly showed partial data).
    if (!isCloud(storeName)) invalidateGetAll(storeName);
    if (isCloud(storeName)) {
      try {
        return await this._cloudAdd(storeName, data);
      } catch (e) {
        if (!isOfflineError(e)) throw e;
        const now = new Date().toISOString();
        const id = (data && data.id) || newId();
        if (isJsonb(storeName)) {
          const { payload } = splitRow(data);
          enqueue({ kind: "insert", table: cloudTable(storeName), row: { id, data: payload } });
          const out = { id, created_at: now, updated_at: now, ...payload };
          upsertLocal(storeName, out);
          return out;
        }
        const { id: _d, created_at: _c, updated_at: _u, ...rest } = data || {};
        const payload = { ...stripEmpty(rest), id };
        enqueue({ kind: "insert", table: cloudTable(storeName), row: payload });
        const out = { ...payload, created_at: now, updated_at: now };
        upsertLocal(storeName, out);
        return out;
      }
    }
    return this._localAdd(storeName, data);
  }

  async _cloudAdd(storeName, data) {
    {
      if (isJsonb(storeName)) {
        const { id, payload } = splitRow(data);
        const row = id ? { id, data: payload } : { data: payload };
        const { data: inserted, error } = await supabase.from(cloudTable(storeName)).insert(row).select().single();
        if (error) throw error;
        const out = flattenRow(inserted);
        // Keep the in-memory cache and the offline snapshot in sync so the
        // saved row shows up instantly, even before the next full refresh.
        upsertLocal(storeName, out);
        fireLog(storeName, "add", out);
        return out;
      }
      const { id: _drop, created_at: _c, updated_at: _u, ...rest } = data || {};
      const payload = stripEmpty(rest);
      const { data: inserted, error } = await supabase.from(cloudTable(storeName)).insert(payload).select().single();
      if (error) throw error;
      upsertLocal(storeName, inserted);
      fireLog(storeName, "add", inserted);
      return inserted;
    }
  }

  async _localAdd(storeName, data) {
    const db = await this.ensureDB();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(storeName, 'readwrite');
      const store = transaction.objectStore(storeName);
      const request = store.add(data);
      let settled = false;
      const fail = (error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };

      request.onerror = () => fail(request.error);
      transaction.oncomplete = () => {
        if (settled) return;
        settled = true;
        fireLog(storeName, "add", data);
        resolve(data);
      };
      transaction.onerror = () => fail(transaction.error || request.error);
      transaction.onabort = () => fail(transaction.error || request.error || new Error("IndexedDB add transaction was aborted."));
    });
  }

  async put(storeName, data) {
    // Cloud stores patch the cached list in place after the write succeeds;
    // dropping it forced a full reload (and briefly showed partial data).
    if (!isCloud(storeName)) invalidateGetAll(storeName);
    if (isCloud(storeName)) {
      try {
        return await this._cloudPut(storeName, data);
      } catch (e) {
        if (!isOfflineError(e)) throw e;
        const now = new Date().toISOString();
        if (isJsonb(storeName)) {
          const { id, payload } = splitRow(data);
          enqueue({ kind: "upsert", table: cloudTable(storeName), row: { id, data: payload } });
          const out = { ...(data || {}), id, updated_at: now };
          upsertLocal(storeName, out);
          return out;
        }
        const { id, created_at: _c, updated_at: _u, ...rest } = data || {};
        enqueue({ kind: "update", table: cloudTable(storeName), id, row: stripEmpty(rest) });
        const out = { ...(data || {}), updated_at: now };
        upsertLocal(storeName, out);
        return out;
      }
    }
    return this._localPut(storeName, data);
  }

  async _cloudPut(storeName, data) {
    {
      if (isJsonb(storeName)) {
        const { id, payload } = splitRow(data);
        if (!id) throw new Error("put requires id for cloud store " + storeName);
        // Upsert so client-generated ids (existing local records) work on first save.
        const { data: updated, error } = await supabase
          .from(cloudTable(storeName))
          .upsert({ id, data: payload }, { onConflict: "id" })
          .select().single();
        if (error) throw error;
        const out = flattenRow(updated);
        upsertLocal(storeName, out);
        fireLog(storeName, "edit", out);
        return out;
      }
      const { id, created_at: _c, updated_at: _u, ...rest } = data || {};
      if (!id) throw new Error("put requires id for cloud store " + storeName);
      const payload = stripEmpty(rest);
      const { data: updated, error } = await supabase.from(cloudTable(storeName)).update(payload).eq("id", id).select().single();
      if (error) throw error;
      upsertLocal(storeName, updated);
      fireLog(storeName, "edit", updated);
      return updated;
    }
  }

  async _localPut(storeName, data) {
    const db = await this.ensureDB();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(storeName, 'readwrite');
      const store = transaction.objectStore(storeName);
      const request = store.put(data);
      let settled = false;
      const fail = (error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };

      request.onerror = () => fail(request.error);
      transaction.oncomplete = () => {
        if (settled) return;
        settled = true;
        fireLog(storeName, "edit", data);
        resolve(data);
      };
      transaction.onerror = () => fail(transaction.error || request.error);
      transaction.onabort = () => fail(transaction.error || request.error || new Error("IndexedDB put transaction was aborted."));
    });
  }

  async delete(storeName, id) {
    // Cloud stores patch the cached list in place after the write succeeds;
    // dropping it forced a full reload (and briefly showed partial data).
    if (!isCloud(storeName)) invalidateGetAll(storeName);
    if (isCloud(storeName)) {
      if (storeName === "cctv_checklists") {
        const deleted = await this.bulkDelete(storeName, [id]);
        fireLog(storeName, "delete", { id });
        return deleted;
      }
      let error;
      try { ({ error } = await supabase.from(cloudTable(storeName)).delete().eq("id", id)); }
      catch (e) { error = e; }
      if (error) {
        if (!isOfflineError(error)) throw error;
        enqueue({ kind: "delete", table: cloudTable(storeName), id });
        removeLocal(storeName, [id]);
        return true;
      }
      removeLocal(storeName, [id]);
      fireLog(storeName, "delete", { id });
      return true;
    }
    const db = await this.ensureDB();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(storeName, 'readwrite');
      const store = transaction.objectStore(storeName);
      const request = store.delete(id);

      request.onsuccess = () => { fireLog(storeName, "delete", { id }); resolve(true); };
      request.onerror = () => reject(request.error);
    });
  }

  async bulkDelete(storeName, ids) {
    // Cloud stores patch the cached list in place after the write succeeds;
    // dropping it forced a full reload (and briefly showed partial data).
    if (!isCloud(storeName)) invalidateGetAll(storeName);
    const cleanIds = (ids || []).filter((id) => id !== undefined && id !== null);
    if (cleanIds.length === 0) return true;
    if (isCloud(storeName)) {
      if (storeName === "cctv_checklists") {
        const confirmedDeletedIds = [];
        for (let from = 0; from < cleanIds.length; from += 200) {
          const batchIds = cleanIds.slice(from, from + 200);
          let existingChecklistIds = null;
          try {
            const { data, error } = await supabase.from(cloudTable(storeName)).select("id").in("id", batchIds);
            if (error) throw error;
            existingChecklistIds = (data || []).map((row) => String(row.id));
          } catch (e) {
            if (!isOfflineError(e)) {
              if (confirmedDeletedIds.length) removeLocal(storeName, confirmedDeletedIds);
              throw e;
            }
          }

          let result;
          try {
            result = await supabase.from(cloudTable(storeName)).delete().in("id", batchIds).select("id");
          } catch (e) {
            if (!isOfflineError(e)) {
              if (confirmedDeletedIds.length) removeLocal(storeName, confirmedDeletedIds);
              throw e;
            }
            result = { error: e };
          }
          if (result?.error) {
            if (!isOfflineError(result.error)) {
              if (confirmedDeletedIds.length) removeLocal(storeName, confirmedDeletedIds);
              throw result.error;
            }
            enqueue({ kind: "deleteIn", table: cloudTable(storeName), ids: batchIds });
            confirmedDeletedIds.push(...batchIds.map(String));
            continue;
          }

          const deletedIds = (result?.data || []).map((row) => String(row.id));
          if (existingChecklistIds !== null && !allRequestedRowsDeleted(existingChecklistIds, deletedIds)) {
            confirmedDeletedIds.push(...deletedIds);
            if (confirmedDeletedIds.length) removeLocal(storeName, confirmedDeletedIds);
            throw new Error("Cloud did not delete all requested checklists. Check this account's checklist delete permission and try again.");
          }
          confirmedDeletedIds.push(...deletedIds);
        }
        removeLocal(storeName, cleanIds);
        return true;
      }
      let error;
      try {
        const result = await supabase.from(cloudTable(storeName)).delete().in("id", cleanIds);
        error = result.error;
      }
      catch (e) { error = e; }
      if (error) {
        if (!isOfflineError(error)) throw error;
        enqueue({ kind: "deleteIn", table: cloudTable(storeName), ids: cleanIds });
      }
      removeLocal(storeName, cleanIds);
      return true;
    }
    const db = await this.ensureDB();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(storeName, 'readwrite');
      const store = transaction.objectStore(storeName);

      transaction.oncomplete = () => resolve(true);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);

      cleanIds.forEach((id) => store.delete(id));
    });
  }

  async clear(storeName) {
    invalidateGetAll(storeName);
    const db = await this.ensureDB();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(storeName, 'readwrite');
      const store = transaction.objectStore(storeName);
      const request = store.clear();

      request.onsuccess = () => resolve(true);
      request.onerror = () => reject(request.error);
    });
  }

  async bulkPut(storeName, items) {
    invalidateGetAll(storeName);
    if (isCloud(storeName)) {
      for (const it of items) {
        try { await this.put(storeName, it); } catch { try { await this.add(storeName, it); } catch {} }
      }
      return true;
    }
    const db = await this.ensureDB();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(storeName, 'readwrite');
      const store = transaction.objectStore(storeName);
      transaction.oncomplete = () => resolve(true);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error || new Error(`IndexedDB write for ${storeName} was aborted.`));
      (items || []).forEach((item) => store.put(item));
    });
  }

  // Migrate data from localStorage to IndexedDB
  async migrateFromLocalStorage() {
    const stores = [
      { name: 'users', key: 'mnr_users' },
      { name: 'departments', key: 'mnr_departments' },
      { name: 'accessories', key: 'mnr_accessories' },
      { name: 'it_assets', key: 'mnr_it_assets' },
      { name: 'units', key: 'mnr_units' },
      { name: 'products', key: 'mnr_products' },
      { name: 'user_activities', key: 'mnr_user_activities' },
      { name: 'schedules', key: 'mnr_schedules' }
    ];

    for (const store of stores) {
      const localData = localStorage.getItem(store.key);
      if (localData) {
        try {
          const data = JSON.parse(localData);
          if (Array.isArray(data) && data.length > 0) {
            await this.bulkPut(store.name, data);
          }
        } catch (error) {
          console.error(`Failed to migrate ${store.name}:`, error);
        }
      }
    }
  }
}

export default new IndexedDBService();
