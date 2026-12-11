/**
 * Minimal pure-JS Protobuf wire decoder for Antigravity `steps.metadata` blobs.
 * Extracts step timestamp (field 1 / 6 / 32) and ModelUsageStats (field 9).
 */

function readVarint(buf, offset) {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  const len = buf.length;
  while (pos < len) {
    const byte = buf[pos++];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result, next: pos };
    }
    shift += 7n;
    if (shift > 70n) return null;
  }
  return null;
}

function toSafeNum(bigVal) {
  if (bigVal === undefined || bigVal === null) return 0;
  if (bigVal > BigInt(Number.MAX_SAFE_INTEGER)) return Number.MAX_SAFE_INTEGER;
  if (bigVal < 0n) return 0;
  return Number(bigVal);
}

/**
 * Parses top-level fields of a protobuf message buffer into a map of fieldNum -> array of entries.
 * Only parses varint, fixed64, length-delimited (raw slice), fixed32.
 * @param {Uint8Array} buf
 * @returns {Map<number, Array<{wt:number, val:any}>>|null}
 */
export function decodeWireFields(buf) {
  if (!buf || buf.length === 0) return null;
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const fields = new Map();
  let pos = 0;
  const len = u8.length;

  while (pos < len) {
    const tagRes = readVarint(u8, pos);
    if (!tagRes) return null;
    pos = tagRes.next;
    const tag = Number(tagRes.value);
    const fieldNum = tag >>> 3;
    const wireType = tag & 0x07;
    if (fieldNum === 0) return null;

    let entry;
    if (wireType === 0) {
      const v = readVarint(u8, pos);
      if (!v) return null;
      pos = v.next;
      entry = { wt: 0, val: v.value };
    } else if (wireType === 1) {
      if (pos + 8 > len) return null;
      pos += 8;
      entry = { wt: 1, val: null };
    } else if (wireType === 2) {
      const l = readVarint(u8, pos);
      if (!l) return null;
      pos = l.next;
      const byteLen = Number(l.value);
      if (byteLen < 0 || pos + byteLen > len) return null;
      entry = { wt: 2, val: u8.subarray(pos, pos + byteLen) };
      pos += byteLen;
    } else if (wireType === 5) {
      if (pos + 4 > len) return null;
      pos += 4;
      entry = { wt: 5, val: null };
    } else {
      return null;
    }

    let list = fields.get(fieldNum);
    if (!list) {
      list = [];
      fields.set(fieldNum, list);
    }
    list.push(entry);
  }
  return fields;
}

function parseTimestampMs(tsBytes) {
  const tsFields = decodeWireFields(tsBytes);
  if (!tsFields) return null;
  const secEntry = tsFields.get(1)?.find((e) => e.wt === 0);
  if (!secEntry) return null;
  const sec = toSafeNum(secEntry.val);
  if (sec <= 0) return null;
  const nanoEntry = tsFields.get(2)?.find((e) => e.wt === 0);
  const nanos = nanoEntry ? toSafeNum(nanoEntry.val) : 0;
  return sec * 1000 + Math.floor(nanos / 1_000_000);
}

/**
 * Extracts timestamp (ms) and ModelUsageStats from a `steps.metadata` blob.
 * @param {Uint8Array|Buffer|null} metaBlob
 * @returns {{timestampMs: number|null, usage: {modelId: number, inputTokens: number, outputTokens: number, cacheReadTokens: number, thoughtTokens: number, apiProvider: number}|null}}
 */
export function parseStepMetadata(metaBlob) {
  if (!metaBlob || metaBlob.length === 0) {
    return { timestampMs: null, usage: null };
  }
  const top = decodeWireFields(metaBlob);
  if (!top) {
    return { timestampMs: null, usage: null };
  }

  let timestampMs = null;
  for (const tsField of [1, 6, 32, 7, 8]) {
    const entry = top.get(tsField)?.find((e) => e.wt === 2);
    if (entry) {
      const parsed = parseTimestampMs(entry.val);
      if (parsed && parsed > 1_000_000_000_000) {
        timestampMs = parsed;
        break;
      }
    }
  }

  const usageEntry = top.get(9)?.find((e) => e.wt === 2);
  if (!usageEntry) {
    return { timestampMs, usage: null };
  }

  const uFields = decodeWireFields(usageEntry.val);
  if (!uFields) {
    return { timestampMs, usage: null };
  }

  const getInt = (fn) => {
    const e = uFields.get(fn)?.find((x) => x.wt === 0);
    return e ? toSafeNum(e.val) : 0;
  };

  const modelId = getInt(1);
  const inputTokens = getInt(2);
  const totalOutputTokens = getInt(3);
  const cacheReadTokens = getInt(5);
  const apiProvider = getInt(6);
  const thoughtTokens = getInt(9);
  const responseOutputTokens = getInt(10);

  // `totalOutputTokens` (field 3) equals `responseOutputTokens + thoughtTokens`.
  // Separating them prevents double-counting thinking tokens during USD estimation.
  const outputTokens =
    responseOutputTokens > 0
      ? responseOutputTokens
      : Math.max(0, totalOutputTokens - thoughtTokens);

  const hasAnyTokens =
    inputTokens > 0 || outputTokens > 0 || cacheReadTokens > 0 || thoughtTokens > 0;
  if (!hasAnyTokens && modelId === 0) {
    return { timestampMs, usage: null };
  }

  return {
    timestampMs,
    usage: {
      modelId,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      thoughtTokens,
      apiProvider,
    },
  };
}
