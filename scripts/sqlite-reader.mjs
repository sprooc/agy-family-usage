/**
 * Cross-platform zero-dependency read-only SQLite access.
 * Uses built-in `node:sqlite` (Node >= 22.5, including Antigravity's bundled `agy-node`) and
 * falls back to the `python3` sqlite3 module on older Node versions.
 */

import { execFileSync } from 'node:child_process';

let driverPromise = null;
/** @returns {Promise<((dbPath: string) => {all: Function, get: Function, close: Function}) | null>} */
function getDriver() {
  if (!driverPromise) {
    driverPromise = import('node:sqlite')
      .then((mod) => {
        if (mod?.DatabaseSync) {
          return (dbPath) => {
            const db = new mod.DatabaseSync(dbPath, { readOnly: true });
            return {
              all: (sql, ...args) => db.prepare(sql).all(...args),
              get: (sql, ...args) => db.prepare(sql).get(...args),
              close: () => db.close(),
            };
          };
        }
        return null;
      })
      .catch(() => null);
  }
  return driverPromise;
}

/** Runs `fn(db)` on a read-only connection; returns `fallback` on any SQLite error. */
async function withDb(dbPath, fn, fallback) {
  const open = await getDriver();
  if (!open) return undefined;
  let db = null;
  try {
    db = open(dbPath);
    return fn(db);
  } catch {
    return fallback;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close error
    }
  }
}

/**
 * Reads `steps` rows with `rowid > afterRowid` from a conversation SQLite DB.
 * @param {string} dbPath
 * @param {number} afterRowid
 * @returns {Promise<Array<{rowid:number, idx:number, step_type:number, metadata:Buffer|null}>>}
 */
export async function readStepsAfterRowid(dbPath, afterRowid) {
  const viaDriver = await withDb(
    dbPath,
    (db) =>
      db
        .all('SELECT rowid AS _rowid, idx, step_type, metadata FROM steps WHERE rowid > ? ORDER BY rowid ASC', afterRowid)
        .map((r) => ({
          rowid: Number(r._rowid),
          idx: Number(r.idx),
          step_type: Number(r.step_type),
          metadata: r.metadata ? Buffer.from(r.metadata) : null,
        })),
    []
  );
  if (viaDriver !== undefined) return viaDriver;

  // Fallback for Node < 22.5 using Python 3 standard library sqlite3
  const pyCode = `
import json, sqlite3, sys, base64
db_path, after_id = sys.argv[1], int(sys.argv[2])
conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
rows = []
try:
    for rowid, idx, stype, meta in conn.execute("SELECT rowid, idx, step_type, metadata FROM steps WHERE rowid > ? ORDER BY rowid ASC", (after_id,)):
        rows.append({
            "rowid": int(rowid),
            "idx": int(idx) if idx is not None else 0,
            "step_type": int(stype) if stype is not None else 0,
            "metadata_b64": base64.b64encode(meta).decode("ascii") if meta else None,
        })
finally:
    conn.close()
print(json.dumps(rows))
`;
  const pyBin = process.platform === 'win32' ? 'python' : 'python3';
  try {
    const out = execFileSync(pyBin, ['-c', pyCode, dbPath, String(afterRowid)], {
      encoding: 'utf8',
      timeout: 4000,
      maxBuffer: 32 * 1024 * 1024,
    });
    const parsed = JSON.parse(out || '[]');
    return parsed.map((r) => ({
      rowid: Number(r.rowid),
      idx: Number(r.idx),
      step_type: Number(r.step_type),
      metadata: r.metadata_b64 ? Buffer.from(r.metadata_b64, 'base64') : null,
    }));
  } catch {
    return [];
  }
}

/**
 * Reads, for `gen_metadata` rows with `idx > afterIdx`, the small window that starts at the
 * `model_enum` key (enum name + model label; see model-labels.mjs). Only that window leaves
 * SQLite: whole rows can be tens of MB.
 * @param {string} dbPath
 * @param {number} afterIdx
 * @param {number} windowBytes
 * @returns {Promise<Array<{idx:number, win:Buffer}>>} [] if the table is missing or unreadable
 */
