/**
 * Management commands for agy-family-usage (`<cli>` is `node scripts/manage.mjs` from source,
 * or the `agy-family-usage` release binary):
 *   <cli> init --url <board-url> --token <token>
 *                                [--name <display-name>] [--account <n>] [--quota on|off] [--agy-bin <path>]
 *   <cli> sync
 *   <cli> quota
 *   <cli> board
 *   <cli> audit
 *   <cli> skip-offline
 *   <cli> status
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { resolveClientAuth } from './auth.mjs';
import {
  CLIENT_DIR_NAMES,
  getDeviceHash,
  getGeminiRoot,
  getStorageDir,
  loadConfig,
  loadLedger,
  loadOrInitState,
  saveConfig,
  scanAndRecordUsage,
  shanghaiDateFromMs,
  skipOfflineCursors,
  syncDirtyDates,
} from './engine.mjs';
import { collectAndReportQuota, loadQuotaState } from './quota.mjs';

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        args[key] = next;
        i++;
      } else {
        args[key] = true;
      }
    } else {
      args._.push(a);
    }
  }
  return args;
}

function fmtUsd(v) {
  return `$${Number(v || 0).toFixed(4)}`;
}

function fmtTokens(n) {
  const num = Number(n || 0);
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
  return String(num);
}

/**
 * Lists the distinct Google OAuth accounts currently logged in across agy CLI / Desktop / IDE.
 * Emails stay on this machine; they are only used for the local family-account check.
 */
async function detectLoggedInAccounts(geminiRoot) {
  const byEmail = new Map();
  for (const clientName of CLIENT_DIR_NAMES) {
    const auth = await resolveClientAuth(geminiRoot, clientName);
    if (!auth.isOAuth || auth.isApiKey || !auth.email) continue;
    const key = auth.email.toLowerCase();
    if (!byEmail.has(key)) byEmail.set(key, { email: auth.email, clients: [] });
    byEmail.get(key).clients.push(clientName);
  }
  return [...byEmail.values()];
}

async function pickFamilyAccount(args, existingEmail, rl) {
  const accounts = await detectLoggedInAccounts(getGeminiRoot());
  if (accounts.length === 0) {
    if (existingEmail) return existingEmail;
    throw new Error(
      'No logged-in Google account found. Log in to agy / Antigravity with your family-group account, then run init again.'
    );
  }
  if (accounts.length === 1) return accounts[0].email;

  const listing = accounts.map((a, i) => `  [${i + 1}] ${a.email}  (${a.clients.join(', ')})`).join('\n');
  let choice = args.account;
  if (choice === undefined && rl) {
    console.log(`Several Google accounts are logged in:\n${listing}`);
    choice = (await rl.question('Which one is the family-group account? [1]: ')).trim() || '1';
  }
  const idx = Number(choice) - 1;
  if (!Number.isInteger(idx) || idx < 0 || idx >= accounts.length) {
    throw new Error(
      `Several Google accounts are logged in:\n${listing}\nRe-run init with --account <number> to pick the family-group account.`
    );
  }
  return accounts[idx].email;
}

async function cmdInit(args) {
  const storageDir = getStorageDir();
  const existing = loadConfig(storageDir);

  let url = typeof args.url === 'string' ? args.url : undefined;
  let token = typeof args.token === 'string' ? args.token : undefined;
  const name = typeof args.name === 'string' ? args.name.trim() : undefined;
  const quotaFlag = typeof args.quota === 'string' ? args.quota.toLowerCase() : undefined;
  const quotaTracking =
    quotaFlag === undefined ? undefined : !['off', 'false', '0', 'no'].includes(quotaFlag);

  const rl = process.stdin.isTTY
    ? readline.createInterface({ input: process.stdin, output: process.stdout })
    : null;
  let email;
  try {
    email = await pickFamilyAccount(args, existing.FAMILY_GOOGLE_EMAIL, rl);
    if (rl && !url) {
      const ans = await rl.question(`Board URL [${existing.BOARD_API_URL || 'required'}]: `);
      url = ans.trim() || existing.BOARD_API_URL;
    }
    if (rl && !token) {
      const ans = await rl.question(
        `Group shared token [${existing.BOARD_SHARED_TOKEN ? '(configured)' : 'required'}]: `
      );
      token = ans.trim() || existing.BOARD_SHARED_TOKEN;
    }
  } finally {
    rl?.close();
  }

  saveConfig(
    {
      MEMBER_NICKNAME: name ?? existing.MEMBER_NICKNAME,
      FAMILY_GOOGLE_EMAIL: email,
      BOARD_API_URL: url ?? existing.BOARD_API_URL,
      BOARD_SHARED_TOKEN: token ?? existing.BOARD_SHARED_TOKEN,
      QUOTA_TRACKING: quotaTracking ?? existing.QUOTA_TRACKING,
      AGY_BIN: typeof args['agy-bin'] === 'string' ? args['agy-bin'] : existing.AGY_BIN,
    },
    storageDir
  );
  const saved = loadConfig(storageDir);

  // Initialize state.json if not yet created (locks install_cutoff_ms permanently)
  const state = loadOrInitState(storageDir, Date.now(), saved);

  console.log('Configuration saved to:', path.join(storageDir, 'config.json'));
  console.log('  Family account   :', saved.FAMILY_GOOGLE_EMAIL, '(detected; checked locally, never uploaded)');
  console.log('  Board name       :', saved.MEMBER_NAME, saved.MEMBER_NICKNAME ? '(--name)' : '(from the account)');
  console.log('  Board URL        :', saved.BOARD_API_URL || '(unset: pass --url)');
  console.log('  Shared token     :', saved.BOARD_SHARED_TOKEN ? '***configured***' : '(unset: pass --token)');
  console.log(
    '  Install cutoff   :',
    `${new Date(state.install_cutoff_ms).toISOString()} (Shanghai ${shanghaiDateFromMs(state.install_cutoff_ms)} 00:00)`
  );
  console.log('  Quota tracking   :', saved.QUOTA_TRACKING ? 'on' : 'off');
  console.log('  Device hash      :', getDeviceHash());
  if (!saved.BOARD_API_URL || !saved.BOARD_SHARED_TOKEN) process.exitCode = 1;
}

