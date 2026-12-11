/**
 * Cross-platform active Google OAuth email & auth-mode detector for
 * `agy` CLI (`antigravity-cli`), Antigravity 2.0 (`antigravity`), and Antigravity IDE (`antigravity-ide`).
 *
 * Security rule: NEVER log, store, or return raw OAuth tokens or API keys.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readVscdbKey } from './sqlite-reader.mjs';

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function isApiKeyMethod(method) {
  if (!method) return false;
  const m = String(method).toLowerCase();
  return m.includes('api_key') || m.includes('api-key') || m.includes('apikey');
}

function getDesktopAppStoragePaths(env = process.env) {
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const candidates = [];
  if (process.platform === 'darwin') {
    candidates.push(path.join(home, 'Library', 'Application Support', 'Antigravity', 'app_storage.json'));
  } else if (process.platform === 'win32') {
    const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    candidates.push(path.join(appData, 'Antigravity', 'app_storage.json'));
  } else {
    const xdgConfig = env.XDG_CONFIG_HOME || path.join(home, '.config');
    candidates.push(path.join(xdgConfig, 'Antigravity', 'app_storage.json'));
  }
  return candidates;
}

function getDesktopStateVscdbPaths(env = process.env) {
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const candidates = [];
  if (process.platform === 'darwin') {
    candidates.push(
      path.join(home, 'Library', 'Application Support', 'Antigravity', 'User', 'globalStorage', 'state.vscdb')
    );
  } else if (process.platform === 'win32') {
    const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    candidates.push(path.join(appData, 'Antigravity', 'User', 'globalStorage', 'state.vscdb'));
  } else {
    const xdgConfig = env.XDG_CONFIG_HOME || path.join(home, '.config');
    candidates.push(path.join(xdgConfig, 'Antigravity', 'User', 'globalStorage', 'state.vscdb'));
  }
  return candidates;
}

function readCliLogAuth(cliLogPath) {
  try {
    if (!fs.existsSync(cliLogPath)) return null;
    const stat = fs.statSync(cliLogPath);
    const maxBytes = 128 * 1024;
    const start = Math.max(0, stat.size - maxBytes);
    const len = stat.size - start;
    if (len <= 0) return null;
    const fd = fs.openSync(cliLogPath, 'r');
    let text = '';
    try {
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, start);
      text = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
    const matches = [...text.matchAll(/applyAuthResult:\s*email=([^\s,]+)(?:,\s*authMethod=([^\s,]+))?/g)];
    if (!matches.length) return null;
    const last = matches[matches.length - 1];
    const email = (last[1] || '').trim();
    const authMethod = (last[2] || '').trim();
    if (!email || !email.includes('@')) return null;
    return { email, authMethod };
  } catch {
    return null;
  }
}

/**
 * Infers which client directory triggered a Stop hook based on `transcriptPath` or `artifactDirectoryPath`.
 * @param {object} hookPayload
 * @returns {'antigravity-cli'|'antigravity-ide'|'antigravity'|null}
 */
export function detectTriggeringClient(hookPayload) {
  const hint = String(hookPayload?.transcriptPath || hookPayload?.artifactDirectoryPath || '');
  if (!hint) return null;
  const normalized = hint.replace(/\\/g, '/');
  if (normalized.includes('/antigravity-cli/')) return 'antigravity-cli';
  if (normalized.includes('/antigravity-ide/')) return 'antigravity-ide';
  if (normalized.includes('/antigravity/')) return 'antigravity';
  return null;
}

/**
 * Resolves the active auth mode and OAuth email for a given client directory (`antigravity-cli`, `antigravity`, `antigravity-ide`).
 * @param {string} geminiRoot - e.g. `~/.gemini`
 * @param {'antigravity-cli'|'antigravity'|'antigravity-ide'} clientDirName
 * @param {{triggeringClient?: string|null, env?: NodeJS.ProcessEnv}} opts
 * @returns {Promise<{client:string, email:string|null, authMode:string, isOAuth:boolean, isApiKey:boolean}>}
 */
