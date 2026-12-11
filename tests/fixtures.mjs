/**
 * Shared test fixtures: synthetic conversation DBs (`steps.metadata` protobuf blobs) and OAuth
 * token files, used by tests/verify.mjs and the release smoke test (tools/smoke.mjs).
 */

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Minimal Protobuf encoder to synthesize realistic `steps.metadata` blobs
function encodeVarint(num) {
  let n = BigInt(num);
  const bytes = [];
  while (n >= 0x80n) {
    bytes.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  bytes.push(Number(n));
  return Buffer.from(bytes);
}

function encodeFieldVarint(fieldNum, val) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(val)]);
}

function encodeFieldBytes(fieldNum, buf) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(buf.length), buf]);
}

export function makeStepMetadataBlob({
  timestampMs,
  modelId = 1525,
  inputTokens = 1000,
  outputTokens = 200,
  cacheReadTokens = 0,
  thoughtTokens = 100,
  apiProvider = 24,
}) {
  const sec = Math.floor(timestampMs / 1000);
  const nanos = (timestampMs % 1000) * 1_000_000;
  const tsMsg = Buffer.concat([encodeFieldVarint(1, sec), encodeFieldVarint(2, nanos)]);
  const totalOut = outputTokens + thoughtTokens;
  const usageParts = [
    encodeFieldVarint(1, modelId),
    encodeFieldVarint(2, inputTokens),
    encodeFieldVarint(3, totalOut),
  ];
  if (cacheReadTokens > 0) usageParts.push(encodeFieldVarint(5, cacheReadTokens));
  usageParts.push(encodeFieldVarint(6, apiProvider));
  if (thoughtTokens > 0) usageParts.push(encodeFieldVarint(9, thoughtTokens));
  usageParts.push(encodeFieldVarint(10, outputTokens));

  const usageMsg = Buffer.concat(usageParts);
  return Buffer.concat([
    encodeFieldBytes(1, tsMsg),
    encodeFieldBytes(9, usageMsg),
    encodeFieldVarint(11, modelId),
  ]);
}

export function createConvDb(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS steps (
      idx INTEGER,
      step_type INTEGER NOT NULL DEFAULT 0,
      status INTEGER NOT NULL DEFAULT 0,
      metadata BLOB,
      PRIMARY KEY (idx)
    );
  `);
  return db;
}

export function insertStep(db, idx, metaBlob) {
  db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, 15, 3, ?)').run(
    idx,
    metaBlob
  );
  // Touch mtime slightly so filesystem snapshots detect updates even inside fast tests
}

export function setOAuthUser(geminiRoot, clientDir, email, methodId = 'oauth-personal', authMethod = 'consumer') {
  const cdir = path.join(geminiRoot, clientDir);
  fs.mkdirSync(path.join(cdir, 'cache'), { recursive: true });
  fs.writeFileSync(
    path.join(cdir, 'cache', 'acp-auth-state.json'),
    JSON.stringify({ methodId })
  );
  const tokenFile =
    clientDir === 'antigravity-cli'
      ? path.join(cdir, 'antigravity-oauth-token')
      : path.join(geminiRoot, 'jetski-standalone-oauth-token');
  if (email) {
    fs.writeFileSync(
      tokenFile,
      JSON.stringify({ token: 'fake-never-read-secret', auth_method: authMethod, id_token_email: email })
    );
  } else if (fs.existsSync(tokenFile)) {
    fs.unlinkSync(tokenFile);
  }
}
