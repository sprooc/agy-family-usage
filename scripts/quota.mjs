/**
 * Weekly / 5-hour quota snapshots for the family account.
 *
 * Source: the official read-only CLI command `agy usage --json` (no model turn, no
 * tokens spent). It returns quota groups such as "Gemini Models" or
 * "Claude and GPT models", each with buckets like:
 *   { "window": "weekly", "remaining_fraction": 0.97, "reset_time": "2026-11-20T12:27:39Z" }
 *
 * Account isolation: `agy` is run with `--log-file <tmp>`; the CLI logs
 * `applyAuthResult: email=<addr>` for the account it actually used (keyring or
 * file storage). The snapshot is uploaded only when that email matches
 * FAMILY_GOOGLE_EMAIL. The email is compared locally and never uploaded.
 *
 * The Stop hook never waits for this: it only spawns a detached collector process,
 * throttled to once per QUOTA_INTERVAL_MS.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveClientAuth } from './auth.mjs';
import {
  CLIENT_VERSION,
  getDeviceHash,
  getGeminiRoot,
  getStorageDir,
  loadConfig,
} from './engine.mjs';

export const QUOTA_INTERVAL_MS = 30 * 60 * 1000;
const AGY_TIMEOUT_MS = 60 * 1000;
const NOT_FOUND_BACKOFF_MS = 6 * 60 * 60 * 1000;
const HTTP_TIMEOUT_MS = 5000;
const CHILD_ENV_FLAG = 'AGY_FAMILY_QUOTA_CHILD';

// The CLI entry that runs `collect-quota`: scripts/cli.mjs from source. In the release bundle
// (bin/agy-family-usage.mjs) every module is inlined into one file, so that file is the CLI itself.
const SELF_PATH = fileURLToPath(import.meta.url);
const CLI_ENTRY = path.basename(SELF_PATH) === 'quota.mjs' ? path.join(path.dirname(SELF_PATH), 'cli.mjs') : SELF_PATH;

function quotaStatePath(storageDir) {
  return path.join(storageDir, 'quota_state.json');
}

export function loadQuotaState(storageDir = getStorageDir()) {
  try {
    return JSON.parse(fs.readFileSync(quotaStatePath(storageDir), 'utf8')) || {};
  } catch {
    return {};
  }
}

function saveQuotaState(storageDir, patch) {
  const next = { ...loadQuotaState(storageDir), ...patch };
  fs.mkdirSync(storageDir, { recursive: true });
  const tmp = `${quotaStatePath(storageDir)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, quotaStatePath(storageDir));
  return next;
}

function hasApiKeyEnv(env) {
  return Boolean(
    (env.GEMINI_API_KEY && env.GEMINI_API_KEY.trim()) ||
      (env.GOOGLE_API_KEY && env.GOOGLE_API_KEY.trim())
  );
}

function toFraction(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.min(1, Math.max(0, n));
}

function sanitizeText(value, maxLen) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f]/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function normalizeBucket(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const window = sanitizeText(raw.window ?? raw.windowType ?? '', 16).toLowerCase();
  if (!/^[a-z0-9_-]{1,16}$/.test(window)) return null;
  const resetRaw = raw.reset_time ?? raw.resetTime ?? null;
  const resetMs = resetRaw ? Date.parse(resetRaw) : NaN;
  const reset_time = Number.isFinite(resetMs) ? new Date(resetMs).toISOString() : null;
  let remaining = toFraction(raw.remaining_fraction ?? raw.remainingFraction);
  if (remaining === null) {
    // proto3 JSON omits zero values: an exhausted bucket still has a reset time,
    // while a disabled bucket (e.g. "5h: disabled") has neither.
    if (!reset_time) return null;
    remaining = 0;
  }
  return { window, remaining_fraction: remaining, reset_time };
}

/**
 * Finds quota groups anywhere inside the CLI JSON output and normalizes them.
 * Accepts both `agy usage --json` and `agy --print /usage --output-format json` shapes.
 * @returns {Array<{name:string, buckets:Array<{window:string, remaining_fraction:number, reset_time:string|null}>}>}
 */
