#!/usr/bin/env node
/**
 * Release smoke test for a built package on the current OS (run with Node.js >= 22.5):
 *
 *   node tools/smoke.mjs dist/agy-family-usage
 *
 * In a throwaway home, twice:
 *   1. with Node.js on PATH,
 *   2. with Node.js removed from PATH and a stand-in for Antigravity Desktop's bundled `agy-node`,
 * `init` (via the launcher) must detect the logged-in family account, and the Stop hook (the exact
 * hooks.json command, run by the platform shell: sh, or cmd on Windows) must print `{}`, read a
 * synthetic conversation DB, and credit it. No network is needed: the board URL is a closed port.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createConvDb, insertStep, makeStepMetadataBlob, setOAuthUser } from '../tests/fixtures.mjs';

const pkgDir = path.resolve(process.argv[2] || 'dist/agy-family-usage');
const isWindows = process.platform === 'win32';
const hookCommand = JSON.parse(fs.readFileSync(path.join(pkgDir, 'hooks.json'), 'utf8'))['agy-family-usage'].Stop[0].command;
const expectedVersion = JSON.parse(fs.readFileSync(path.join(pkgDir, 'plugin.json'), 'utf8')).version;

/** Runs a command line the way agy runs hooks: `sh -c` on macOS / Linux, `cmd /d /s /c` on Windows. */
function shell(commandLine, env, input) {
  const opts = { cwd: pkgDir, env, input, encoding: 'utf8', timeout: 20000 };
  if (isWindows) {
    return execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${commandLine}"`], { ...opts, windowsVerbatimArguments: true });
  }
  return execFileSync('/bin/sh', ['-c', commandLine], opts);
}
const launcher = isWindows ? 'bin\\agy-family-usage.cmd' : 'sh bin/agy-family-usage';

/** PATH without any directory that contains a `node` executable. */
function pathWithoutNode() {
  const names = isWindows ? ['node.exe', 'node.cmd'] : ['node'];
  return (process.env.PATH || '')
    .split(path.delimiter)
    .filter((dir) => dir && !names.some((n) => fs.existsSync(path.join(dir, n))))
    .join(path.delimiter);
}

/** Stand-in for Antigravity Desktop's `agy-node` wrapper, in the place the launchers look for it. */
function installFakeAgyNode(home) {
  const nodeBin = process.execPath;
  if (isWindows) {
    const dir = path.join(home, 'AppData', 'Roaming', 'Antigravity', 'bin');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'agy-node.cmd'), `@echo off\r\n"${nodeBin}" %*\r\n`);
    return;
  }
  for (const dir of [path.join(home, 'Library', 'Application Support', 'Antigravity', 'bin'), path.join(home, '.config', 'Antigravity', 'bin')]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'agy-node'), `#!/bin/sh\nexec "${nodeBin}" "$@"\n`, { mode: 0o755 });
  }
}

function smoke(label, { withoutNode }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-smoke-'));
  try {
    const geminiRoot = path.join(home, '.gemini');
    const storageDir = path.join(geminiRoot, 'agy-family-usage');
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      APPDATA: path.join(home, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
      XDG_CONFIG_HOME: path.join(home, '.config'),
      AGY_FAMILY_GEMINI_ROOT: geminiRoot,
      AGY_FAMILY_USAGE_HOME: storageDir,
    };
    delete env.GEMINI_API_KEY;
    delete env.GOOGLE_API_KEY;
    if (withoutNode) {
      env.PATH = pathWithoutNode();
      if (isWindows) env.Path = env.PATH;
      installFakeAgyNode(home);
    }

    assert.equal(shell(`${launcher} --version`, env).trim(), expectedVersion, `${label}: version`);

    setOAuthUser(geminiRoot, 'antigravity-cli', 'smoke.family@gmail.com');
    const initOut = shell(`${launcher} init --url http://127.0.0.1:9 --token smoke-token`, env);
    assert.match(initOut, /smoke\.family@gmail\.com/, `${label}: init detected the logged-in account`);

    const db = createConvDb(path.join(geminiRoot, 'antigravity-cli', 'conversations', 'smoke.db'));
    insertStep(db, 1, makeStepMetadataBlob({ timestampMs: Date.now(), modelId: 1525, inputTokens: 1234, outputTokens: 56 }));
    db.close();

    const payload = JSON.stringify({
      hookEventName: 'Stop',
      transcriptPath: path.join(geminiRoot, 'antigravity-cli', 'brain', 'x', 'transcript.jsonl'),
    });
    const hookOut = shell(hookCommand, env, payload);
    assert.deepEqual(JSON.parse(hookOut.trim()), {}, `${label}: hook prints exactly {}`);

    const ledger = JSON.parse(fs.readFileSync(path.join(storageDir, 'family_ledger.json'), 'utf8'));
    const credited = Object.values(ledger.days).reduce((sum, m) => sum + (m['gemini-4-hydrogen']?.input_tokens || 0), 0);
    assert.equal(credited, 1234, `${label}: hook read the conversation DB and credited the row`);
    console.log(`ok - ${label}`);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

smoke('Node.js on PATH', { withoutNode: false });
smoke('no Node.js, Antigravity agy-node', { withoutNode: true });
console.log(`Smoke test passed on ${process.platform}-${process.arch} (v${expectedVersion})`);
