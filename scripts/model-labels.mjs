/**
 * Model identity from Antigravity's own labels.
 *
 * A usage row only carries a numeric model enum. Newer models use placeholder enums
 * (`MODEL_PLACEHOLDER_M535` = 1535), and which model and effort tier sits in a placeholder is set by
 * Google's server config, so a fixed enum table goes stale. Every generation also writes a
 * `gen_metadata` row whose model info ends with the enum name and the label shown in the model
 * picker, e.g. `model_enum = MODEL_PLACEHOLDER_M535` and `Gemini 4 Neon (XHigh)`. This module reads
 * those labels and turns them into model keys; the effort tier is dropped because every tier of a
 * model has the same price.
 */

/** Byte window (from the `model_enum` key) that holds the enum name and the label. */
export const LABEL_WINDOW_BYTES = 1024;

/** Label slugs that are not a model name themselves. The server catalog's `enum_aliases` may add more. */
export const LABEL_ALIASES = {
  'orchestrator-neon': 'gemini-4-neon',
};

function readVarint(buf, pos) {
  let result = 0;
  let shift = 0;
  while (pos < buf.length) {
    const byte = buf[pos++];
    result += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return [result, pos];
    shift += 7;
    if (shift > 49) return [null, pos];
  }
  return [null, pos];
}

/**
 * Parses a `gen_metadata` window that starts at the `model_enum` key.
 * @param {Uint8Array|Buffer|null} win
 * @returns {{enumId:number, enumName:string, label:string}|null} null if it is not a placeholder enum
 *   with a label (named enums are stable and covered by the static table).
 */
export function parseLabelWindow(win) {
  if (!win || win.length < 12) return null;
  const buf = Buffer.from(win);
  if (buf.toString('latin1', 0, 10) !== 'model_enum') return null;
  // `model_enum` is the key of a map entry; its value (field 2) follows.
  let pos = 10;
  if (buf[pos++] !== 0x12) return null;
  let len;
  [len, pos] = readVarint(buf, pos);
  if (len === null || pos + len > buf.length) return null;
  const enumName = buf.toString('latin1', pos, pos + len);
  pos += len;
  const m = /^MODEL_PLACEHOLDER_M(\d+)$/.exec(enumName);
  if (!m) return null;

  // Then the remaining fields of the model-info message: more map entries (field 20) and the label (21).
  while (pos < buf.length) {
    let tag;
    [tag, pos] = readVarint(buf, pos);
    if (tag === null) return null;
    const field = Math.floor(tag / 8);
    const wireType = tag % 8;
    if (wireType === 0) {
      let v;
      [v, pos] = readVarint(buf, pos);
      if (v === null) return null;
    } else if (wireType === 2) {
      [len, pos] = readVarint(buf, pos);
      if (len === null || pos + len > buf.length) return null;
      if (field === 21) {
        const label = buf.toString('utf8', pos, pos + len).trim();
        return label ? { enumId: 1000 + Number(m[1]), enumName, label } : null;
      }
      pos += len;
    } else if (wireType === 1) {
      pos += 8;
    } else if (wireType === 5) {
      pos += 4;
    } else {
      return null;
    }
  }
  return null;
}

/**
 * Model key for a picker label: `Gemini 4 Neon (XHigh)` -> `gemini-4-neon`,
 * `Claude Opus 5.5 (High)` -> `claude-opus-5-5`, `GPT-OSS 120B (Medium)` -> `gpt-oss-120b`.
 * A label whose name is not a model (`Orchestrator (Neon)`) keeps the parenthesis: `orchestrator-neon`.
 * @param {string} label
 * @returns {string}
 */
export function modelKeyFromLabel(label) {
  const text = String(label || '').trim();
  if (!text) return '';
  const m = /^(.*?)\s*\(([^()]*)\)\s*$/.exec(text);
  const base = m && /^(gemini|claude|gpt)\b/i.test(m[1]) ? m[1] : m ? `${m[1]} ${m[2]}` : text;
  let key = base
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, '-')
    .replace(/^-+|-+$/g, '');
  // Catalog keys follow each vendor's API ids: claude-opus-5-5, but gemini-3.8-flash.
  if (key.startsWith('claude-')) key = key.replace(/\./g, '-');
  return key;
}
