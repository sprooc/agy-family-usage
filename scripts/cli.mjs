#!/usr/bin/env node
/**
 * CLI entry point, bundled into bin/agy-family-usage.mjs for releases (tools/build.mjs):
 *   agy-family-usage hook            Stop hook (reads the hook payload on stdin, prints `{}`)
 *   agy-family-usage collect-quota   detached quota collector (spawned by the hook)
 *   agy-family-usage <command>       management commands: init, sync, quota, board, audit, ...
 *   agy-family-usage --version
 */
import { runHook } from './hook.mjs';
import { runCollector } from './quota.mjs';
import { runManage } from './commands.mjs';
import { CLIENT_VERSION } from './engine.mjs';

const [command] = process.argv.slice(2);

if (command === 'hook') {
  runHook();
} else if (command === 'collect-quota') {
  runCollector();
} else if (command === '--version' || command === '-v' || command === 'version') {
  console.log(CLIENT_VERSION);
} else {
  runManage(process.argv.slice(2)).catch((err) => {
    console.error(err?.message || err);
    process.exitCode = 1;
  });
}