async function cmdSync() {
  const scanRes = await scanAndRecordUsage();
  const syncRes = await syncDirtyDates({
    config: scanRes.config,
    state: scanRes.state,
    ledger: scanRes.ledger,
    force: true,
  });
  console.log('Scan completed:');
  console.log('  added_rows            :', scanRes.addedRows);
  console.log('  skipped_pre_cutoff    :', scanRes.skippedPreCutoffRows);
  console.log('  skipped_non_family    :', scanRes.skippedNonFamilyRows);
  console.log('  touched_dates         :', scanRes.touchedDates.join(', ') || '(none)');
  console.log('  remaining_dirty_dates :', scanRes.state.dirty_dates.join(', ') || '(none)');
  console.log('Sync result             :', JSON.stringify(syncRes));
}

async function cmdQuota() {
  console.log('Running `agy usage --json` (read-only, no model turn)...');
  const res = await collectAndReportQuota();
  if (!res.ok) {
    console.log('Quota snapshot not uploaded:', res.reason);
    if (res.reason === 'disabled') {
      console.log('  Quota tracking is off (default). One member per family group is enough.');
      console.log(`  To enable it, set "QUOTA_TRACKING": true in ${path.join(getStorageDir(), 'config.json')}`);
    } else if (res.reason === 'non_family_account') {
      console.log('  The agy CLI is logged in with an account other than FAMILY_GOOGLE_EMAIL.');
    } else if (res.reason === 'agy_not_found') {
      console.log('  `agy` was not found on PATH. Set it with: init --agy-bin <path-to-agy>');
    }
    if (res.reason !== 'disabled') process.exitCode = 1;
    return;
  }
  console.log('Uploaded quota snapshot:');
  for (const g of res.payload.groups) {
    const parts = g.buckets.map(
      (b) => `${b.window}=${(b.remaining_fraction * 100).toFixed(1)}%${b.reset_time ? ` (reset ${b.reset_time})` : ''}`
    );
    console.log(`  ${g.name.padEnd(24)} ${parts.join('  ')}`);
  }
}

