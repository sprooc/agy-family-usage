#!/usr/bin/env node
// Stop hook entry for source installs (`node scripts/on-stop.mjs`). Release builds run `agy-family-usage hook`.
import { runHook } from './hook.mjs';

runHook();
