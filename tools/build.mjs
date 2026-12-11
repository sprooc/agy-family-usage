#!/usr/bin/env bun
/**
 * Builds the release plugin package (one zip for every platform, ~40 KB):
 *
 *   bun tools/build.mjs [--zip]
 *
 * Output: dist/agy-family-usage/
 *   bin/agy-family-usage.mjs     all of scripts/ bundled into one file (bun build --target=node)
 *   bin/agy-family-usage         launcher for macOS / Linux (sh)
 *   bin/agy-family-usage.cmd     launcher for Windows
 *   hooks.json                   Stop hook that works under sh (macOS / Linux) and cmd (Windows)
 *   plugin.json, skills/, README*.md
 * With --zip, also dist/agy-family-usage.zip (`zip` on macOS / Linux, PowerShell on Windows).
 *
 * The launchers run the bundle with Node.js from PATH, or with the Node.js bundled in
 * Antigravity Desktop (agy-node), so users do not need to install anything.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const PKG = path.join(DIST, 'agy-family-usage');

// One command for every platform: sh runs the first launcher (macOS / Linux); under Windows cmd
// `sh` is not found and the .cmd launcher runs. `echo {}` keeps the hook contract if both fail.
export const HOOK_COMMAND = 'sh bin/agy-family-usage hook || bin\\agy-family-usage.cmd hook || echo {}';

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { stdio: 'inherit', ...opts });
  if (res.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed (${res.status ?? res.error})`);
}

function main() {
  fs.rmSync(DIST, { recursive: true, force: true });
  fs.mkdirSync(path.join(PKG, 'bin'), { recursive: true });

  // 1. Bundle the CLI (node:* builtins stay external; there are no npm dependencies).
  run(process.execPath, [
    'build',
    path.join(ROOT, 'scripts', 'cli.mjs'),
    '--target=node',
    '--format=esm',
    '--minify',
    '--outfile',
    path.join(PKG, 'bin', 'agy-family-usage.mjs'),
  ]);

  // 2. Launchers (LF for sh, CRLF for cmd) and plugin files.
  const launcher = fs.readFileSync(path.join(ROOT, 'tools', 'package', 'agy-family-usage'), 'utf8');
  fs.writeFileSync(path.join(PKG, 'bin', 'agy-family-usage'), launcher.replace(/\r\n/g, '\n'), { mode: 0o755 });
  const cmd = fs.readFileSync(path.join(ROOT, 'tools', 'package', 'agy-family-usage.cmd'), 'utf8');
  fs.writeFileSync(path.join(PKG, 'bin', 'agy-family-usage.cmd'), cmd.replace(/\r?\n/g, '\r\n'));
  for (const file of ['plugin.json', 'README.md', 'README.zh-CN.md']) {
    fs.copyFileSync(path.join(ROOT, file), path.join(PKG, file));
  }
  fs.cpSync(path.join(ROOT, 'skills'), path.join(PKG, 'skills'), { recursive: true });
  fs.writeFileSync(
    path.join(PKG, 'hooks.json'),
    JSON.stringify({ 'agy-family-usage': { Stop: [{ type: 'command', command: HOOK_COMMAND, timeout: 10 }] } }, null, 2) + '\n'
  );

  // 3. Optional zip for the GitHub release.
  if (process.argv.includes('--zip')) {
    const zipPath = path.join(DIST, 'agy-family-usage.zip');
    if (process.platform === 'win32') {
      run('powershell', ['-NoProfile', '-Command', `Compress-Archive -Path agy-family-usage -DestinationPath '${zipPath}'`], { cwd: DIST });
    } else {
      run('zip', ['-qr', zipPath, 'agy-family-usage'], { cwd: DIST });
    }
    console.log(`Packaged ${path.relative(ROOT, zipPath)} (${(fs.statSync(zipPath).size / 1024).toFixed(0)} KB)`);
  }
  console.log(`Built ${path.relative(ROOT, PKG)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