async function cmdBoard() {
  const storageDir = getStorageDir();
  const config = loadConfig(storageDir);
  if (!config.BOARD_API_URL || !config.BOARD_SHARED_TOKEN) {
    console.error('Not configured. Run `init` first.');
    process.exitCode = 1;
    return;
  }

  const res = await fetch(`${config.BOARD_API_URL}/api/board`, {
    headers: { Authorization: `Bearer ${config.BOARD_SHARED_TOKEN}` },
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) {
    console.error(`Failed to fetch board: HTTP ${res.status}`);
    process.exitCode = 1;
    return;
  }
  const data = await res.json();
  console.log(`=== agy Usage Leaderboard (Today: ${data.today}) ===`);
  console.log('\n[Today]');
  for (const [idx, row] of (data.today_ranking || []).entries()) {
    console.log(
      `  #${idx + 1} ${row.member.padEnd(14)} ${fmtUsd(row.total_usd).padStart(10)} | in=${fmtTokens(row.input_tokens)} out=${fmtTokens(row.output_tokens)} cache=${fmtTokens(row.cache_read_tokens)} think=${fmtTokens(row.thought_tokens)} | devices=${row.device_count}`
    );
  }
  console.log('\n[Last 7 Days]');
  for (const [idx, row] of (data.week_ranking || []).entries()) {
    console.log(
      `  #${idx + 1} ${row.member.padEnd(14)} ${fmtUsd(row.total_usd).padStart(10)} | in=${fmtTokens(row.input_tokens)} out=${fmtTokens(row.output_tokens)} cache=${fmtTokens(row.cache_read_tokens)} think=${fmtTokens(row.thought_tokens)} | last=${row.last_updated_at || '-'}`
    );
  }
}

async function cmdAudit() {
  const storageDir = getStorageDir();
  const geminiRoot = getGeminiRoot();
  const config = loadConfig(storageDir);
  const state = loadOrInitState(storageDir, Date.now(), config);
  const ledger = loadLedger(storageDir);

  console.log('=== Local Privacy & Ledger Audit ===');
  console.log('Storage dir        :', storageDir);
  console.log('Install cutoff     :', new Date(state.install_cutoff_ms).toISOString());
  console.log('Device hash        :', getDeviceHash());
  console.log('Dirty dates        :', state.dirty_dates.join(', ') || '(none)');
  console.log('Tracked DB cursors :', Object.keys(state.cursors).length);

  console.log('\n[Detected Client Accounts (local check only, never uploaded)]');
  for (const clientName of CLIENT_DIR_NAMES) {
    const auth = await resolveClientAuth(geminiRoot, clientName);
    const match =
      config.FAMILY_GOOGLE_EMAIL &&
      auth.email &&
      auth.email.toLowerCase() === config.FAMILY_GOOGLE_EMAIL.toLowerCase() &&
      auth.isOAuth &&
      !auth.isApiKey;
    console.log(
      `  ${clientName.padEnd(16)} mode=${auth.authMode} email=${auth.email || '(none)'} family_match=${match}`
    );
  }

  console.log('\n[Local Ledger Summary]');
  for (const dateStr of Object.keys(ledger.days).sort()) {
    const dayModels = ledger.days[dateStr];
    const dayUsd = Object.values(dayModels).reduce((s, m) => s + Number(m.estimated_usd || 0), 0);
    console.log(`  ${dateStr}: ${fmtUsd(dayUsd)} (${Object.keys(dayModels).join(', ')})`);
  }

  for (const fileName of ['last_uploaded_payload.json', 'last_uploaded_quota.json']) {
    const filePath = path.join(storageDir, fileName);
    console.log(`\n[${fileName}]`);
    if (fs.existsSync(filePath)) {
      console.log(fs.readFileSync(filePath, 'utf8'));
    } else {
      console.log('  (no upload attempted yet)');
    }
  }
}

async function cmdSkipOffline() {
  const res = await skipOfflineCursors();
  console.log(
    `Fast-forwarded ${res.updatedDbs} of ${res.totalDbs} conversation DBs without crediting family ledger.`
  );
}

async function cmdStatus() {
  const storageDir = getStorageDir();
  const config = loadConfig(storageDir);
  const state = loadOrInitState(storageDir, Date.now(), config);
  const ledger = loadLedger(storageDir);
  const totalUsd = Object.values(ledger.days).reduce(
    (sum, models) =>
      sum + Object.values(models).reduce((ms, m) => ms + Number(m.estimated_usd || 0), 0),
    0
  );
  console.log('Member         :', config.MEMBER_NAME || '(unset)');
  console.log('Family Account :', config.FAMILY_GOOGLE_EMAIL || '(unset)');
  console.log('Board URL      :', config.BOARD_API_URL);
  console.log('Install Cutoff :', new Date(state.install_cutoff_ms).toISOString());
  console.log('Ledger Total   :', fmtUsd(totalUsd));
  console.log('Dirty Dates    :', state.dirty_dates.join(', ') || '(none)');
  console.log(
    'Last Sync      :',
    state.last_sync_at_ms ? new Date(state.last_sync_at_ms).toISOString() : '(never)'
  );
  const qs = loadQuotaState(storageDir);
  const quotaSource = config.QUOTA_SCHEDULED ? 'external scheduler' : 'Stop hook';
  console.log(
    'Quota Tracking :',
    config.QUOTA_TRACKING
      ? `on (${quotaSource})`
      : 'off (set "QUOTA_TRACKING": true in config.json to enable)',
    qs.last_attempt_ms
      ? `(last attempt ${new Date(qs.last_attempt_ms).toISOString()}: ${qs.last_result || '-'})`
      : '(no attempt yet)'
  );
}

export async function runManage(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const cmd = args._[0] || 'status';

  switch (cmd) {
    case 'init':
    case 'config':
      await cmdInit(args);
      break;
    case 'sync':
      await cmdSync();
      break;
    case 'quota':
      await cmdQuota();
      break;
    case 'board':
      await cmdBoard();
      break;
    case 'audit':
      await cmdAudit();
      break;
    case 'skip-offline':
      await cmdSkipOffline();
      break;
    case 'status':
      await cmdStatus();
      break;
    default:
      console.error(`Unknown subcommand: ${cmd}`);
      console.error('Available: init, sync, quota, board, audit, skip-offline, status');
      process.exitCode = 1;
  }
}