export async function resolveClientAuth(geminiRoot, clientDirName, opts = {}) {
  const env = opts.env || process.env;
  const clientDir = path.join(geminiRoot, clientDirName);

  // 1. Check external API key environment variables if this client is the triggering process or CLI
  const hasApiKeyEnv = Boolean(
    (env.GEMINI_API_KEY && env.GEMINI_API_KEY.trim()) ||
      (env.GOOGLE_API_KEY && env.GOOGLE_API_KEY.trim())
  );
  if (hasApiKeyEnv && (!opts.triggeringClient || opts.triggeringClient === clientDirName)) {
    return {
      client: clientDirName,
      email: null,
      authMode: 'env_api_key',
      isOAuth: false,
      isApiKey: true,
    };
  }

  // 2. Check cache/acp-auth-state.json (CLI / Antigravity 2.0)
  const acpAuth = readJsonSafe(path.join(clientDir, 'cache', 'acp-auth-state.json'));
  const methodId = acpAuth?.methodId ? String(acpAuth.methodId) : '';
  if (isApiKeyMethod(methodId)) {
    return {
      client: clientDirName,
      email: null,
      authMode: methodId,
      isOAuth: false,
      isApiKey: true,
    };
  }

  // 3. Check client-specific OAuth token file (never read or retain the `token` field)
  const tokenCandidates =
    clientDirName === 'antigravity-cli'
      ? [path.join(clientDir, 'antigravity-oauth-token')]
      : [
          path.join(clientDir, 'antigravity-oauth-token'),
          path.join(geminiRoot, 'jetski-standalone-oauth-token'),
        ];

  for (const fp of tokenCandidates) {
    const data = readJsonSafe(fp);
    if (!data) continue;
    const authMethod = String(data.auth_method || '');
    if (isApiKeyMethod(authMethod)) {
      return {
        client: clientDirName,
        email: null,
        authMode: authMethod,
        isOAuth: false,
        isApiKey: true,
      };
    }
    const email = typeof data.id_token_email === 'string' ? data.id_token_email.trim() : '';
    if (email) {
      return {
        client: clientDirName,
        email,
        authMode: authMethod || methodId || 'oauth',
        isOAuth: true,
        isApiKey: false,
      };
    }
  }

  // 4. Fallback for `agy` CLI when OAuth tokens are stored in OS keyring (email logged in cli.log)
  if (clientDirName === 'antigravity-cli') {
    const cliLogAuth = readCliLogAuth(path.join(clientDir, 'cli.log'));
    if (cliLogAuth) {
      if (isApiKeyMethod(cliLogAuth.authMethod)) {
        return {
          client: clientDirName,
          email: null,
          authMode: cliLogAuth.authMethod,
          isOAuth: false,
          isApiKey: true,
        };
      }
      return {
        client: clientDirName,
        email: cliLogAuth.email,
        authMode: cliLogAuth.authMethod || methodId || 'cli_oauth',
        isOAuth: true,
        isApiKey: false,
      };
    }
  }

  // 5. Fallback for Antigravity Desktop 2.0 (app_storage.json) and IDE (state.vscdb)
  if (clientDirName === 'antigravity' || clientDirName === 'antigravity-ide') {
    for (const appStoragePath of getDesktopAppStoragePaths(env)) {
      const appStorage = readJsonSafe(appStoragePath);
      const email =
        typeof appStorage?.['agy.onboarding.lastLoginUsername'] === 'string'
          ? appStorage['agy.onboarding.lastLoginUsername'].trim()
          : '';
      if (email && email.includes('@')) {
        return {
          client: clientDirName,
          email,
          authMode: methodId || 'desktop_oauth',
          isOAuth: true,
          isApiKey: false,
        };
      }
    }

    for (const vscdbPath of getDesktopStateVscdbPaths(env)) {
      if (!fs.existsSync(vscdbPath)) continue;
      const raw = await readVscdbKey(vscdbPath, 'antigravityAuthStatus');
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw);
        const email = typeof parsed?.email === 'string' ? parsed.email.trim() : '';
        if (email) {
          return {
            client: clientDirName,
            email,
            authMode: 'desktop_oauth',
            isOAuth: true,
            isApiKey: false,
          };
        }
      } catch {
        // ignore malformed json
      }
    }
  }

  return {
    client: clientDirName,
    email: null,
    authMode: methodId || 'unknown',
    isOAuth: false,
    isApiKey: false,
  };
}
