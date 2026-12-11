/**
 * Antigravity `Stop` lifecycle hook.
 * Always exits 0 and emits `{}` on stdout so IDE/CLI execution is never blocked.
 */

import { HOOK_MAX_BATCHES, scanAndRecordUsage, syncDirtyDates } from './engine.mjs';

// The hook's timeout is 10 s; a one-time rescan of many conversations can take longer, so it is
// spread over several turns and uploads only once the ledger is complete.
const HOOK_SCAN_BUDGET_MS = 5000;
import { maybeSpawnQuotaCollector } from './quota.mjs';

async function readStdinJson() {
  if (process.stdin.isTTY) return {};
  return await new Promise((resolve) => {
    let data = '';
    const timer = setTimeout(() => resolve({}), 300);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => {
      clearTimeout(timer);
      try {
        resolve(data.trim() ? JSON.parse(data) : {});
      } catch {
        resolve({});
      }
    });
    process.stdin.on('error', () => {
      clearTimeout(timer);
      resolve({});
    });
  });
}

export async function runHook() {
  try {
    const hookPayload = await readStdinJson();
    const scanRes = await scanAndRecordUsage({ hookPayload, timeBudgetMs: HOOK_SCAN_BUDGET_MS });
    if (!scanRes.incomplete) {
      await syncDirtyDates({
        config: scanRes.config,
        state: scanRes.state,
        ledger: scanRes.ledger,
        maxBatches: HOOK_MAX_BATCHES,
      });
    }
  } catch {
    // Fail open silently to never disrupt IDE or CLI workflow
  }
  try {
    // Fire-and-forget: the detached collector reports quota snapshots on its own.
    maybeSpawnQuotaCollector();
  } catch {
    // Fail open silently to never disrupt IDE or CLI workflow
  } finally {
    process.stdout.write('{}\n');
    process.exit(0);
  }
}
