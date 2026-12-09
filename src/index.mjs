/**
 * wiegand-formats — access-control credential bit layouts, keyed by format ID.
 *
 * The single idea this package encodes: **a bit count is not a format.**
 * 32 bits has at least five mutually incompatible splits, 37 bits at least four,
 * 36 bits at least four. Code that switches on `bits` alone answers some of its
 * callers with a number that looks right and opens the wrong door.
 *
 * So every function here takes a *format id*. Decoding without one is only
 * allowed when the bit count maps to exactly one implemented format.
 */
import data from '../data/formats.json' with { type: 'json' };

/** All known layouts, implemented or not. */
export const formats = data.formats;

/** Curated confidence + version metadata. */
export const meta = data.meta;

const byId = new Map(formats.map((f) => [f.id, f]));

/** Look up one layout. Returns `null` when unknown — never guess. */
export function findFormat(id) {
  return byId.get(String(id)) || null;
}

/** Every *known* layout with this bit count, including ones this package refuses to encode. */
export function formatsForBits(bits) {
  return formats.filter((f) => f.bits === Number(bits));
}

/**
 * 校验位模型三态 —— 这三个值**不能合并**：
 *   · 'none'    = 厂商明确说这一帧没有校验位（Inner Range SIFER 56），字段从第 1 位起；
 *   · 'object'  = even/odd 区间都已公开，字段从第 2 位起；
 *   · 'unknown' = 有校验位但位置没公开（`parity: null`），本包拒绝编解码。
 *
 * 把 'none' 当 'unknown' 会让 56 位被误杀；把 null 当 'none' 会编出一个没有校验的假帧 ——
 * 后者更糟，因为它能通过所有内部检查。
 */
export function parityMode(f) {
  if (f.parity === 'none') return 'none';
  if (f.parity && Array.isArray(f.parity.even) && Array.isArray(f.parity.odd)) return 'object';
  return 'unknown';
}

/** Layouts this package can actually build and parse. */
export function implementedFormats() {
  return formats.filter((f) => f.implemented && Array.isArray(f.fields) && parityMode(f) !== 'unknown');
}

const ones = (s) => {
  let n = 0;
  for (const c of s) if (c === '1') n += 1;
  return n;
};

/** `'even'` when the string holds an even number of ones, `'odd'` otherwise. */
export function parityOf(digits) {
  return ones(String(digits)) % 2 === 0 ? 'even' : 'odd';
}

const clean = (text) => String(text ?? '').replace(/[\s._-]+/g, '');

/**
 * Build a frame from field values.
 *
 * @param {string} id format id, e.g. `'hid-h10301'`
 * @param {object} values field values keyed by field name (`fc`, `cn`, `oem`, …)
 * @returns {{ok:true, format:string, bits:number, text:string, hex:string, dec:string, bytes:number}
 *          |{ok:false, error:string, message:string, details?:object}}
 */
export function buildFrame(id, values = {}) {
  const f = findFormat(id);
  if (!f) return { ok: false, error: 'unknown-format', message: `unknown format id: ${id}` };
  if (!f.implemented) {
    return {
      ok: false,
      error: 'not-implemented',
      message: `${f.name} is published for reference only: ${f.note}`,
      details: { id: f.id, confidence: f.confidence },
    };
  }
  const mode = parityMode(f);
  if (mode === 'unknown' || !Array.isArray(f.fields)) {
    return { ok: false, error: 'no-parity-model', message: `${f.name} has no published parity model` };
  }

  let payload = '';
  const resolved = {};
  for (const field of f.fields) {
    const raw = values[field.name];
    if (raw === undefined || raw === null || raw === '') {
      return {
        ok: false,
        error: 'missing-field',
        message: `${f.name} needs ${field.name} (${field.bits} bits)`,
        details: { field: field.name, bits: field.bits },
      };
    }
    const v = Number(raw);
    const max = 2 ** field.bits - 1;
    if (!Number.isInteger(v) || v < 0 || v > max) {
      return {
        ok: false,
        error: 'field-overflow',
        message: `${field.name} must be an integer in 0..${max} for ${f.name}, got ${raw}`,
        details: { field: field.name, max },
      };
    }
    resolved[field.name] = v;
    payload += v.toString(2).padStart(field.bits, '0');
  }

  let text;
  if (mode === 'none') {
    // 没有校验位：整帧就是字段拼起来，第一位就是字段的第一位，不补任何头尾。
    text = payload;
  } else {
    const [evenFrom, evenTo] = f.parity.even;
    const evenLen = evenTo - evenFrom + 1;
    const evenBit = ones(payload.slice(0, evenLen)) % 2;        // makes the head even
    const oddBit = (ones(payload.slice(evenLen)) + 1) % 2;       // makes the tail odd
    text = `${evenBit}${payload}${oddBit}`;
  }
  const bytes = Math.ceil(f.bits / 8);
  return {
    ok: true,
    format: f.id,
    name: f.name,
    bits: f.bits,
    fields: resolved,
    text,
    hex: BigInt(`0b${text}`).toString(16).toUpperCase().padStart(bytes * 2, '0'),
    dec: BigInt(`0b${text}`).toString(10),
    bytes,
    // 只有 56 位这种"确认没有校验位"的情况额外回报 parity，避免改变现有格式的返回形状
    ...(mode === 'none' ? { parity: { none: true, ok: null, evenOk: null, oddOk: null } } : {}),
  };
}