export function parseQuotaOutput(root) {
  const seen = new Set();
  const found = [];
  const visit = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 8 || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node.groups) && node.groups.some((g) => Array.isArray(g?.buckets))) {
      for (const g of node.groups) {
        if (!Array.isArray(g?.buckets)) continue;
        const name = sanitizeText(g.name || g.id || '', 64);
        const buckets = g.buckets.map(normalizeBucket).filter(Boolean).slice(0, 8);
        if (name && buckets.length > 0) found.push({ name, buckets });
      }
      return;
    }
    for (const value of Object.values(node)) visit(value, depth + 1);
  };
  visit(root, 0);
  return found.slice(0, 12);
}

/**
 * Parses CLI stdout that may contain one JSON document or NDJSON lines.
 */
export function parseCliJson(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    // NDJSON / stream-json: keep the last line that parses and contains quota groups
  }
  let best = null;
  for (const line of text.split(/\r?\n/)) {
    try {
      const obj = JSON.parse(line);
      if (parseQuotaOutput(obj).length > 0) best = obj;
    } catch {
      // ignore non-JSON lines
    }
  }
  return best;
}

/**
 * Returns the last account email the CLI authenticated with, from its log text.
 */
export function extractAuthEmailFromLog(logText) {
  const matches = [...String(logText || '').matchAll(/applyAuthResult: email=([^\s,]+)/g)];
  return matches.length ? matches[matches.length - 1][1].trim() : null;
}

function resolveAgyCommand(config, env) {
  const bin = env.AGY_FAMILY_AGY_BIN || config.AGY_BIN || 'agy';
  if (/\.(mjs|cjs|js)$/i.test(bin)) {
    return { command: process.execPath, prefix: [bin], shell: false };
  }
  // npm-style `.cmd` shims on Windows need a shell; native executables do not.
  const shell = process.platform === 'win32' && !/\.exe$/i.test(bin);
  return { command: bin, prefix: [], shell };
}

