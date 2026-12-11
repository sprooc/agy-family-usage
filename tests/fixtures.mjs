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

function makeUsageMessage({ modelId, inputTokens, outputTokens, cacheReadTokens = 0, thoughtTokens = 0, apiProvider = 24, responseId = '' }) {
  const totalOut = outputTokens + thoughtTokens;
  const parts = [encodeFieldVarint(1, modelId), encodeFieldVarint(2, inputTokens), encodeFieldVarint(3, totalOut)];
  if (cacheReadTokens > 0) parts.push(encodeFieldVarint(5, cacheReadTokens));
  parts.push(encodeFieldVarint(6, apiProvider));
  if (responseId) parts.push(encodeFieldBytes(7, Buffer.from(responseId)));
  if (thoughtTokens > 0) parts.push(encodeFieldVarint(9, thoughtTokens));
  parts.push(encodeFieldVarint(10, outputTokens));
  if (responseId) parts.push(encodeFieldBytes(11, Buffer.from(responseId)));
  return Buffer.concat(parts);
}

/**
 * A `steps.metadata` blob: timestamp (field 1), usage (field 9) and optional retried attempts
 * (field 28, each `{2: usage}`); a retry without its own `responseId` mirrors the primary attempt.
 */
export function makeStepMetadataBlob({
  timestampMs,
  modelId = 1525,
  inputTokens = 1000,
  outputTokens = 200,
  cacheReadTokens = 0,
  thoughtTokens = 100,
  apiProvider = 24,
  responseId = '',
  retries = [],
}) {
  const sec = Math.floor(timestampMs / 1000);
  const nanos = (timestampMs % 1000) * 1_000_000;
  const tsMsg = Buffer.concat([encodeFieldVarint(1, sec), encodeFieldVarint(2, nanos)]);
  const primary = { modelId, inputTokens, outputTokens, cacheReadTokens, thoughtTokens, apiProvider, responseId };
  return Buffer.concat([
    encodeFieldBytes(1, tsMsg),
    encodeFieldBytes(9, makeUsageMessage(primary)),
    encodeFieldVarint(11, modelId),
    ...retries.map((r) => encodeFieldBytes(28, encodeFieldBytes(2, makeUsageMessage({ ...primary, ...r })))),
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
    CREATE TABLE IF NOT EXISTS gen_metadata (
      idx INTEGER,
      data BLOB,
      size INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (idx)
    );
  `);
  return db;
}

/**
 * A `gen_metadata` blob shaped like Antigravity's: field 1 is the model info (enum, a large
 * request/response part, `field 20` key/value entries including `model_enum`, `field 21` label).
 * Placeholder enum N is `MODEL_PLACEHOLDER_M<N-1000>`.
 */
export function makeGenMetadataBlob({ enumId, label, padding = 2000 }) {
  const kv = (k, v) => encodeFieldBytes(20, Buffer.concat([encodeFieldBytes(1, Buffer.from(k)), encodeFieldBytes(2, Buffer.from(v))]));
  const info = Buffer.concat([
    encodeFieldVarint(3, enumId),
    encodeFieldBytes(9, Buffer.alloc(padding, 0x61)),
    encodeFieldBytes(19, Buffer.from('some-config-id')),
    kv('used_claude', 'false'),
    kv('model_enum', `MODEL_PLACEHOLDER_M${enumId - 1000}`),
    kv('trajectory_id', '3a803e34-de19-4836-b48d-4bf46fcc2ea1'),
    encodeFieldBytes(21, Buffer.from(label)),
  ]);
  return Buffer.concat([
    encodeFieldBytes(2, Buffer.from([8, 1])),
    encodeFieldBytes(4, Buffer.from('cde74b8b-e857-442e-b825-2f2d2bf09ee6')),
    encodeFieldBytes(1, info),
  ]);
}

export function insertGenMetadata(db, idx, { enumId, label, padding }) {
  const blob = makeGenMetadataBlob({ enumId, label, padding });
  db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(idx, blob, blob.length);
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
