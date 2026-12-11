#!/usr/bin/env node
// Management CLI entry for source installs. Release builds run `agy-family-usage <command>`.
import { runManage } from './commands.mjs';

runManage(process.argv.slice(2)).catch((err) => {
  console.error(err?.message || err);
  process.exitCode = 1;
});
