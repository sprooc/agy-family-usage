/**
 * Cross-platform zero-dependency SQLite reader.
 * Uses built-in `node:sqlite` (Node >= 22.5) and falls back to `python3` sqlite3
 * when executed under older Node versions.
 */

import { execFileSync } from 'node:child_process';

let sqliteModPromise = null;
async function getNodeSqlite() {
  if (!sqliteModPromise) {
    sqliteModPromise = import('node:sqlite').catch(() => null);
  }
  return sqliteModPromise;
}

/**
 * Reads `steps` rows with `rowid > afterRowid` from a conversation SQLite DB.
 * @param {string} dbPath
 * @param {number} afterRowid
 * @returns {Promise<Array<{rowid:number, idx:number, step_type:number, metadata:Buffer|null}>>}
 */
export async function readStepsAfterRowid(dbPath, afterRowid) {
  const sqlite = await getNodeSqlite();
  if (sqlite?.DatabaseSync) {
    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const stmt = db.prepare(
        'SELECT rowid AS _rowid, idx, step_type, metadata FROM steps WHERE rowid > ? ORDER BY rowid ASC'
      );
      const rows = stmt.all(afterRowid);
      return rows.map((r) => ({
        rowid: Number(r._rowid),
        idx: Number(r.idx),
        step_type: Number(r.step_type),
        metadata: r.metadata ? Buffer.from(r.metadata) : null,
      }));
    } catch {
      return [];
    } finally {
      try {
        db.close();
      } catch {
        // ignore close error
      }
    }
  }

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
 * Reads the maximum `rowid` in the `steps` table of a conversation SQLite DB.
 * @param {string} dbPath
 * @returns {Promise<number>}
 */
export async function readMaxStepRowid(dbPath) {
  const sqlite = await getNodeSqlite();
  if (sqlite?.DatabaseSync) {
    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db.prepare('SELECT COALESCE(MAX(rowid), 0) AS max_id FROM steps').get();
      return Number(row?.max_id || 0);
    } catch {
      return 0;
    } finally {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  }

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
  const sqlite = await getNodeSqlite();
  if (sqlite?.DatabaseSync) {
    const db = new sqlite.DatabaseSync(vscdbPath, { readOnly: true });
    try {
      const row = db.prepare('SELECT value FROM ItemTable WHERE key = ? LIMIT 1').get(key);
      return row?.value != null ? String(row.value) : null;
    } catch {
      return null;
    } finally {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  }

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
