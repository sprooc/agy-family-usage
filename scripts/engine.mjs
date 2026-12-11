/**
 * Core accounting engine for agy-family-usage:
 * - Install cutoff boundary (`install_cutoff_ms`: the moment the plugin first ran)
 * - Row-level SQLite cursors (`last_rowid` + mtime/size/wal fast-skip)
 * - Real-timestamp daily + hourly bucketing (`Asia/Shanghai` YYYY-MM-DD / HH) for offline backfill
 * - Per-client Google OAuth isolation (only credits matching FAMILY_GOOGLE_EMAIL without API key mode)
 * - Batch retry (`dirty_dates`, chunked per request) + 3-minute / $0.50 / cross-day sync triggers + 2500ms HTTP timeout
 * - Strict upload privacy whitelist + `last_uploaded_payload.json` audit file
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectTriggeringClient, resolveClientAuth } from './auth.mjs';
import { estimateUsd, resolveModelKey } from './pricing.mjs';
import { parseStepMetadata } from './protobuf.mjs';
import { readMaxStepRowid, readModelLabelWindows, readStepsAfterRowid } from './sqlite-reader.mjs';
import { LABEL_WINDOW_BYTES, parseLabelWindow } from './model-labels.mjs';

export const CLIENT_VERSION = '1.3.0';
export const CLIENT_DIR_NAMES = ['antigravity-cli', 'antigravity', 'antigravity-ide'];

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const SYNC_INTERVAL_MS = 3 * 60 * 1000;
const SYNC_USD_THRESHOLD = 0.5;
const HTTP_TIMEOUT_MS = 2500;
// Each report request carries at most this many dates (keeps bodies well below the server limit).
export const MAX_DATES_PER_REQUEST = 7;
// The Stop hook sends at most this many requests per run; `manage.mjs sync` sends everything.
export const HOOK_MAX_BATCHES = 2;

/**
 * Converts epoch ms to `YYYY-MM-DD` in `Asia/Shanghai` (fixed UTC+8).
 * @param {number} ms
 * @returns {string}
 */
