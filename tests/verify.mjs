#!/usr/bin/env node
/**
 * End-to-end verification suite for agy-family-usage & agy-family-usage-server.
 * Covers the 5 core scenarios plus hourly buckets, batched uploads, quota snapshots
 * (fake `agy` CLI), board series/time-of-day aggregation, Stop-hook contract,
 * privacy audit, and server-only model catalog hot-reloading.
 */

import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import {
  MAX_DATES_PER_REQUEST,
  buildReportPayload,
  loadConfig,
  loadLedger,
  loadOrInitState,
  saveConfig,
  scanAndRecordUsage,
  shanghaiDateFromMs,
  shanghaiDayStartMs,
  skipOfflineCursors,
  syncDirtyDates,
} from '../scripts/engine.mjs';
import {
  collectAndReportQuota,
  loadQuotaState,
  maybeSpawnQuotaCollector,
  parseQuotaOutput,
} from '../scripts/quota.mjs';
import { createConvDb, insertGenMetadata, insertStep, makeStepMetadataBlob, setOAuthUser } from './fixtures.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const SERVER_DIR = path.resolve(PLUGIN_ROOT, '..', 'agy-family-usage-server');
// Set AGY_FAMILY_PKG to a built release package (dist/agy-family-usage, see tools/build.mjs) to run
// init through its launcher and the Stop hook through its exact hooks.json command (bundle + collector).
const PKG_DIR = process.env.AGY_FAMILY_PKG ? path.resolve(process.env.AGY_FAMILY_PKG) : null;
/** [command, args, cwd] for a CLI subcommand: the release package, or the Node.js entry scripts. */
function cliCommand(subcommand, args = []) {
  if (PKG_DIR && subcommand === 'hook') {
    const hooks = JSON.parse(fs.readFileSync(path.join(PKG_DIR, 'hooks.json'), 'utf8'));
    return ['sh', ['-c', hooks['agy-family-usage'].Stop[0].command], PKG_DIR];
  }
  if (PKG_DIR) return ['sh', [path.join(PKG_DIR, 'bin', 'agy-family-usage'), subcommand, ...args]];
  const script = subcommand === 'hook' ? 'on-stop.mjs' : 'manage.mjs';
  return [process.execPath, [path.join(PLUGIN_ROOT, 'scripts', script), ...(subcommand === 'hook' ? [] : [subcommand]), ...args]];
}

// Fake `agy` CLI: logs the "active" account like the real CLI and prints
// `/usage` JSON in the `--print --output-format json` shape.
function writeFakeAgy(dir) {
  const file = path.join(dir, 'fake-agy.mjs');
  fs.writeFileSync(
    file,
    `import fs from 'node:fs';
const args = process.argv.slice(2);
const logIdx = args.indexOf('--log-file');
const email = process.env.FAKE_AGY_EMAIL || '';
if (logIdx >= 0) fs.writeFileSync(args[logIdx + 1], 'I1210 server_oauth.go:221] applyAuthResult: email=' + email + ', authMethod=consumer, quotaProject=\\n');
if (args.includes('usage')) { process.stderr.write('unsupported'); process.exit(2); }
const reset = new Date(Date.now() + 3 * 86400000).toISOString();
console.log(JSON.stringify({ status: 'SUCCESS', num_turns: 0, command: { data: { groups: [
  { name: 'Gemini Models', buckets: [
    { id: 'gemini-weekly', window: 'weekly', remaining_fraction: Number(process.env.FAKE_AGY_FRACTION || 0.8), reset_time: reset },
    { id: 'gemini-5h', window: '5h', remaining_fraction: 0.5, reset_time: reset } ] },
  { name: 'Claude and GPT models', buckets: [
    { id: '3p-weekly', window: 'weekly', reset_time: reset },
    { id: '3p-5h', window: '5h' } ] } ] } } }));
`
  );
  return file;
}

async function getFreePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function waitForServer(url) {
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`${url}/healthz`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Test server failed to start');
}