function runProcess(command, args, { env, shell, timeoutMs }) {
  return new Promise((resolve) => {
    let stdout = '';
    let settled = false;
    let child;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    try {
      child = spawn(command, args, {
        env,
        shell,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch (err) {
      resolve({ code: -1, stdout: '', error: err?.code || 'spawn_failed' });
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish({ code: -1, stdout, error: 'timeout' });
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      if (stdout.length < 2_000_000) stdout += chunk;
    });
    child.on('error', (err) => finish({ code: -1, stdout, error: err?.code || 'spawn_failed' }));
    child.on('close', (code) => finish({ code, stdout, error: null }));
  });
}

/**
 * Runs `agy usage --json` (falling back to the `/usage` slash command in print mode)
 * and returns parsed quota groups plus the account email the CLI logged.
 */
export async function queryAgyQuota(opts = {}) {
  const env = { ...(opts.env || process.env), [CHILD_ENV_FLAG]: '1' };
  const config = opts.config || loadConfig(opts.storageDir || getStorageDir());
  const { command, prefix, shell } = resolveAgyCommand(config, env);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-family-quota-'));
  const attempts = [
    ['usage', '--json'],
    ['--print', '/usage', '--output-format', 'json'],
  ];
  try {
    let lastError = 'no_quota_data';
    for (const [i, args] of attempts.entries()) {
      const logFile = path.join(tmpDir, `cli-${i}.log`);
      const res = await runProcess(command, [...prefix, '--log-file', logFile, ...args], {
        env,
        shell,
        timeoutMs: opts.timeoutMs ?? AGY_TIMEOUT_MS,
      });
      if (res.error === 'ENOENT') return { ok: false, reason: 'agy_not_found' };
      let logText = '';
      try {
        logText = fs.readFileSync(logFile, 'utf8');
      } catch {
        // no log written
      }
      const groups = parseQuotaOutput(parseCliJson(res.stdout));
      if (groups.length > 0) {
        return { ok: true, groups, authEmail: extractAuthEmailFromLog(logText) };
      }
      lastError = res.error || `exit_${res.code}`;
    }
    return { ok: false, reason: lastError };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Collects one quota snapshot and uploads it if it belongs to the family account.
 * Writes the exact uploaded JSON to `last_uploaded_quota.json` for audit.
 */
export async function collectAndReportQuota(opts = {}) {
  const nowMs = opts.nowMs ?? Date.now();
  const env = opts.env || process.env;
  const storageDir = opts.storageDir || getStorageDir();
  const geminiRoot = opts.geminiRoot || getGeminiRoot();
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const config = loadConfig(storageDir);
  const record = (patch) => saveQuotaState(storageDir, { last_attempt_ms: nowMs, ...patch });

  if (!config.MEMBER_NAME || !config.BOARD_API_URL || !config.BOARD_SHARED_TOKEN || !config.FAMILY_GOOGLE_EMAIL) {
    record({ last_result: 'not_configured' });
    return { ok: false, reason: 'not_configured' };
  }
  if (!config.QUOTA_TRACKING) return { ok: false, reason: 'disabled' };
  if (hasApiKeyEnv(env)) {
    record({ last_result: 'api_key_mode' });
    return { ok: false, reason: 'api_key_mode' };
  }

  const query = await (opts.queryImpl || queryAgyQuota)({ env, config, storageDir });
  if (!query.ok) {
    record({
      last_result: query.reason,
      ...(query.reason === 'agy_not_found' ? { backoff_until_ms: nowMs + NOT_FOUND_BACKOFF_MS } : {}),
    });
    return { ok: false, reason: query.reason };
  }

  // Prefer the account the CLI actually used; fall back to the stored token file.
  let accountEmail = query.authEmail;
  if (!accountEmail) {
    const auth = await resolveClientAuth(geminiRoot, 'antigravity-cli', { env });
    accountEmail = auth.isOAuth && !auth.isApiKey ? auth.email : null;
  }
  if (!accountEmail || accountEmail.toLowerCase() !== config.FAMILY_GOOGLE_EMAIL.toLowerCase()) {
    record({ last_result: 'non_family_account' });
    return { ok: false, reason: 'non_family_account' };
  }

  const payload = {
    member: config.MEMBER_NAME,
    device_hash: getDeviceHash(),
    collected_at: new Date(nowMs).toISOString(),
    groups: query.groups,
    client_version: CLIENT_VERSION,
  };
  fs.writeFileSync(
    path.join(storageDir, 'last_uploaded_quota.json'),
    JSON.stringify(payload, null, 2) + '\n',
    { mode: 0o600 }
  );

  try {
    const res = await fetchImpl(`${config.BOARD_API_URL}/api/quota`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.BOARD_SHARED_TOKEN}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    if (!res.ok) {
      record({ last_result: `http_${res.status}` });
      return { ok: false, reason: `http_${res.status}` };
    }
  } catch (err) {
    const reason = err?.name === 'TimeoutError' ? 'timeout' : 'network_error';
    record({ last_result: reason });
    return { ok: false, reason };
  }

  record({ last_result: 'ok', last_success_ms: nowMs });
  return { ok: true, payload };
}

/**
 * Called from the Stop hook: spawns a detached quota collector when due.
 * Returns immediately; never waits for the CLI or the network.
 */
export function maybeSpawnQuotaCollector(opts = {}) {
  const nowMs = opts.nowMs ?? Date.now();
  const env = opts.env || process.env;
  const storageDir = opts.storageDir || getStorageDir();
  if (env[CHILD_ENV_FLAG]) return false;
  const config = loadConfig(storageDir);
  if (config.QUOTA_SCHEDULED) return false;
  if (!config.QUOTA_TRACKING || !config.MEMBER_NAME || !config.BOARD_API_URL || !config.BOARD_SHARED_TOKEN) return false;
  if (!config.FAMILY_GOOGLE_EMAIL || hasApiKeyEnv(env)) return false;

  const qs = loadQuotaState(storageDir);
  if (nowMs - Number(qs.last_attempt_ms || 0) < QUOTA_INTERVAL_MS) return false;
  if (nowMs < Number(qs.backoff_until_ms || 0)) return false;

  // Claim the slot before spawning so concurrent hooks don't start duplicates.
  saveQuotaState(storageDir, { last_attempt_ms: nowMs, last_result: 'spawned' });
  const child = spawn(process.execPath, [CLI_ENTRY, 'collect-quota'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...env, [CHILD_ENV_FLAG]: '1' },
  });
  child.unref();
  return true;
}

/** Entry for the detached collector process: never prints anything and always exits 0. */
export function runCollector() {
  return collectAndReportQuota()
    .catch(() => {})
    .finally(() => process.exit(0));
}
