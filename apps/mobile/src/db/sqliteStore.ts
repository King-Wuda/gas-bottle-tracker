import * as SQLite from 'expo-sqlite';
import type { CachedDriver, OutboxRecord, ScanIndex, Store } from './store';

/**
 * Bumped whenever a **cache** table changes shape.
 *
 * `CREATE TABLE IF NOT EXISTS` silently does nothing on a device that already holds
 * the previous version, so without this an upgraded app would keep the old columns
 * and every cacheBatch() would fail at runtime — on device only, invisibly to the web
 * build, whose store is in-memory and therefore always "migrated".
 *
 * Dropping is safe for the cache tables and no others: they are a read mirror of the
 * server, refetched whenever the Scan bottles screen opens with signal. The `outbox` is NOT dropped —
 * it holds field work that has not reached the server yet, and losing it would lose
 * the transfer someone recorded in a dead spot.
 */
// 3: sites moved off projects and onto clients, so cached_site lost project_id and
// name and gained client_id. `CREATE TABLE IF NOT EXISTS` is a silent no-op on a
// device already holding the old shape, so the bump is what actually rebuilds it —
// see the note in CLAUDE.md. The cache is a server mirror, so dropping is safe.
// 4: cached_cylinder gained gas_type_id and delivery_point, so a transfer back to
// stores can name a cage per gas (the API takes ids, not names) and an initialization
// knows which gases went into stores — both with no signal.
// 5: the per-batch mirror (cached_batch / cached_cylinder / cached_site) was replaced
// by one scan index of every live cylinder, held as a single JSON row, because the
// Scan bottles screen accepts bottles from any batch rather than one picked up front.
// The old tables are dropped here and not recreated.
// 6: each scan index batch gained `createdAt`, the floor of Bypass's date picker. A
// document cached before it would leave the picker with no floor.
const CACHE_SCHEMA_VERSION = 6;

const DROP_STALE_CACHE = `
DROP TABLE IF EXISTS cached_batch;
DROP TABLE IF EXISTS cached_cylinder;
DROP TABLE IF EXISTS cached_site;
DROP TABLE IF EXISTS cached_driver;
DROP TABLE IF EXISTS cached_scan_index;
`;

const SCHEMA = `
PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS outbox (
  -- The row id IS the request's clientRequestId, minted at enqueue and never
  -- regenerated. A flush that times out and retries replays the same key, so the
  -- server returns the transfer it already created instead of making a second one.
  id              TEXT PRIMARY KEY,
  kind            TEXT NOT NULL,
  path            TEXT NOT NULL,
  payload         TEXT NOT NULL,
  label           TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending',
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  last_error      TEXT,
  result          TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS outbox_pending ON outbox (status, next_attempt_at);

-- The scan index: every live cylinder with its batch, project, client and site, as
-- one JSON document (GET /scan-index). One row, id = 1, replaced wholesale — the
-- scanner only ever reads the whole thing into memory, so columns would buy nothing
-- but a migration every time the shape changes. A shape change still needs
-- CACHE_SCHEMA_VERSION bumped, so a stale document is dropped rather than misread.
CREATE TABLE IF NOT EXISTS cached_scan_index (
  id        INTEGER PRIMARY KEY CHECK (id = 1),
  payload   TEXT NOT NULL,
  cached_at INTEGER NOT NULL
);

-- The driver profiles, for the sign-off picker with no signal. A NEW table, so
-- CREATE TABLE IF NOT EXISTS does create it on a device that has never had it; a
-- later change to its columns needs CACHE_SCHEMA_VERSION bumped like the others.
CREATE TABLE IF NOT EXISTS cached_driver (
  id        TEXT PRIMARY KEY,
  full_name TEXT NOT NULL,
  email     TEXT NOT NULL,
  phone     TEXT NOT NULL
);
`;

interface OutboxRow {
  id: string;
  kind: string;
  path: string;
  payload: string;
  label: string;
  status: string;
  attempts: number;
  next_attempt_at: number;
  last_error: string | null;
  result: string | null;
  created_at: number;
  updated_at: number;
}