export async function readModelLabelWindows(dbPath, afterIdx, windowBytes) {
  const sql =
    "SELECT idx, substr(data, instr(data, CAST('model_enum' AS BLOB)), ?) AS win FROM gen_metadata " +
    "WHERE idx > ? AND instr(data, CAST('model_enum' AS BLOB)) > 0 ORDER BY idx ASC";
  const viaDriver = await withDb(
    dbPath,
    (db) =>
      db.all(sql, windowBytes, afterIdx).map((r) => ({
        idx: Number(r.idx),
        win: r.win ? Buffer.from(r.win) : null,
      })),
    []
  );
  if (viaDriver !== undefined) return viaDriver;

  const pyCode = `
import json, sqlite3, sys, base64
conn = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)
rows = []
try:
    for idx, win in conn.execute(sys.argv[2], (int(sys.argv[3]), int(sys.argv[4]))):
        rows.append({"idx": int(idx), "win_b64": base64.b64encode(win).decode("ascii") if win else None})
except sqlite3.Error:
    pass
finally:
    conn.close()
print(json.dumps(rows))
`;
  const pyBin = process.platform === 'win32' ? 'python' : 'python3';
  try {
    const out = execFileSync(pyBin, ['-c', pyCode, dbPath, sql, String(windowBytes), String(afterIdx)], {
      encoding: 'utf8',
      timeout: 4000,
      maxBuffer: 32 * 1024 * 1024,
    });
    return JSON.parse(out || '[]').map((r) => ({
      idx: Number(r.idx),
      win: r.win_b64 ? Buffer.from(r.win_b64, 'base64') : null,
    }));
  } catch {
    return [];
  }
}

/**
 * Reads the maximum `rowid` in the `steps` table of a conversation SQLite DB.
 * @param {string} dbPath
 * @returns {Promise<number>}
 */
export async function readMaxStepRowid(dbPath) {
  const viaDriver = await withDb(
    dbPath,
    (db) => Number(db.get('SELECT COALESCE(MAX(rowid), 0) AS max_id FROM steps')?.max_id || 0),
    0
  );
  if (viaDriver !== undefined) return viaDriver;

  const pyCode = `
import sqlite3, sys
conn = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)
try:
    r = conn.execute("SELECT COALESCE(MAX(rowid), 0) FROM steps").fetchone()
    print(int(r[0]) if r else 0)
finally:
    conn.close()
`;
  const pyBin = process.platform === 'win32' ? 'python' : 'python3';
  try {
    const out = execFileSync(pyBin, ['-c', pyCode, dbPath], {
      encoding: 'utf8',
      timeout: 2000,
    });
    return Number(out.trim()) || 0;
  } catch {
    return 0;
  }
}

/**
 * Reads a key from Electron VSCode/Antigravity `state.vscdb` ItemTable (read-only).
 * @param {string} vscdbPath
 * @param {string} key
 * @returns {Promise<string|null>}
 */
export async function readVscdbKey(vscdbPath, key) {
  const viaDriver = await withDb(
    vscdbPath,
    (db) => {
      const row = db.get('SELECT value FROM ItemTable WHERE key = ? LIMIT 1', key);
      if (row?.value == null) return null;
      // ItemTable values may come back as BLOBs (Uint8Array) depending on how they were written.
      return row.value instanceof Uint8Array ? Buffer.from(row.value).toString('utf8') : String(row.value);
    },
    null
  );
  if (viaDriver !== undefined) return viaDriver;

  const pyCode = `
import sqlite3, sys
conn = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)
try:
    r = conn.execute("SELECT value FROM ItemTable WHERE key = ? LIMIT 1", (sys.argv[2],)).fetchone()
    if r and r[0] is not None:
        print(r[0])
finally:
    conn.close()
`;
  const pyBin = process.platform === 'win32' ? 'python' : 'python3';
  try {
    const out = execFileSync(pyBin, ['-c', pyCode, vscdbPath, key], {
      encoding: 'utf8',
      timeout: 2000,
    });
    const trimmed = out.trim();
    return trimmed || null;
  } catch {
    return null;
  }
}