async function runTests() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-family-test-'));
  const geminiRoot = path.join(tmpRoot, 'gemini');
  const storageDir = path.join(geminiRoot, 'agy-family-usage');
  const serverDataDir = path.join(tmpRoot, 'server');
  fs.mkdirSync(serverDataDir, { recursive: true });

  const testPort = await getFreePort();
  const testToken = 'test-shared-secret-token-123';
  const catalogCopy = path.join(serverDataDir, 'models_catalog.json');
  fs.copyFileSync(path.join(SERVER_DIR, 'models_catalog.json'), catalogCopy);

  const serverProc = spawn(
    process.platform === 'win32' ? 'python' : 'python3',
    [path.join(SERVER_DIR, 'server.py')],
    {
      env: {
        ...process.env,
        BOARD_BIND_HOST: '127.0.0.1',
        BOARD_PORT: String(testPort),
        BOARD_DB_PATH: path.join(serverDataDir, 'board.db'),
        BOARD_MODELS_PATH: catalogCopy,
        BOARD_INDEX_PATH: path.join(SERVER_DIR, 'index.html'),
        BOARD_SHARED_TOKEN: testToken,
        BOARD_BASE_PATH: '/agy-board',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );

  const baseUrl = `http://127.0.0.1:${testPort}/agy-board`;
  try {
    await waitForServer(baseUrl);

    const nowMs = Date.now();
    const todayStart = shanghaiDayStartMs(nowMs);
    const todayStr = shanghaiDateFromMs(nowMs);
    const yesterdayMs = todayStart - 6 * 3600 * 1000; // yesterday 18:00 Shanghai
    const yesterdayStr = shanghaiDateFromMs(yesterdayMs);
    const twoDaysAgoMs = todayStart - 30 * 3600 * 1000; // 2 days ago

    // -------------------------------------------------------------------------
    // Scenario 1: Install Cutoff (pre-install records must be permanently skipped)
    // -------------------------------------------------------------------------
    console.log('Running Scenario 1: Install cutoff clipping...');
    saveConfig(
      {
        MEMBER_NICKNAME: 'Alice',
        FAMILY_GOOGLE_EMAIL: 'family.alice@gmail.com',
        BOARD_API_URL: baseUrl,
        BOARD_SHARED_TOKEN: testToken,
      },
      storageDir
    );
    // The cutoff is the exact moment the plugin first runs (not 00:00 of that day).
    const midDayDir = path.join(tmpRoot, 'mid-day-install');
    assert.equal(loadOrInitState(midDayDir, nowMs).install_cutoff_ms, nowMs, 'Cutoff = first run time');
    // Here the plugin first ran at 00:00 today, so earlier rows are skipped and later ones counted.
    const initialState = loadOrInitState(storageDir, todayStart);
    assert.equal(initialState.install_cutoff_ms, todayStart);

    setOAuthUser(geminiRoot, 'antigravity-cli', 'Family.Alice@gmail.com');
    const cliDbPath = path.join(geminiRoot, 'antigravity-cli', 'conversations', 'conv-1.db');
    const cliDb = createConvDb(cliDbPath);
    // Row 1: BEFORE install_cutoff_ms (must be skipped!)
    insertStep(
      cliDb,
      1,
      makeStepMetadataBlob({
        timestampMs: todayStart - 60_000,
        modelId: 1525,
        inputTokens: 99999,
        outputTokens: 9999,
      })
    );
    // Row 2: AFTER install_cutoff_ms (must be recorded!)
    insertStep(
      cliDb,
      2,
      makeStepMetadataBlob({
        timestampMs: todayStart + 60_000,
        modelId: 1525,
        inputTokens: 10000,
        outputTokens: 500,
        cacheReadTokens: 2000,
        thoughtTokens: 300,
      })
    );
    cliDb.close();

    const cleanEnv = { ...process.env };
    delete cleanEnv.GEMINI_API_KEY;
    delete cleanEnv.GOOGLE_API_KEY;

    let res = await scanAndRecordUsage({ geminiRoot, storageDir, nowMs, env: cleanEnv });
    assert.equal(res.addedRows, 1, 'Only post-cutoff row should be added');
    assert.equal(res.skippedPreCutoffRows, 1, 'Pre-cutoff row should be skipped');
    let ledger = loadLedger(storageDir);
    assert.equal(ledger.days[todayStr]['gemini-4-hydrogen'].input_tokens, 10000);
    assert.equal(ledger.days[yesterdayStr], undefined);
    // Re-init must NOT reset install_cutoff_ms
    const stateAgain = loadOrInitState(storageDir, nowMs + 86400_000);
    assert.equal(stateAgain.install_cutoff_ms, todayStart);

    // -------------------------------------------------------------------------
    // Scenario 2: Normal Family Account Accumulation
    // -------------------------------------------------------------------------
    console.log('Running Scenario 2: Normal family OAuth usage accumulation...');
    const cliDb2 = new DatabaseSync(cliDbPath);
    insertStep(
      cliDb2,
      3,
      makeStepMetadataBlob({
        timestampMs: todayStart + 120_000,
        modelId: 1532, // no label in this DB: static fallback, Gemini 4 Neon (High)
        inputTokens: 20000,
        outputTokens: 1000,
        cacheReadTokens: 5000,
        thoughtTokens: 200,
      })
    );
    cliDb2.close();

    res = await scanAndRecordUsage({ geminiRoot, storageDir, nowMs, env: cleanEnv });
    assert.equal(res.addedRows, 1);
    ledger = loadLedger(storageDir);
    assert.equal(ledger.days[todayStr]['gemini-4-neon'].input_tokens, 20000);
    assert.equal(res.state.cursors['antigravity-cli/conv-1.db'].last_rowid, 3);
    // Hourly bucket mirrors the row's real Shanghai hour (todayStart + 2min => hour 00)
    assert.equal(ledger.hours[todayStr]['00']['gemini-4-neon'].input_tokens, 20000);
    assert.equal(ledger.hours[todayStr]['00']['gemini-4-hydrogen'].input_tokens, 10000);

    // -------------------------------------------------------------------------
    // Scenario 3: Multi-Account Isolation (Personal Email, API Key, & skip-offline)
    // -------------------------------------------------------------------------
    console.log('Running Scenario 3: Multi-account isolation & GEMINI_API_KEY exclusion...');
    setOAuthUser(geminiRoot, 'antigravity-cli', 'personal.alice@gmail.com');
    const cliDb3 = new DatabaseSync(cliDbPath);
    insertStep(
      cliDb3,
      4,
      makeStepMetadataBlob({
        timestampMs: todayStart + 180_000,
        modelId: 1525,
        inputTokens: 50000,
        outputTokens: 2000,
      })
    );
    cliDb3.close();

    res = await scanAndRecordUsage({ geminiRoot, storageDir, nowMs, env: cleanEnv });
    assert.equal(res.addedRows, 0, 'Personal account usage must not enter family ledger');
    assert.equal(res.skippedNonFamilyRows, 1);
    assert.equal(res.state.cursors['antigravity-cli/conv-1.db'].last_rowid, 4, 'Cursor must still advance');

    // Switch back to family email, but enable GEMINI_API_KEY env var
    setOAuthUser(geminiRoot, 'antigravity-cli', 'family.alice@gmail.com');
    const cliDb4 = new DatabaseSync(cliDbPath);
    insertStep(
      cliDb4,
      5,
      makeStepMetadataBlob({
        timestampMs: todayStart + 240_000,
        modelId: 1525,
        inputTokens: 40000,
        outputTokens: 1500,
      })
    );
    cliDb4.close();

    res = await scanAndRecordUsage({
      geminiRoot,
      storageDir,
      nowMs,
      env: { ...cleanEnv, GEMINI_API_KEY: 'AIza-external-key' },
    });
    assert.equal(res.addedRows, 0, 'External GEMINI_API_KEY usage must not enter family ledger');
    assert.equal(res.state.cursors['antigravity-cli/conv-1.db'].last_rowid, 5);

    // Test skip-offline fast-forwarding
    const cliDb5 = new DatabaseSync(cliDbPath);
    insertStep(
      cliDb5,
      6,
      makeStepMetadataBlob({
        timestampMs: todayStart + 300_000,
        modelId: 1525,
        inputTokens: 77777,
        outputTokens: 777,
      })
    );
    cliDb5.close();
    const skipRes = await skipOfflineCursors({ geminiRoot, storageDir, nowMs });
    assert.equal(skipRes.updatedDbs, 1);
    res = await scanAndRecordUsage({ geminiRoot, storageDir, nowMs, env: cleanEnv });
    assert.equal(res.addedRows, 0, 'Skipped offline rows must not be credited');
    ledger = loadLedger(storageDir);
    assert.equal(ledger.days[todayStr]['gemini-4-hydrogen'].input_tokens, 10000);

    // -------------------------------------------------------------------------
    // Scenario 4: Offline Cross-Day Backfill + Retry + Privacy Whitelist
    // -------------------------------------------------------------------------
    console.log('Running Scenario 4: Offline cross-day backfill & retry & privacy...');
    // Create an isolated storage dir whose install_cutoff_ms was 2 days ago
    const storageDir2 = path.join(geminiRoot, 'agy-family-usage-backfill');
    saveConfig(
      {
        MEMBER_NICKNAME: 'Bob',
        FAMILY_GOOGLE_EMAIL: 'family.bob@gmail.com',
        BOARD_API_URL: baseUrl,
        BOARD_SHARED_TOKEN: testToken,
      },
      storageDir2
    );
    loadOrInitState(storageDir2, twoDaysAgoMs); // install_cutoff_ms = 2 days ago 00:00 Shanghai
    setOAuthUser(geminiRoot, 'antigravity', 'family.bob@gmail.com');
    const deskDbPath = path.join(geminiRoot, 'antigravity', 'conversations', 'desk-1.db');
    const deskDb = createConvDb(deskDbPath);
    insertStep(
      deskDb,
      1,
      makeStepMetadataBlob({
        timestampMs: yesterdayMs,
        modelId: 1402, // static fallback: Claude Opus 5.5 (High)
        inputTokens: 10000,
        outputTokens: 1000,
        cacheReadTokens: 0,
        thoughtTokens: 0,
        apiProvider: 26,
      })
    );
    insertStep(
      deskDb,
      2,
      makeStepMetadataBlob({
        timestampMs: todayStart + 3600_000,
        modelId: 1525, // gemini-4-hydrogen
        inputTokens: 5000,
        outputTokens: 400,
        cacheReadTokens: 1000,
        thoughtTokens: 100,
      })
    );
    deskDb.close();

    const backfillScan = await scanAndRecordUsage({
      geminiRoot,
      storageDir: storageDir2,
      nowMs,
      env: cleanEnv,
    });
    assert.equal(backfillScan.addedRows, 2);
    assert.deepEqual(backfillScan.state.dirty_dates.sort(), [yesterdayStr, todayStr].sort());

    const bfLedger = loadLedger(storageDir2);
    assert.equal(bfLedger.days[yesterdayStr]['claude-opus-5-5'].input_tokens, 10000);
    assert.equal(bfLedger.days[todayStr]['gemini-4-hydrogen'].input_tokens, 5000);

    // Simulate failed upload -> dirty_dates MUST remain intact
    const failedSync = await syncDirtyDates({
      storageDir: storageDir2,
      nowMs,
      fetchImpl: async () => ({ ok: false, status: 503 }),
    });
    assert.equal(failedSync.synced, false);
    assert.equal(loadOrInitState(storageDir2, nowMs).dirty_dates.length, 2);

    // Now sync to live test server -> batch sends both dates and clears dirty_dates
    const okSync = await syncDirtyDates({
      storageDir: storageDir2,
      nowMs,
    });
    assert.equal(okSync.synced, true);
    assert.deepEqual(okSync.acceptedDates.sort(), [yesterdayStr, todayStr].sort());
    assert.equal(loadOrInitState(storageDir2, nowMs).dirty_dates.length, 0);

    // Audit last_uploaded_payload.json strict privacy whitelist
    const uploadedRaw = fs.readFileSync(path.join(storageDir2, 'last_uploaded_payload.json'), 'utf8');
    const uploaded = JSON.parse(uploadedRaw);
    assert.deepEqual(
      Object.keys(uploaded).sort(),
      ['client_version', 'device_hash', 'days', 'member', 'updated_at'].sort()
    );
    assert.ok(!uploadedRaw.includes('family.bob@gmail.com'), 'Email must never appear in payload');
    assert.ok(!uploadedRaw.includes('desk-1'), 'Session/DB ID must never appear in payload');
    assert.equal(uploaded.days.length, 2);
    const uploadedToday = uploaded.days.find((d) => d.date === todayStr);
    assert.equal(uploadedToday.hours['01']['gemini-4-hydrogen'].input_tokens, 5000, 'Hourly breakdown uploaded');
    const uploadedYesterday = uploaded.days.find((d) => d.date === yesterdayStr);
    assert.equal(uploadedYesterday.hours['18']['claude-opus-5-5'].input_tokens, 10000);

    // -------------------------------------------------------------------------
    // Scenario 5: Dual-Device Merge + Idempotent UPSERT + Hot-Reload New Model
    // -------------------------------------------------------------------------
    console.log('Running Scenario 5: Dual-device merge, idempotency, & server-only model update...');
    const macPayload = {
      member: 'Carol',
      device_hash: 'mac11111',
      days: [
        {
          date: todayStr,
          models: {
            'gemini-4-hydrogen': {
              input_tokens: 100000,
              output_tokens: 5000,
              cache_read_tokens: 0,
              thought_tokens: 0,
              estimated_usd: 0.26,
            },
          },
        },
      ],
      client_version: '1.0.0',
      updated_at: new Date(nowMs).toISOString(),
    };
    const winPayload = {
      member: 'Carol',
      device_hash: 'win22222',
      days: [
        {
          date: todayStr,
          models: {
            'gemini-4-hydrogen': {
              input_tokens: 200000,
              output_tokens: 10000,
              cache_read_tokens: 0,
              thought_tokens: 0,
              estimated_usd: 0.52,
            },
            // Brand new unknown model ID reported by unmodified client plugin
            'model-1777': {
              input_tokens: 1000000,
              output_tokens: 0,
              cache_read_tokens: 0,
              thought_tokens: 0,
              estimated_usd: 1.25,
            },
          },
        },
      ],
      client_version: '1.0.0',
      updated_at: new Date(nowMs + 1000).toISOString(),
    };

    for (const p of [macPayload, macPayload, winPayload]) {
      const r = await fetch(`${baseUrl}/api/report`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${testToken}`,
        },
        body: JSON.stringify(p),
      });
      assert.equal(r.status, 200);
      const body = await r.json();
      assert.equal(body.ok, true);
    }

    let boardRes = await fetch(`${baseUrl}/api/board`, {
      headers: { Authorization: `Bearer ${testToken}` },
    });
    assert.equal(boardRes.status, 200);
    let board = await boardRes.json();
    const carol = board.today_ranking.find((m) => m.member === 'Carol');
    assert.ok(carol, 'Carol must appear in today ranking');
    assert.equal(carol.device_count, 2, 'Two distinct devices must merge');
    assert.equal(carol.input_tokens, 1_300_000, 'Repeated mac11111 report must be idempotent');
    assert.equal(carol.output_tokens, 15000);

    // Update server models_catalog.json ONLY (no client update!) to recognize model 1777
    const catalogJson = JSON.parse(fs.readFileSync(catalogCopy, 'utf8'));
    catalogJson.enum_aliases['1777'] = 'gemini-5-ultra';
    catalogJson.models['gemini-5-ultra'] = {
      display_name: 'Gemini 5 Ultra',
      provider: 'google',
      input: 4.0,
      output: 20.0,
      cache_read: 0.4,
      thought: 20.0,
    };
    fs.writeFileSync(catalogCopy, JSON.stringify(catalogJson, null, 2));
    // Ensure mtime differs on fast filesystems
    const futureTime = new Date(Date.now() + 2000);
    fs.utimesSync(catalogCopy, futureTime, futureTime);

    boardRes = await fetch(`${baseUrl}/api/board`, {
      headers: { Authorization: `Bearer ${testToken}` },
    });
    board = await boardRes.json();
    const carolUpdated = board.today_ranking.find((m) => m.member === 'Carol');
    const newModelEntry = carolUpdated.models.find((m) => m.model === 'gemini-5-ultra');
    assert.ok(newModelEntry, 'Server should resolve model-1777 to gemini-5-ultra without client update');
    assert.equal(newModelEntry.display_name, 'Gemini 5 Ultra');
    assert.equal(newModelEntry.estimated_usd, 4.0, 'Server should recalculate USD from updated catalog');

    // Unauthorized request must return 401
    const unauth = await fetch(`${baseUrl}/api/board`);
    assert.equal(unauth.status, 401);

    // Hourly series + time-of-day aggregation (Bob's backfill: yesterday 18:00, today 01:00)
    boardRes = await fetch(`${baseUrl}/api/board?range=7d&gran=1h`, {
      headers: { Authorization: `Bearer ${testToken}` },
    });
    board = await boardRes.json();
    assert.equal(board.gran, '1h');
    assert.equal(board.hour_of_day.Bob[18][1], 11000, 'Bob 18:00 tokens = 10000 in + 1000 out');
    assert.equal(board.hour_of_day.Bob[1][1], 6500, 'Bob 01:00 tokens = 5000+400+1000+100');
    const bobBucket = board.series.buckets.find((b) => b.t === todayStart + 3600_000);
    assert.ok(bobBucket && bobBucket.members.Bob, 'Bob appears in the 01:00 hourly bucket');
    // Models map to `agy usage` quota groups (server catalog), and buckets split member usage per group.
    assert.equal(board.model_groups['gemini-5-ultra'], 'Gemini Models', 'A server-only new model is grouped too');
    assert.equal(board.model_groups['claude-opus-5-5'], 'Claude and GPT models');
    assert.ok(board.quota_group_names.includes('Claude and GPT models'));
    for (const b of board.series.buckets) {
      for (const [m, pair] of Object.entries(b.members)) {
        const sum = Object.values(b.groups).reduce((a, g) => a + (g[m] ? g[m][1] : 0), 0);
        assert.equal(sum, pair[1], 'Per-group member tokens add up to the member total');
      }
    }
    boardRes = await fetch(`${baseUrl}/api/board?range=30d&gran=1h`, {
      headers: { Authorization: `Bearer ${testToken}` },
    });
    board = await boardRes.json();
    assert.equal(board.gran, '1d', '1h is not allowed for 30d; server falls back to 1d');
    const todayBucket = board.series.buckets.find((b) => b.t === todayStart);
    assert.ok(todayBucket.members.Carol, 'Daily series includes legacy day-only reports');

    // Custom range: only the chosen dates, reversed bounds are swapped, future end is clamped to today.
    const yesterday = shanghaiDateFromMs(todayStart - 86400_000);
    boardRes = await fetch(`${baseUrl}/api/board?from=${yesterday}&to=${yesterday}`, {
      headers: { Authorization: `Bearer ${testToken}` },
    });
    board = await boardRes.json();
    assert.equal(board.range, 'custom');
    assert.deepEqual([board.range_start, board.range_end, board.span_days, board.gran], [yesterday, yesterday, 1, '1h']);
    assert.equal(board.series.buckets.length, 24, 'One day of hourly buckets');
    boardRes = await fetch(`${baseUrl}/api/board?from=2099-01-01&to=${yesterday}`, {
      headers: { Authorization: `Bearer ${testToken}` },
    });
    board = await boardRes.json();
    assert.deepEqual([board.range_start, board.range_end], [yesterday, shanghaiDateFromMs(todayStart)], 'Swapped and clamped to today');

    // -------------------------------------------------------------------------
    // Scenario 6: Batched uploads (chunked per request, hook-limited batches)
    // -------------------------------------------------------------------------
    console.log('Running Scenario 6: Batched uploads...');
    const storageDir3 = path.join(geminiRoot, 'agy-family-usage-batch');
    saveConfig(
      { MEMBER_NICKNAME: 'Dan', FAMILY_GOOGLE_EMAIL: 'dan@gmail.com', BOARD_API_URL: baseUrl, BOARD_SHARED_TOKEN: testToken },
      storageDir3
    );
    const batchState = loadOrInitState(storageDir3, nowMs - 20 * 86400_000);
    const batchLedger = { days: {}, hours: {} };
    const batchDates = [];
    for (let i = 10; i >= 1; i--) {
      const d = shanghaiDateFromMs(todayStart - i * 86400_000);
      batchDates.push(d);
      const stats = { input_tokens: 100, output_tokens: 10, cache_read_tokens: 0, thought_tokens: 0, estimated_usd: 0.01 };
      batchLedger.days[d] = { 'gemini-3.8-flash': { ...stats } };
      batchLedger.hours[d] = { '09': { 'gemini-3.8-flash': { ...stats } } };
    }
    batchState.dirty_dates = [...batchDates];
    const posted = [];
    const recordingFetch = async (url, init) => {
      if (url.endsWith('/api/report')) posted.push(JSON.parse(init.body).days.map((d) => d.date));
      return fetch(url, init);
    };
    const limited = await syncDirtyDates({
      storageDir: storageDir3, nowMs, fetchImpl: recordingFetch,
      config: undefined, state: batchState, ledger: batchLedger, maxBatches: 1,
    });
    assert.equal(limited.synced, true);
    assert.equal(posted.length, 1);
    assert.equal(posted[0].length, MAX_DATES_PER_REQUEST);
    assert.deepEqual(limited.remainingDates, batchDates.slice(MAX_DATES_PER_REQUEST), 'Oldest dates are sent first');
    const rest = await syncDirtyDates({
      storageDir: storageDir3, nowMs, fetchImpl: recordingFetch, state: batchState, ledger: batchLedger,
    });
    assert.equal(rest.synced, true);
    assert.equal(batchState.dirty_dates.length, 0);
    assert.equal(posted.length, 2);

    // -------------------------------------------------------------------------
    // Scenario 7: Quota snapshots (account check via CLI log, upload, board line)
    // -------------------------------------------------------------------------
    console.log('Running Scenario 7: Quota snapshots via fake agy CLI...');
    const fakeAgy = writeFakeAgy(tmpRoot);
    // Parser: proto3-omitted fraction with reset time => 0; no fraction and no reset => disabled
    const parsed = parseQuotaOutput({ command: { data: { groups: [
      { name: 'G', buckets: [{ window: 'weekly', reset_time: '2030-01-01T00:00:00Z' }, { window: '5h' }] },
    ] } } });
    assert.deepEqual(parsed, [{ name: 'G', buckets: [{ window: 'weekly', remaining_fraction: 0, reset_time: '2030-01-01T00:00:00.000Z' }] }]);

    const quotaEnv = { ...cleanEnv, AGY_FAMILY_AGY_BIN: fakeAgy };
    // Off by default: no collection, no spawn, until config.json opts in.
    assert.equal(loadConfig(storageDir).QUOTA_TRACKING, false, 'Quota tracking defaults to off');
    let q = await collectAndReportQuota({ storageDir, geminiRoot, nowMs, env: quotaEnv });
    assert.equal(q.reason, 'disabled');
    assert.equal(maybeSpawnQuotaCollector({ storageDir, env: quotaEnv, nowMs }), false, 'No spawn while disabled');
    // Opt in by editing config.json directly (the documented way).
    const cfgPath = path.join(storageDir, 'config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfgPath, 'utf8')), QUOTA_TRACKING: true }));
    assert.equal(loadConfig(storageDir).QUOTA_TRACKING, true);
    saveConfig({ MEMBER_NICKNAME: 'Alice' }, storageDir);
    assert.equal(loadConfig(storageDir).QUOTA_TRACKING, true, 'saveConfig keeps the opt-in');
    // Token file says family, but the CLI actually authenticated a personal account => no upload
    setOAuthUser(geminiRoot, 'antigravity-cli', 'family.alice@gmail.com');
    q = await collectAndReportQuota({
      storageDir, geminiRoot, nowMs, env: { ...quotaEnv, FAKE_AGY_EMAIL: 'personal.alice@gmail.com' },
    });
    assert.equal(q.ok, false);
    assert.equal(q.reason, 'non_family_account');
    assert.ok(!fs.existsSync(path.join(storageDir, 'last_uploaded_quota.json')));

    q = await collectAndReportQuota({ storageDir, geminiRoot, nowMs, env: { ...quotaEnv, GEMINI_API_KEY: 'x' } });
    assert.equal(q.reason, 'api_key_mode');

    q = await collectAndReportQuota({
      storageDir, geminiRoot, nowMs, env: { ...quotaEnv, FAKE_AGY_EMAIL: 'Family.Alice@gmail.com' },
    });
    assert.equal(q.ok, true, `quota upload failed: ${q.reason}`);
    const quotaRaw = fs.readFileSync(path.join(storageDir, 'last_uploaded_quota.json'), 'utf8');
    assert.ok(!quotaRaw.toLowerCase().includes('family.alice'), 'Email must never appear in quota payload');
    assert.deepEqual(
      Object.keys(JSON.parse(quotaRaw)).sort(),
      ['client_version', 'collected_at', 'device_hash', 'groups', 'member']
    );

    boardRes = await fetch(`${baseUrl}/api/board?range=today&gran=1h`, {
      headers: { Authorization: `Bearer ${testToken}` },
    });
    board = await boardRes.json();
    const aliceQuota = board.quota.current.find((m) => m.member === 'Alice');
    assert.ok(aliceQuota, 'Alice quota snapshot visible on board');
    const gem = aliceQuota.groups.find((g) => g.name === 'Gemini Models');
    assert.equal(gem.buckets.find((b) => b.window === 'weekly').remaining_fraction, 0.8);
    const claude = aliceQuota.groups.find((g) => g.name === 'Claude and GPT models');
    assert.equal(claude.buckets.length, 1, 'Disabled 5h bucket is dropped');
    assert.equal(claude.buckets[0].remaining_fraction, 0);
    const line = board.quota.series['Gemini Models'];
    const lastPoint = line[line.length - 1];
    assert.equal(lastPoint.avg, 0.8);
    assert.equal(lastPoint.n, 1);

    // Background spawn: throttled, detached, and ends with an uploaded snapshot
    const spawnEnv = {
      ...quotaEnv,
      FAKE_AGY_EMAIL: 'family.alice@gmail.com',
      FAKE_AGY_FRACTION: '0.6',
      AGY_FAMILY_GEMINI_ROOT: geminiRoot,
      AGY_FAMILY_USAGE_HOME: storageDir,
    };
    const spawnAt = nowMs + 30 * 60_000;
    assert.equal(maybeSpawnQuotaCollector({ storageDir, env: spawnEnv, nowMs: spawnAt - 1 }), false, '30-minute hook cooldown');
    saveConfig({ QUOTA_SCHEDULED: true }, storageDir);
    saveConfig({ MEMBER_NICKNAME: 'Alice' }, storageDir);
    assert.equal(maybeSpawnQuotaCollector({ storageDir, env: spawnEnv, nowMs: spawnAt }), false, 'Scheduler mode suppresses the hook collector');
    saveConfig({ QUOTA_SCHEDULED: false }, storageDir);
    assert.equal(maybeSpawnQuotaCollector({ storageDir, env: { ...spawnEnv, AGY_FAMILY_QUOTA_CHILD: '1' }, nowMs: spawnAt }), false, 'Never spawns from inside a collector');
    assert.equal(maybeSpawnQuotaCollector({ storageDir, env: spawnEnv, nowMs: spawnAt }), true);
    assert.equal(maybeSpawnQuotaCollector({ storageDir, env: spawnEnv, nowMs: spawnAt + 60_000 }), false, 'Throttled');
    let spawnedResult = '';
    for (let i = 0; i < 100 && spawnedResult !== 'ok'; i++) {
      await new Promise((r) => setTimeout(r, 100));
      spawnedResult = loadQuotaState(storageDir).last_result;
    }
    assert.equal(spawnedResult, 'ok', 'Detached collector uploaded a snapshot');
    saveConfig({ QUOTA_SCHEDULED: true }, storageDir);
    const [quotaCmd, quotaArgs, quotaCwd] = cliCommand('quota');
    const scheduled = await promisify(execFile)(quotaCmd, quotaArgs, {
      cwd: quotaCwd, env: spawnEnv, timeout: 10_000,
    });
    assert.match(scheduled.stdout, /Uploaded quota snapshot:/, 'Scheduler can upload without a Stop hook');
    saveConfig({ QUOTA_SCHEDULED: false }, storageDir);

    // -------------------------------------------------------------------------
    // Scenario 8: `init` detects the logged-in account (no nickname / email flags)
    // -------------------------------------------------------------------------
    console.log('Running Scenario 8: init auto-detects the family account...');
    // Before init, a scan locks the cutoff but must not advance cursors (rows get credited later).
    const preInitDir = path.join(tmpRoot, 'pre-init-storage');
    const preInit = await scanAndRecordUsage({ geminiRoot, storageDir: preInitDir, nowMs, env: cleanEnv });
    assert.equal(preInit.reason, 'not_configured');
    assert.equal(preInit.addedRows, 0);
    assert.deepEqual(loadOrInitState(preInitDir, nowMs).cursors, {}, 'No cursor advance before init');

    const initRoot = path.join(tmpRoot, 'gemini-init');
    const initHome = path.join(tmpRoot, 'init-storage');
    const fakeHome = path.join(tmpRoot, 'fake-home');
    fs.mkdirSync(fakeHome, { recursive: true });
    const initEnv = {
      ...cleanEnv,
      HOME: fakeHome, USERPROFILE: fakeHome, XDG_CONFIG_HOME: fakeHome, APPDATA: fakeHome,
      AGY_FAMILY_GEMINI_ROOT: initRoot, AGY_FAMILY_USAGE_HOME: initHome,
    };
    const runInit = (...extra) => {
      try {
        const [cmd, cmdArgs] = cliCommand('init', ['--url', baseUrl, '--token', testToken, ...extra]);
        return { code: 0, out: execFileSync(cmd, cmdArgs, { env: initEnv, encoding: 'utf8', stdio: 'pipe' }) };
      } catch (e) {
        return { code: e.status, out: `${e.stdout}${e.stderr}` };
      }
    };
    fs.mkdirSync(initRoot, { recursive: true });
    let initRes = runInit();
    assert.notEqual(initRes.code, 0, 'init fails when nobody is logged in');
    assert.match(initRes.out, /No logged-in Google account/);

    setOAuthUser(initRoot, 'antigravity-cli', 'Erin.Family@gmail.com');
    initRes = runInit();
    assert.equal(initRes.code, 0, initRes.out);
    let initCfg = loadConfig(initHome);
    assert.equal(initCfg.FAMILY_GOOGLE_EMAIL, 'Erin.Family@gmail.com');
    assert.equal(initCfg.MEMBER_NAME, 'Erin.Family', 'Board name defaults to the email local part');
    assert.equal(initCfg.QUOTA_TRACKING, false);
    assert.ok(!('cutoff_mode' in JSON.parse(fs.readFileSync(path.join(initHome, 'config.json'), 'utf8'))));

    // Two different accounts (CLI vs Desktop): must pick one explicitly when not interactive.
    setOAuthUser(initRoot, 'antigravity', 'erin.personal@gmail.com');
    initRes = runInit();
    assert.notEqual(initRes.code, 0);
    assert.match(initRes.out, /--account/);
    initRes = runInit('--account', '1', '--name', 'Erin');
    assert.equal(initRes.code, 0, initRes.out);
    initCfg = loadConfig(initHome);
    assert.equal(initCfg.FAMILY_GOOGLE_EMAIL, 'Erin.Family@gmail.com');
    assert.equal(initCfg.MEMBER_NAME, 'Erin', '--name overrides the derived name');
    const payloadName = buildReportPayload(initCfg, loadOrInitState(initHome, nowMs), { days: {}, hours: {} }, nowMs);
    assert.equal(payloadName.member, 'Erin');
    assert.ok(!JSON.stringify(payloadName).toLowerCase().includes('gmail'), 'No email in the payload');

    // Board page script must parse (catches quoting mistakes in index.html).
    const html = fs.readFileSync(path.join(SERVER_DIR, 'index.html'), 'utf8');
    const script = html.slice(html.lastIndexOf('<script>') + 8, html.lastIndexOf('</script>'));
    assert.doesNotThrow(() => new Function(script), 'index.html script has a syntax error');

    // -------------------------------------------------------------------------
    // Scenario 9: Old day-start cutoff is migrated; server rows are replaced, not merged
    // -------------------------------------------------------------------------
    console.log('Running Scenario 9: Cutoff migration & server-side day replacement...');
    const migRoot = path.join(tmpRoot, 'gemini-mig');
    const migDir = path.join(tmpRoot, 'mig-storage');
    saveConfig({ FAMILY_GOOGLE_EMAIL: 'mia@gmail.com', BOARD_API_URL: baseUrl, BOARD_SHARED_TOKEN: testToken }, migDir);
    setOAuthUser(migRoot, 'antigravity-cli', 'mia@gmail.com');
    const installedAt = todayStart + Math.floor((nowMs - todayStart) / 2);
    const migYesterday = shanghaiDateFromMs(todayStart - 86400_000);
    const migToday = shanghaiDateFromMs(todayStart);
    const st = (inp) => ({ input_tokens: inp, output_tokens: 0, cache_read_tokens: 0, thought_tokens: 0, estimated_usd: inp / 1e6 });
    // What a v1.1 client with the old 00:00 cutoff had already recorded and uploaded.
    fs.writeFileSync(path.join(migDir, 'state.json'), JSON.stringify({
      install_cutoff_ms: todayStart - 86400_000, installed_at: new Date(installedAt).toISOString(),
      dirty_dates: [migYesterday, migToday], cursors: {},
    }));
    fs.writeFileSync(path.join(migDir, 'family_ledger.json'), JSON.stringify({
      days: { [migYesterday]: { 'gemini-4-hydrogen': st(5000) }, [migToday]: { 'gemini-4-hydrogen': st(7000) } },
      hours: { [migYesterday]: { '10': { 'gemini-4-hydrogen': st(5000) } }, [migToday]: { '00': { 'gemini-4-hydrogen': st(7000) } } },
    }));
    let migSync = await syncDirtyDates({ storageDir: migDir, nowMs, force: true });
    assert.equal(migSync.synced, true);
    const miaBoard = async (q) => (await (await fetch(`${baseUrl}/api/board?${q}`, { headers: { Authorization: `Bearer ${testToken}` } })).json())
      .range_ranking.find((r) => r.member === 'mia');
    assert.equal((await miaBoard('range=7d')).input_tokens, 12000, 'Over-counted rows are on the server');

    const migDb = createConvDb(path.join(migRoot, 'antigravity-cli', 'conversations', 'mig.db'));
    insertStep(migDb, 1, makeStepMetadataBlob({ timestampMs: installedAt - 60_000, modelId: 1525, inputTokens: 7000, outputTokens: 0 }));
    insertStep(migDb, 2, makeStepMetadataBlob({ timestampMs: installedAt + 1_000, modelId: 1525, inputTokens: 300, outputTokens: 0 }));
    migDb.close();
    const migScan = await scanAndRecordUsage({ geminiRoot: migRoot, storageDir: migDir, nowMs, env: cleanEnv });
    assert.equal(migScan.state.install_cutoff_ms, installedAt, 'Cutoff moved to the real install time');
    assert.equal(migScan.addedRows, 1, 'Only the post-install row is credited');
    assert.deepEqual(migScan.state.dirty_dates, [migYesterday, migToday], 'Affected dates are re-sent');
    migSync = await syncDirtyDates({ storageDir: migDir, nowMs, force: true });
    assert.equal(migSync.synced, true);
    const miaNow = await miaBoard('range=7d');
    assert.equal(miaNow.input_tokens, 300, 'Server rows replaced by the corrected snapshot');
    assert.equal(await miaBoard(`from=${migYesterday}&to=${migYesterday}`), undefined, 'Empty day clears the old rows');
    const migAgain = await scanAndRecordUsage({ geminiRoot: migRoot, storageDir: migDir, nowMs, env: cleanEnv });
    assert.equal(migAgain.addedRows, 0, 'Migration runs once');

    // -------------------------------------------------------------------------
    // Scenario 10: Model keys come from Antigravity's labels; old ledgers are re-keyed once
    // -------------------------------------------------------------------------
    console.log('Running Scenario 10: Model labels from gen_metadata & re-key migration...');
    const lblRoot = path.join(tmpRoot, 'gemini-labels');
    const lblDir = path.join(tmpRoot, 'labels-storage');
    saveConfig({ FAMILY_GOOGLE_EMAIL: 'nora@gmail.com', BOARD_API_URL: baseUrl, BOARD_SHARED_TOKEN: testToken }, lblDir);
    setOAuthUser(lblRoot, 'antigravity-cli', 'nora@gmail.com');
    const lblTs = Math.max(todayStart + 1000, nowMs - 60_000);
    const lblDate = shanghaiDateFromMs(lblTs);
    // A v1.2 state: right cutoff policy, but a ledger keyed by the old enum table.
    fs.writeFileSync(path.join(lblDir, 'state.json'), JSON.stringify({
      install_cutoff_ms: todayStart, installed_at: new Date(todayStart).toISOString(), cutoff_policy: 'install_time',
      dirty_dates: [], cursors: {},
    }));
    fs.writeFileSync(path.join(lblDir, 'family_ledger.json'), JSON.stringify({
      days: { [lblDate]: { 'gemini-3.8-flash': st(9999) } }, hours: { [lblDate]: { '00': { 'gemini-3.8-flash': st(9999) } } },
    }));
    const lblDbPath = path.join(lblRoot, 'antigravity-cli', 'conversations', 'labels.db');
    let lblDb = createConvDb(lblDbPath);
    insertGenMetadata(lblDb, 1, { enumId: 1535, label: 'Gemini 4 Neon (XHigh)', padding: 300_000 });
    insertGenMetadata(lblDb, 2, { enumId: 1533, label: 'Claude Sonnet 5.5 (Low)' }); // static table says Neon
    insertGenMetadata(lblDb, 3, { enumId: 1537, label: 'Orchestrator (Neon)' });
    const lblStep = (idx, modelId, inputTokens) =>
      insertStep(lblDb, idx, makeStepMetadataBlob({ timestampMs: lblTs, modelId, inputTokens, outputTokens: 0, thoughtTokens: 0 }));
    lblStep(1, 1535, 1000);
    lblStep(2, 1533, 2000);
    lblStep(3, 1537, 3000);
    lblStep(4, 1999, 4000); // no label, not in the static table
    lblDb.close();
    // Hook time budget used up: nothing is lost, the next run carries on.
    let lblScan = await scanAndRecordUsage({ geminiRoot: lblRoot, storageDir: lblDir, nowMs, env: cleanEnv, timeBudgetMs: 1e-6 });
    assert.equal(lblScan.incomplete, true);
    assert.equal(lblScan.addedRows, 0);
    lblScan = await scanAndRecordUsage({ geminiRoot: lblRoot, storageDir: lblDir, nowMs, env: cleanEnv });
    assert.equal(lblScan.incomplete, false);
    assert.equal(lblScan.addedRows, 4);
    let lblDay = loadLedger(lblDir).days[lblDate];
    assert.deepEqual(Object.keys(lblDay).sort(), ['claude-sonnet-5-5', 'gemini-4-neon', 'model-1999'], 'Old keys dropped, labels used');
    assert.equal(lblDay['gemini-4-neon'].input_tokens, 4000, 'Neon XHigh and Orchestrator (Neon) are Gemini 4 Neon');
    assert.equal(lblDay['claude-sonnet-5-5'].input_tokens, 2000, 'The label wins over the static enum table');
    assert.equal(lblDay['model-1999'].input_tokens, 4000);
    assert.equal(lblScan.state.model_key_policy, 'labels_v1');
    assert.ok(lblScan.state.dirty_dates.includes(lblDate), 'Re-keyed date is re-sent');
    assert.equal(lblScan.state.model_labels['1535'], 'Gemini 4 Neon (XHigh)');

    // Incremental: only new generations are read; labels seen earlier still apply.
    lblDb = new DatabaseSync(lblDbPath);
    insertGenMetadata(lblDb, 4, { enumId: 1540, label: 'Gemini 4 Carbon (High)' });
    lblStep(5, 1540, 500);
    lblStep(6, 1535, 50);
    // A retried attempt that repeats the primary (same response id) is not added; one with its own id is.
    insertStep(lblDb, 7, makeStepMetadataBlob({
      timestampMs: lblTs, modelId: 1540, inputTokens: 100, outputTokens: 0, thoughtTokens: 0, responseId: 'resp-a',
      retries: [{ responseId: 'resp-a' }, { responseId: 'resp-b', inputTokens: 30 }],
    }));
    lblDb.close();
    lblScan = await scanAndRecordUsage({ geminiRoot: lblRoot, storageDir: lblDir, nowMs, env: cleanEnv });
    assert.equal(lblScan.addedRows, 3, 'Migration runs once');
    assert.equal(lblScan.state.cursors['antigravity-cli/labels.db'].gen_idx, 4);
    lblDay = loadLedger(lblDir).days[lblDate];
    assert.equal(lblDay['gemini-4-carbon'].input_tokens, 630, 'Primary + distinct retry, mirror skipped');
    assert.equal(lblDay['gemini-4-neon'].input_tokens, 4050);

    // A conversation without its own label rows uses labels learned from the others.
    const lblDb2 = createConvDb(path.join(lblRoot, 'antigravity-cli', 'conversations', 'labels-2.db'));
    insertStep(lblDb2, 1, makeStepMetadataBlob({ timestampMs: lblTs, modelId: 1540, inputTokens: 70, outputTokens: 0, thoughtTokens: 0 }));
    lblDb2.close();
    await scanAndRecordUsage({ geminiRoot: lblRoot, storageDir: lblDir, nowMs, env: cleanEnv });
    assert.equal(loadLedger(lblDir).days[lblDate]['gemini-4-carbon'].input_tokens, 700);

    // Names that v1.2 clients reported for the wrong enums are re-read on the server; newer ones are not.
    const legacyRow = { input_tokens: 1000, output_tokens: 0, cache_read_tokens: 0, thought_tokens: 0, estimated_usd: 0 };
    for (const [member, client_version] of [['olaf', '1.2.0'], ['pia', '1.3.0']]) {
      const r = await fetch(`${baseUrl}/api/report`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${testToken}` },
        body: JSON.stringify({
          member, device_hash: `${member}0001`, client_version, updated_at: new Date(nowMs).toISOString(),
          days: [{ date: todayStr, models: { 'gemini-3.1-flash-lite': legacyRow, 'gemini-3.8-flash': legacyRow } }],
        }),
      });
      assert.equal(r.status, 200);
    }
    const legacyBoard = await (await fetch(`${baseUrl}/api/board?range=today`, { headers: { Authorization: `Bearer ${testToken}` } })).json();
    const modelsOf = (m) => legacyBoard.today_ranking.find((r) => r.member === m).models.map((x) => x.model).sort();
    assert.deepEqual(modelsOf('olaf'), ['gemini-4-carbon', 'gemini-4-neon'], 'v1.2 names mapped to the real models');
    assert.deepEqual(modelsOf('pia'), ['gemini-3.1-flash-lite', 'gemini-3.8-flash'], 'v1.3 names kept');

    // -------------------------------------------------------------------------
    // Bonus: Verify Stop Hook script contract (exit 0 + stdout `{}`)
    // -------------------------------------------------------------------------
    console.log(`Running Stop hook contract verification${PKG_DIR ? ' (release package)' : ''}...`);
    // A fresh family row must be read (SQLite driver of the runtime under test) and credited by the hook,
    // and a due quota snapshot must be collected by the detached collector it spawns.
    const hookRowTs = Math.max(todayStart + 1000, nowMs - 1000);
    const ledgerBefore = loadLedger(storageDir).days[todayStr]?.['gemini-4-hydrogen']?.input_tokens || 0;
    const hookDb = new DatabaseSync(cliDbPath);
    insertStep(hookDb, 100, makeStepMetadataBlob({ timestampMs: hookRowTs, modelId: 1525, inputTokens: 4321, outputTokens: 10 }));
    hookDb.close();
    const quotaStatePath = path.join(storageDir, 'quota_state.json');
    fs.writeFileSync(quotaStatePath, JSON.stringify({ last_attempt_ms: 0, last_result: 'reset-for-hook-test' }));
    const [hookCmd, hookArgs, hookCwd] = cliCommand('hook');
    const hookOut = execFileSync(hookCmd, hookArgs, {
      cwd: hookCwd,
      input: JSON.stringify({
        conversationId: 'test-conv',
        transcriptPath: path.join(geminiRoot, 'antigravity-cli', 'brain', 'test', 'transcript.jsonl'),
        hookEventName: 'Stop',
      }),
      env: {
        ...cleanEnv,
        AGY_FAMILY_GEMINI_ROOT: geminiRoot,
        AGY_FAMILY_USAGE_HOME: storageDir,
        AGY_FAMILY_AGY_BIN: path.join(tmpRoot, 'fake-agy.mjs'),
        FAKE_AGY_EMAIL: 'family.alice@gmail.com',
      },
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.deepEqual(JSON.parse(hookOut.trim()), {});
    const ledgerAfter = loadLedger(storageDir).days[todayStr]['gemini-4-hydrogen'].input_tokens;
    assert.equal(ledgerAfter - ledgerBefore, 4321, 'Hook read the new row and credited it');
    let hookQuota = '';
    for (let i = 0; i < 100 && hookQuota !== 'ok'; i++) {
      await new Promise((r) => setTimeout(r, 100));
      hookQuota = JSON.parse(fs.readFileSync(quotaStatePath, 'utf8')).last_result;
    }
    assert.equal(hookQuota, 'ok', 'Hook spawned the detached quota collector');

    console.log('\nALL 10 SCENARIOS + HOOK CONTRACT PASSED!');
  } finally {
    serverProc.kill('SIGTERM');
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
