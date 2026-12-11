#!/usr/bin/env node
/**
 * Detached background quota collector spawned by the Stop hook.
 * Runs `agy usage --json`, verifies the account locally, uploads the snapshot.
 * Never prints anything and always exits 0.
 */

import { collectAndReportQuota } from './quota.mjs';

collectAndReportQuota()
  .catch(() => {})
  .finally(() => process.exit(0));