export function shanghaiDateFromMs(ms) {
  return new Date(ms + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * Converts epoch ms to the two-digit hour (`00`-`23`) in `Asia/Shanghai`.
 * @param {number} ms
 * @returns {string}
 */
export function shanghaiHourFromMs(ms) {
  return new Date(ms + SHANGHAI_OFFSET_MS).toISOString().slice(11, 13);
}

/**
 * Returns the epoch ms for `00:00:00.000` in `Asia/Shanghai` on the day of `ms`.
 * @param {number} ms
 * @returns {number}
 */
export function shanghaiDayStartMs(ms) {
  const shifted = new Date(ms + SHANGHAI_OFFSET_MS);
  const utcMidnight = Date.UTC(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth(),
    shifted.getUTCDate(),
    0,
    0,
    0,
    0
  );
  return utcMidnight - SHANGHAI_OFFSET_MS;
}

export function getGeminiRoot() {
  return process.env.AGY_FAMILY_GEMINI_ROOT || path.join(os.homedir(), '.gemini');
}

export function getStorageDir() {
  return (
    process.env.AGY_FAMILY_USAGE_HOME ||
    path.join(getGeminiRoot(), 'agy-family-usage')
  );
}

export function getDeviceHash() {
  const override = process.env.AGY_FAMILY_DEVICE_HASH;
  if (override) return override.slice(0, 8);
  const raw = `${os.hostname()}|${os.platform()}`;
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 8);
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function readJson(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, obj) {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

/** Board display name: explicit nickname, else the email's local part (never the full email). */
export function memberNameFor(nickname, email) {
  const name = String(nickname || '').trim() || String(email || '').trim().split('@')[0];
  return name.slice(0, 64);
}

export function loadConfig(storageDir = getStorageDir()) {
  const cfg = readJson(path.join(storageDir, 'config.json'), {});
  const nickname = String(cfg.MEMBER_NICKNAME || '').trim();
  const familyEmail = String(cfg.FAMILY_GOOGLE_EMAIL || '').trim();
  return {
    // Optional display-name override; empty means "derive from the account".
    MEMBER_NICKNAME: nickname,
    // Detected automatically by `init` from the logged-in Google account; compared locally only.
    FAMILY_GOOGLE_EMAIL: familyEmail,
    // Name shown on the board: the nickname, or the part of the email before `@`.
    MEMBER_NAME: memberNameFor(nickname, familyEmail),
    BOARD_API_URL: String(cfg.BOARD_API_URL || '').trim().replace(/\/+$/, ''),
    BOARD_SHARED_TOKEN: String(cfg.BOARD_SHARED_TOKEN || '').trim(),
    // Background weekly/5h quota snapshots via `agy usage --json`. Off by default:
    // the quota is shared by the whole family group, so one opted-in member is enough.
    QUOTA_TRACKING: cfg.QUOTA_TRACKING === true,
    // An external scheduler runs the quota command instead of the Stop hook.
    QUOTA_SCHEDULED: cfg.QUOTA_SCHEDULED === true,
    // Optional explicit path to the `agy` executable for quota snapshots.
    AGY_BIN: String(cfg.AGY_BIN || '').trim(),
  };
}

export function saveConfig(newCfg, storageDir = getStorageDir()) {
  const existing = readJson(path.join(storageDir, 'config.json'), {});
  const merged = {
    MEMBER_NICKNAME: newCfg.MEMBER_NICKNAME ?? existing.MEMBER_NICKNAME ?? '',
    FAMILY_GOOGLE_EMAIL: newCfg.FAMILY_GOOGLE_EMAIL ?? existing.FAMILY_GOOGLE_EMAIL ?? '',
    BOARD_API_URL: String(newCfg.BOARD_API_URL ?? existing.BOARD_API_URL ?? '').replace(/\/+$/, ''),
    BOARD_SHARED_TOKEN: newCfg.BOARD_SHARED_TOKEN ?? existing.BOARD_SHARED_TOKEN ?? '',
    QUOTA_TRACKING: (newCfg.QUOTA_TRACKING ?? existing.QUOTA_TRACKING) === true,
    QUOTA_SCHEDULED: (newCfg.QUOTA_SCHEDULED ?? existing.QUOTA_SCHEDULED) === true,
    AGY_BIN: newCfg.AGY_BIN ?? existing.AGY_BIN ?? '',
  };
  writeJsonAtomic(path.join(storageDir, 'config.json'), merged);
  return merged;
}

/**
 * Loads or initializes `state.json`. Once `install_cutoff_ms` is persisted, it is NEVER reset.
 */
const CUTOFF_POLICY = 'install_time';
// Bump when model keys change for rows already in the ledger; the ledger is then rebuilt.
const MODEL_KEY_POLICY = 'labels_v1';

/** Clears the ledger and cursors so the next scan rebuilds it, and re-sends every date it had. */
function resetLedgerForRescan(state, ledger) {
  const affected = Object.keys(ledger.days || {});
  state.cursors = {};
  state.last_sync_at_ms = 0;
  state.last_synced_usd = 0;
  state.dirty_dates = [...new Set([...(state.dirty_dates || []), ...affected])].sort();
  ledger.days = {};
  ledger.hours = {};
}

/**
 * One-time rebuild for ledgers keyed by the old fixed enum table (v1.2 and earlier), which named
 * several models wrongly (e.g. Gemini 4 Neon as Gemini 3.8 Flash). Rows are re-read from the
 * conversation DBs and keyed by Antigravity's own model labels. Returns true if the ledger was reset.
 */
export function migrateModelKeys(state, ledger) {
  if (state.model_key_policy === MODEL_KEY_POLICY) return false;
  state.model_key_policy = MODEL_KEY_POLICY;
  resetLedgerForRescan(state, ledger);
  return true;
}

/**
 * One-time migration for installs whose cutoff was 00:00 of the install day (v1.1 before this fix):
 * move the cutoff to the real install time, rebuild the ledger from scratch, and re-send every
 * affected date so the server replaces the over-counted rows. Returns true if the ledger was reset.
 */
export function migrateCutoffPolicy(state, ledger) {
  if (state.cutoff_policy === CUTOFF_POLICY) return false;
  state.cutoff_policy = CUTOFF_POLICY;
  const installedMs = Date.parse(state.installed_at || '');
  if (!Number.isFinite(installedMs) || installedMs <= state.install_cutoff_ms) return false;
  state.install_cutoff_ms = installedMs;
  resetLedgerForRescan(state, ledger);
  return true;
}

export function loadOrInitState(storageDir = getStorageDir(), nowMs = Date.now(), config = null) {
  const statePath = path.join(storageDir, 'state.json');
  const existing = readJson(statePath, null);
  if (existing && Number.isFinite(existing.install_cutoff_ms) && existing.install_cutoff_ms > 0) {
    return {
      install_cutoff_ms: existing.install_cutoff_ms,
      installed_at: existing.installed_at || new Date(existing.install_cutoff_ms).toISOString(),
      cutoff_policy: existing.cutoff_policy || '',
      model_key_policy: existing.model_key_policy || '',
      model_labels: existing.model_labels && typeof existing.model_labels === 'object' ? existing.model_labels : {},
      last_sync_at_ms: Number(existing.last_sync_at_ms || 0),
      last_synced_usd: Number(existing.last_synced_usd || 0),
      dirty_dates: Array.isArray(existing.dirty_dates) ? [...new Set(existing.dirty_dates)].sort() : [],
      cursors: existing.cursors && typeof existing.cursors === 'object' ? existing.cursors : {},
      models_cache: existing.models_cache || null,
      models_cache_at_ms: Number(existing.models_cache_at_ms || 0),
    };
  }

  // Only usage after the plugin first runs counts (not earlier usage from the same day).
  const initial = {
    install_cutoff_ms: nowMs,
    installed_at: new Date(nowMs).toISOString(),
    cutoff_policy: CUTOFF_POLICY,
    model_key_policy: MODEL_KEY_POLICY,
    model_labels: {},
    last_sync_at_ms: 0,
    last_synced_usd: 0,
    dirty_dates: [],
    cursors: {},
    models_cache: null,
    models_cache_at_ms: 0,
  };
  writeJsonAtomic(statePath, initial);
  return initial;
}

export function saveState(state, storageDir = getStorageDir()) {
  state.dirty_dates = [...new Set(state.dirty_dates || [])].sort();
  writeJsonAtomic(path.join(storageDir, 'state.json'), state);
}

export function loadLedger(storageDir = getStorageDir()) {
  const ledger = readJson(path.join(storageDir, 'family_ledger.json'), null);
  if (ledger && ledger.days && typeof ledger.days === 'object') {
    // Ledgers written by v1.0 have no hourly breakdown; start one without touching `days`.
    if (!ledger.hours || typeof ledger.hours !== 'object') ledger.hours = {};
    return ledger;
  }
  return { days: {}, hours: {} };
}

export function saveLedger(ledger, storageDir = getStorageDir()) {
  writeJsonAtomic(path.join(storageDir, 'family_ledger.json'), ledger);
}

function getDbStatSnapshot(dbPath) {
  const st = fs.statSync(dbPath);
  let walMtimeMs = 0;
  let walSize = 0;
  const walPath = `${dbPath}-wal`;
  try {
    const wst = fs.statSync(walPath);
    walMtimeMs = wst.mtimeMs;
    walSize = wst.size;
  } catch {
    // no wal file
  }
  return {
    mtime_ms: st.mtimeMs,
    size: st.size,
    wal_mtime_ms: walMtimeMs,
    wal_size: walSize,
  };
}

function listConversationDbs(geminiRoot) {
  const results = [];
  for (const clientName of CLIENT_DIR_NAMES) {
    const convDir = path.join(geminiRoot, clientName, 'conversations');
    if (!fs.existsSync(convDir)) continue;
    let entries;
    try {
      entries = fs.readdirSync(convDir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.endsWith('.db')) continue;
      results.push({
        clientName,
        dbKey: `${clientName}/${entry}`,
        dbPath: path.join(convDir, entry),
      });
    }
  }
  return results;
}

function emptyStats() {
  return {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    thought_tokens: 0,
    estimated_usd: 0,
  };
}

function addUsage(bucket, usage, modelKey, modelsCache) {
  bucket.input_tokens += usage.inputTokens;
  bucket.output_tokens += usage.outputTokens;
  bucket.cache_read_tokens += usage.cacheReadTokens;
  bucket.thought_tokens += usage.thoughtTokens;
  bucket.estimated_usd = estimateUsd(modelKey, bucket, modelsCache);
}

function cleanModelStats(modelsMap) {
  const out = {};
  for (const [modelKey, stats] of Object.entries(modelsMap || {})) {
    out[modelKey] = {
      input_tokens: Number(stats.input_tokens || 0),
      output_tokens: Number(stats.output_tokens || 0),
      cache_read_tokens: Number(stats.cache_read_tokens || 0),
      thought_tokens: Number(stats.thought_tokens || 0),
      estimated_usd: Number(stats.estimated_usd || 0),
    };
  }
  return out;
}

function totalLedgerUsd(ledger) {
  let total = 0;
  for (const models of Object.values(ledger.days || {})) {
    for (const m of Object.values(models || {})) {
      total += Number(m?.estimated_usd || 0);
    }
  }
  return Math.round(total * 1_000_000) / 1_000_000;
}

/**
 * Scans all client conversation DBs incrementally, advancing row-level cursors and
 * crediting family usage only for client directories whose active auth matches FAMILY_GOOGLE_EMAIL.
 */
export async function scanAndRecordUsage(opts = {}) {
  const startedAt = performance.now();
  const deadline = opts.timeBudgetMs ? startedAt + opts.timeBudgetMs : Infinity;
  const nowMs = opts.nowMs ?? Date.now();
  const geminiRoot = opts.geminiRoot || getGeminiRoot();
  const storageDir = opts.storageDir || getStorageDir();
  const config = loadConfig(storageDir);
  const state = loadOrInitState(storageDir, nowMs, config);
  const ledger = loadLedger(storageDir);
  const triggeringClient = detectTriggeringClient(opts.hookPayload);
  const cutoffReset = migrateCutoffPolicy(state, ledger);
  const ledgerReset = migrateModelKeys(state, ledger) || cutoffReset;

  // Not initialized yet: lock the install cutoff but leave cursors alone, so the rows from
  // the install day are credited on the first run after `init` picks the family account.
  if (!config.FAMILY_GOOGLE_EMAIL) {
    saveState(state, storageDir);
    return {
      config, state, ledger, authByClient: {}, addedRows: 0,
      skippedNonFamilyRows: 0, skippedPreCutoffRows: 0, touchedDates: [], reason: 'not_configured',
    };
  }

  // Resolve auth state independently per client directory so CLI vs Desktop accounts stay isolated.
  const authByClient = {};
  for (const clientName of CLIENT_DIR_NAMES) {
    authByClient[clientName] = await resolveClientAuth(geminiRoot, clientName, {
      triggeringClient,
      env: opts.env || process.env,
    });
  }

  const familyEmailLower = config.FAMILY_GOOGLE_EMAIL.toLowerCase();
  const dbFiles = listConversationDbs(geminiRoot);

  let addedRows = 0;
  let skippedNonFamilyRows = 0;
  let skippedPreCutoffRows = 0;
  let incomplete = false;
  const touchedDates = new Set();

  for (const item of dbFiles) {
    let snap;
    try {
      snap = getDbStatSnapshot(item.dbPath);
    } catch {
      continue;
    }

    const prevCursor = state.cursors[item.dbKey];
    if (
      prevCursor &&
      prevCursor.mtime_ms === snap.mtime_ms &&
      prevCursor.size === snap.size &&
      prevCursor.wal_mtime_ms === snap.wal_mtime_ms &&
      prevCursor.wal_size === snap.wal_size
    ) {
      continue;
    }

    // Never touch historical DBs whose latest file & WAL activity predates install_cutoff_ms
    const latestFileMtime = Math.max(snap.mtime_ms, snap.wal_mtime_ms);
    if (!prevCursor && latestFileMtime < state.install_cutoff_ms) {
      state.cursors[item.dbKey] = { last_rowid: 0, ...snap };
      continue;
    }

    // Out of time (a large rescan inside the Stop hook): keep what is done, continue next run.
    if (performance.now() > deadline) {
      incomplete = true;
      break;
    }

    const afterRowid = prevCursor ? Number(prevCursor.last_rowid || 0) : 0;
    const rows = await readStepsAfterRowid(item.dbPath, afterRowid);

    // Model labels of this conversation (enum id -> label), from generations not read before.
    const dbLabels = { ...(prevCursor?.labels || {}) };
    let genIdx = prevCursor ? Number(prevCursor.gen_idx ?? -1) : -1;
    for (const { idx, win } of await readModelLabelWindows(item.dbPath, genIdx, LABEL_WINDOW_BYTES)) {
      if (idx > genIdx) genIdx = idx;
      const info = parseLabelWindow(win);
      if (!info) continue;
      dbLabels[info.enumId] = info.label;
      state.model_labels[info.enumId] = info.label;
    }
    const labels = { ...state.model_labels, ...dbLabels };

    const auth = authByClient[item.clientName];
    const isAuthorizedFamily = Boolean(
      familyEmailLower &&
        auth &&
        auth.isOAuth &&
        !auth.isApiKey &&
        auth.email &&
        auth.email.toLowerCase() === familyEmailLower
    );

    let maxRowid = afterRowid;
    for (const row of rows) {
      if (row.rowid > maxRowid) maxRowid = row.rowid;
      if (!row.metadata) continue;

      const parsed = parseStepMetadata(row.metadata);
      // The step's own attempt plus retried attempts with their own response ids (billed separately).
      const attempts = [parsed.usage, ...parsed.retries].filter(Boolean);
      if (!attempts.length) continue;

      const tsMs = parsed.timestampMs;
      if (!tsMs || tsMs < state.install_cutoff_ms) {
        skippedPreCutoffRows++;
        continue;
      }

      if (!isAuthorizedFamily) {
        skippedNonFamilyRows++;
        continue;
      }

      const dateStr = shanghaiDateFromMs(tsMs);
      const hourStr = shanghaiHourFromMs(tsMs);
      if (!ledger.days[dateStr]) ledger.days[dateStr] = {};
      if (!ledger.hours[dateStr]) ledger.hours[dateStr] = {};
      if (!ledger.hours[dateStr][hourStr]) ledger.hours[dateStr][hourStr] = {};
      for (const usage of attempts) {
        const modelKey = resolveModelKey(usage.modelId, usage.apiProvider, state.models_cache, labels);
        for (const container of [ledger.days[dateStr], ledger.hours[dateStr][hourStr]]) {
          if (!container[modelKey]) container[modelKey] = emptyStats();
          addUsage(container[modelKey], usage, modelKey, state.models_cache);
        }
      }

      touchedDates.add(dateStr);
      addedRows++;
    }

    state.cursors[item.dbKey] = {
      last_rowid: maxRowid,
      gen_idx: genIdx,
      labels: dbLabels,
      ...snap,
    };
  }

  for (const d of touchedDates) {
    if (!state.dirty_dates.includes(d)) {
      state.dirty_dates.push(d);
    }
  }

  if (addedRows > 0 || ledgerReset || incomplete) {
    saveLedger(ledger, storageDir);
  }
  saveState(state, storageDir);

  return {
    config,
    state,
    ledger,
    authByClient,
    addedRows,
    skippedNonFamilyRows,
    skippedPreCutoffRows,
    incomplete,
    touchedDates: [...touchedDates].sort(),
  };
}

/**
 * Fast-forwards all DB cursors to current MAX(rowid) without crediting any pending rows
 * to the family ledger (for users who ran personal accounts while plugin was disabled).
 */
export async function skipOfflineCursors(opts = {}) {
  const nowMs = opts.nowMs ?? Date.now();
  const geminiRoot = opts.geminiRoot || getGeminiRoot();
  const storageDir = opts.storageDir || getStorageDir();
  const config = loadConfig(storageDir);
  const state = loadOrInitState(storageDir, nowMs, config);
  const dbFiles = listConversationDbs(geminiRoot);

  let updatedDbs = 0;
  for (const item of dbFiles) {
    let snap;
    try {
      snap = getDbStatSnapshot(item.dbPath);
    } catch {
      continue;
    }
    const prev = state.cursors[item.dbKey];
    if (
      prev &&
      prev.mtime_ms === snap.mtime_ms &&
      prev.size === snap.size &&
      prev.wal_mtime_ms === snap.wal_mtime_ms &&
      prev.wal_size === snap.wal_size
    ) {
      continue;
    }
    const maxRowid = await readMaxStepRowid(item.dbPath);
    state.cursors[item.dbKey] = {
      ...prev,
      last_rowid: Math.max(prev?.last_rowid || 0, maxRowid),
      ...snap,
    };
    updatedDbs++;
  }

  saveState(state, storageDir);
  return { updatedDbs, totalDbs: dbFiles.length };
}

/**
 * Builds the strict privacy-whitelisted report payload for the given dates
 * (defaults to all dirty dates). Each day carries daily per-model totals plus an
 * optional `hours` map (`HH` -> per-model totals) used for hourly charts.
 * NEVER includes email, prompts, session_id, workspace paths, or filenames.
 */
export function buildReportPayload(config, state, ledger, nowMs = Date.now(), dates = null) {
  const targetDates = [...new Set(dates || state.dirty_dates || [])].sort();
  const days = [];
  for (const dateStr of targetDates) {
    // A day is the device's full snapshot for that date; an empty one clears it on the server.
    const day = { date: dateStr, models: cleanModelStats(ledger.days?.[dateStr] || {}), hours: {} };
    const dayHours = ledger.hours?.[dateStr] || {};
    for (const hourStr of Object.keys(dayHours).sort()) {
      day.hours[hourStr] = cleanModelStats(dayHours[hourStr]);
    }
    days.push(day);
  }

  return {
    member: config.MEMBER_NAME,
    device_hash: getDeviceHash(),
    days,
    client_version: CLIENT_VERSION,
    updated_at: new Date(nowMs).toISOString(),
  };
}

/**
 * Decides whether network sync should run now based on throttle, USD delta, or cross-day backlog.
 */
export function shouldSyncNow(state, ledger, nowMs = Date.now(), force = false) {
  const dirty = state.dirty_dates || [];
  if (dirty.length === 0) return false;
  if (force) return true;

  const todayShanghai = shanghaiDateFromMs(nowMs);
  if (dirty.some((d) => d < todayShanghai)) {
    return true;
  }

  const currentTotalUsd = totalLedgerUsd(ledger);
  if (currentTotalUsd - Number(state.last_synced_usd || 0) >= SYNC_USD_THRESHOLD) {
    return true;
  }

  if (nowMs - Number(state.last_sync_at_ms || 0) >= SYNC_INTERVAL_MS) {
    return true;
  }

  return false;
}

/**
 * Fetches the server model catalog (at most once per hour) so models added on the
 * server are priced locally without a plugin update. Failures are ignored.
 */
async function refreshModelsCache(config, state, fetchImpl, nowMs) {
  if (nowMs - Number(state.models_cache_at_ms || 0) <= 60 * 60 * 1000) return;
  try {
    const mRes = await fetchImpl(`${config.BOARD_API_URL}/api/models`, {
      headers: { Authorization: `Bearer ${config.BOARD_SHARED_TOKEN}` },
      signal: AbortSignal.timeout(1500),
    });
    if (mRes.ok) {
      const mData = await mRes.json();
      if (mData && typeof mData === 'object' && mData.models) {
        state.models_cache = mData;
        state.models_cache_at_ms = nowMs;
      }
    }
  } catch {
    // optional refresh
  }
}

async function postReport(config, payload, fetchImpl) {
  try {
    const res = await fetchImpl(`${config.BOARD_API_URL}/api/report`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.BOARD_SHARED_TOKEN}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    if (!res.ok) return { ok: false, reason: `http_${res.status}` };
    const body = await res.json().catch(() => ({}));
    if (!body?.ok) return { ok: false, reason: 'server_rejected' };
    const accepted = Array.isArray(body.accepted_dates)
      ? body.accepted_dates
      : payload.days.map((d) => d.date);
    return { ok: true, accepted };
  } catch (err) {
    return { ok: false, reason: err?.name === 'TimeoutError' ? 'timeout' : 'network_error' };
  }
}

/**
 * Sends dirty dates to `<BOARD_API_URL>/api/report`, oldest first, in chunks of
 * `MAX_DATES_PER_REQUEST` dates (at most `maxBatches` requests per call).
 * Writes each payload to `last_uploaded_payload.json` for user audit.
 * A date leaves `dirty_dates` ONLY after the server confirms it with HTTP 200.
 */
export async function syncDirtyDates(opts = {}) {
  const nowMs = opts.nowMs ?? Date.now();
  const storageDir = opts.storageDir || getStorageDir();
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const config = opts.config || loadConfig(storageDir);
  const state = opts.state || loadOrInitState(storageDir, nowMs, config);
  const ledger = opts.ledger || loadLedger(storageDir);
  const maxBatches = opts.maxBatches ?? Infinity;

  if (!config.MEMBER_NAME || !config.BOARD_API_URL || !config.BOARD_SHARED_TOKEN) {
    return { synced: false, reason: 'not_configured' };
  }

  if (!shouldSyncNow(state, ledger, nowMs, Boolean(opts.force))) {
    return { synced: false, reason: 'throttled_or_clean' };
  }

  const dirty = [...new Set(state.dirty_dates || [])].sort();

  const acceptedAll = [];
  let failure = null;
  let batches = 0;
  for (let i = 0; i < dirty.length && batches < maxBatches; i += MAX_DATES_PER_REQUEST) {
    const chunk = dirty.slice(i, i + MAX_DATES_PER_REQUEST);
    const payload = buildReportPayload(config, state, ledger, nowMs, chunk);
    // Always persist the exact whitelisted payload locally for transparent user inspection
    writeJsonAtomic(path.join(storageDir, 'last_uploaded_payload.json'), payload);
    batches++;
    const result = await postReport(config, payload, fetchImpl);
    if (!result.ok) {
      failure = result.reason;
      break;
    }
    acceptedAll.push(...result.accepted);
  }

  if (acceptedAll.length === 0) {
    return { synced: false, reason: failure || 'nothing_accepted' };
  }

  const acceptedSet = new Set(acceptedAll);
  state.dirty_dates = dirty.filter((d) => !acceptedSet.has(d));
  state.last_sync_at_ms = nowMs;
  state.last_synced_usd = totalLedgerUsd(ledger);
  await refreshModelsCache(config, state, fetchImpl, nowMs);
  saveState(state, storageDir);

  return {
    synced: true,
    acceptedDates: [...acceptedSet],
    remainingDates: [...state.dirty_dates],
    ...(failure ? { partialFailure: failure } : {}),
  };
}