const toRecord = (r: OutboxRow): OutboxRecord => ({
  id: r.id,
  kind: r.kind as OutboxRecord['kind'],
  path: r.path,
  payload: r.payload,
  label: r.label,
  status: r.status as OutboxRecord['status'],
  attempts: r.attempts,
  nextAttemptAt: r.next_attempt_at,
  lastError: r.last_error,
  result: r.result,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export async function createSqliteStore(): Promise<Store> {
  const db = await SQLite.openDatabaseAsync('gct.db');

  // Migrate the cache tables before creating anything. `user_version` starts at 0 on
  // a fresh install, so a new device drops three tables that do not exist and then
  // creates them — harmless — while an upgraded one sheds its stale shape first.
  const row = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
  if ((row?.user_version ?? 0) < CACHE_SCHEMA_VERSION) {
    await db.execAsync(DROP_STALE_CACHE);
    await db.execAsync(`PRAGMA user_version = ${CACHE_SCHEMA_VERSION}`);
  }

  await db.execAsync(SCHEMA);

  return {
    async enqueue(rec) {
      const now = Date.now();
      const row: OutboxRecord = {
        ...rec,
        status: 'pending',
        attempts: 0,
        nextAttemptAt: 0,
        lastError: null,
        result: null,
        createdAt: now,
        updatedAt: now,
      };
      // INSERT OR IGNORE: re-enqueuing an id that is already queued must not reset
      // its attempt count or resurrect a settled row.
      await db.runAsync(
        `INSERT OR IGNORE INTO outbox
           (id, kind, path, payload, label, status, attempts, next_attempt_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'pending', 0, 0, ?, ?)`,
        [rec.id, rec.kind, rec.path, rec.payload, rec.label, now, now],
      );
      return row;
    },

    async dueOutbox(now) {
      const rows = await db.getAllAsync<OutboxRow>(
        `SELECT * FROM outbox
         WHERE status = 'pending' AND next_attempt_at <= ?
         ORDER BY created_at ASC`,
        [now],
      );
      return rows.map(toRecord);
    },

    async openOutbox() {
      const rows = await db.getAllAsync<OutboxRow>(
        `SELECT * FROM outbox WHERE status IN ('pending', 'rejected') ORDER BY created_at ASC`,
      );
      return rows.map(toRecord);
    },

    async getOutbox(id) {
      const row = await db.getFirstAsync<OutboxRow>('SELECT * FROM outbox WHERE id = ?', [id]);
      return row ? toRecord(row) : null;
    },

    async settleOutbox(id, status, result) {
      await db.runAsync(
        `UPDATE outbox SET status = ?, result = ?, last_error = NULL, updated_at = ? WHERE id = ?`,
        [status, result, Date.now(), id],
      );
    },

    async deferOutbox(id, nextAttemptAt, lastError) {
      await db.runAsync(
        `UPDATE outbox
         SET attempts = attempts + 1, next_attempt_at = ?, last_error = ?, updated_at = ?
         WHERE id = ?`,
        [nextAttemptAt, lastError, Date.now(), id],
      );
    },

    async retryOutbox(id) {
      // The WHERE clause carries the 'rejected' guard so the check and the write are
      // one statement — a drain that settles this row concurrently cannot slip in
      // between a read and an update.
      await db.runAsync(
        `UPDATE outbox
         SET status = 'pending', attempts = 0, next_attempt_at = 0,
             last_error = NULL, result = NULL, updated_at = ?
         WHERE id = ? AND status = 'rejected'`,
        [Date.now(), id],
      );
    },

    async discardOutbox(id) {
      await db.runAsync(`DELETE FROM outbox WHERE id = ? AND status = 'rejected'`, [id]);
    },

    async clearSettled() {
      await db.runAsync(`DELETE FROM outbox WHERE status = 'done'`);
    },

    async cacheScanIndex(index: ScanIndex) {
      await db.runAsync(
        'INSERT OR REPLACE INTO cached_scan_index (id, payload, cached_at) VALUES (1, ?, ?)',
        [JSON.stringify(index), Date.now()],
      );
    },

    async getScanIndex() {
      const row = await db.getFirstAsync<{ payload: string }>(
        'SELECT payload FROM cached_scan_index WHERE id = 1',
      );
      if (!row) return null;
      try {
        return JSON.parse(row.payload) as ScanIndex;
      } catch {
        // A corrupt mirror is no mirror: the screen refetches when it has signal.
        return null;
      }
    },

    async cacheDrivers(rows: CachedDriver[]) {
      await db.withTransactionAsync(async () => {
        await db.runAsync('DELETE FROM cached_driver');
        for (const d of rows) {
          await db.runAsync(
            'INSERT OR REPLACE INTO cached_driver (id, full_name, email, phone) VALUES (?, ?, ?, ?)',
            [d.id, d.fullName, d.email, d.phone],
          );
        }
      });
    },

    async getCachedDrivers() {
      const rows = await db.getAllAsync<{
        id: string;
        full_name: string;
        email: string;
        phone: string;
      }>('SELECT * FROM cached_driver ORDER BY full_name ASC');
      return rows.map((r) => ({
        id: r.id,
        fullName: r.full_name,
        email: r.email,
        phone: r.phone,
      }));
    },
  };
}