/**
 * Decode a frame and check its parity bits.
 *
 * A parity failure is **not** a decode failure: the field values are still
 * returned, with `parity.evenOk` / `parity.oddOk` set. That is what you want
 * when a frame was captured off a reader with a flaky cable.
 *
 * `format` is required whenever the bit count maps to more than one layout.
 * Passing a bit count instead of an id is deliberately not supported.
 *
 * @param {string} text binary frame; spaces, `.` and `-` are ignored
 * @param {string} formatId
 */
export function parseFrame(text, formatId) {
  const cleaned = clean(text);
  if (!cleaned) return { ok: false, error: 'empty', message: 'empty frame' };
  if (!/^[01]+$/.test(cleaned)) {
    return { ok: false, error: 'not-binary', message: 'frame contains characters other than 0 and 1' };
  }

  let f;
  if (formatId === undefined || formatId === null) {
    const candidates = implementedFormats().filter((x) => x.bits === cleaned.length);
    if (candidates.length === 1) {
      [f] = candidates;
    } else if (candidates.length === 0) {
      const known = formatsForBits(cleaned.length);
      return {
        ok: false,
        error: 'unsupported-length',
        message: `${cleaned.length} bits is not an implemented format`,
        details: { bits: cleaned.length, knownLayouts: known.map((x) => ({ id: x.id, name: x.name, implemented: x.implemented })) },
      };
    } else {
      return {
        ok: false,
        error: 'ambiguous-format',
        message: `${cleaned.length} bits matches ${candidates.length} layouts; pass the format id`,
        details: { bits: cleaned.length, candidates: candidates.map((x) => x.id) },
      };
    }
  } else {
    f = findFormat(formatId);
    if (!f) return { ok: false, error: 'unknown-format', message: `unknown format id: ${formatId}` };
    if (!f.implemented) return { ok: false, error: 'not-implemented', message: `${f.name} is published for reference only: ${f.note}` };
  }

  if (cleaned.length !== f.bits) {
    return {
      ok: false,
      error: 'length-mismatch',
      message: `${f.name} is ${f.bits} bits, got ${cleaned.length}`,
    };
  }

  const mode = parityMode(f);
  const fields = {};
  // 有校验位时第 1 位是校验位，字段从第 2 位起；56 位没有校验位，字段从第 1 位起。
  // 写死 offset=2 会让整个 56 位帧右移一位，解出的 site 恰好是"看起来合理"的错值。
  let offset = mode === 'none' ? 1 : 2;
  for (const field of f.fields) {
    fields[field.name] = parseInt(cleaned.slice(offset - 1, offset - 1 + field.bits), 2);
    offset += field.bits;
  }

  if (mode === 'none') {
    return {
      ok: true,
      format: f.id,
      name: f.name,
      bits: f.bits,
      fields,
      text: cleaned,
      // null = 没有校验位可判，不是"校验通过"，也不是"位置未公开"
      parity: { none: true, ok: null, evenOk: null, oddOk: null, note: 'no parity bits in this format' },
    };
  }

  const [evenFrom, evenTo] = f.parity.even;
  const [oddFrom, oddTo] = f.parity.odd;
  const evenWant = ones(cleaned.slice(evenFrom - 1, evenTo)) % 2;
  const oddWant = (ones(cleaned.slice(oddFrom - 1, oddTo)) + 1) % 2;
  const evenGot = Number(cleaned[0]);
  const oddGot = Number(cleaned[cleaned.length - 1]);
  return {
    ok: true,
    format: f.id,
    name: f.name,
    bits: f.bits,
    fields,
    text: cleaned,
    parity: {
      evenOk: evenGot === evenWant,
      oddOk: oddGot === oddWant,
      evenWant,
      evenGot,
      oddWant,
      oddGot,
      ok: evenGot === evenWant && oddGot === oddWant,
    },
  };
}
