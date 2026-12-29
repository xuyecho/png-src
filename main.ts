// png-squeeze encoder v1: lossless PNG writer for 1280x720 RGBA screenshots.
// Strategy: colour-type reduction (palette / grey / tRNS key), per-row filter
// choice (fixed / minsum / pairs / brute-force by zlib), zlib level 9 output.
// Plain JavaScript in a .ts file (erasable syntax only, Node 22 type stripping).
import { inflateSync, deflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------- CRC-32 (PNG) ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------- PNG writer ----------
function pngOf(chunks) {
  let size = 8;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  new DataView(d.buffer).setUint32(0, width);
  new DataView(d.buffer).setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------- PNG decoder (input is a stored colour-type-6 PNG) ----------
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0, height = 0, colourType = 6;
  const idat = [];
  while (at + 12 <= bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0); height = dv.getUint32(4); colourType = data[9];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  if (colourType !== 6) throw new Error('unexpected input colour type ' + colourType);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) rgba.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (i >= 4 ? rgba[o + i - 4] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (y > 0 ? rgba[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (((i >= 4 ? rgba[o + i - 4] : 0) + (y > 0 ? rgba[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= 4 ? rgba[o + i - 4] : 0;
        const b = y > 0 ? rgba[p + i] : 0;
        const c = y > 0 && i >= 4 ? rgba[p + i - 4] : 0;
        rgba[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  return { rgba, width, height };
}
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// ---------- Image analysis ----------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
    });
  }
  return { opaque, grey, colours };
}

// One fully transparent value (grey or RGB) usable as a tRNS key, or null.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0, tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns, order };
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------- Filtering ----------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}

// Filtered raw data for a form under a choice: fixed type, 'minsum', 'pairs' or 'brute'.
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  for (let t = 0; t < 5; t++) trial[t][0] = t;
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') {
        cost = 0; stamp++;
        const row = trial[t].subarray(1);
        for (let i = 1; i < row.length; i++) {
          const pair = (row[i - 1] << 8) | row[i];
          if (seen[pair] !== stamp) { seen[pair] = stamp; cost++; }
        }
      } else {
        const before = raw.subarray(Math.max(0, at - 32768), at);
        cost = deflateSync(trial[t], before.length === 0
          ? { level: 4, memLevel: 9 }
          : { level: 4, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

// Optimal-parse DEFLATE encoder (zopfli-style), written from scratch for png-squeeze.
// Input: raw filtered bytes. Output: a complete zlib stream (0x78DA header + deflate + adler32).
// Design: hash-chain LZ77 match search (cached per block) -> greedy lazy parse for stats ->
// length-limited Huffman -> DP optimal parse (length-symbol boundary lengths only) ->
// rebuild Huffman from the DP parse -> DP again -> emit dynamic (or fixed) Huffman blocks
// of ~128 KiB input each. Deterministic: no clock, no randomness, fixed tie-breaking.

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
// Largest length in each length-symbol range: the only lengths a DP needs to try
// (within one range the bit cost is identical, so the longest dominates).
const LEN_ENDS = [3, 4, 5, 6, 7, 8, 9, 10, 12, 14, 16, 18, 22, 26, 30, 34, 42, 50, 58, 66, 82, 98, 114, 130, 162, 194, 226, 257, 258];
const MAX_MATCH = 258;
const MAX_DIST = 32768;
const BLOCK = 524288;
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

const LEN_SYM = new Uint16Array(259); // length symbols run to 285: must NOT be Uint8
const LEN_EXT = new Uint8Array(259);
for (let i = 0; i < 29; i++) {
  const hi = i === 28 ? 258 : LEN_BASE[i + 1] - 1;
  for (let l = LEN_BASE[i]; l <= hi; l++) { LEN_SYM[l] = 257 + i; LEN_EXT[l] = LEN_EXTRA[i]; }
}
const DIST_SYM = new Uint8Array(32769);
const DIST_EXT = new Uint8Array(32769);
for (let i = 0; i < 30; i++) {
  const hi = i === 29 ? 32768 : DIST_BASE[i + 1] - 1;
  for (let d = DIST_BASE[i]; d <= hi; d++) { DIST_SYM[d] = i; DIST_EXT[d] = DIST_EXTRA[i]; }
}

function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------- length-limited Huffman code lengths (zlib gen_bitlen style) ----------
// freq: Int32Array. Returns Int32Array of bit lengths (0 = unused), each <= maxBits.
// Deterministic: all ties broken by symbol index.
function buildLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Int32Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) { lengths[syms[0]] = 1; return lengths; }
  syms.sort((a, b) => (freq[a] - freq[b]) || (a - b));
  const m = syms.length;
  const nodeFreq = new Float64Array(2 * m);
  const nodeLeft = new Int32Array(2 * m);
  const nodeRight = new Int32Array(2 * m);
  for (let i = 0; i < m; i++) nodeFreq[i] = freq[syms[i]];
  let li = 0, ii = m, nodeCount = m;
  const take = () => {
    const lAvail = li < m;
    const iAvail = ii < nodeCount;
    if (lAvail && (!iAvail || nodeFreq[li] < nodeFreq[ii] || (nodeFreq[li] === nodeFreq[ii] && li < ii))) return li++;
    return ii++;
  };
  let root = 0;
  for (let k = 0; k < m - 1; k++) {
    const a = take(), b = take();
    const id = nodeCount++;
    nodeFreq[id] = nodeFreq[a] + nodeFreq[b];
    nodeLeft[id] = a; nodeRight[id] = b;
    root = id;
  }
  const depth = new Int32Array(nodeCount);
  const stack = [root];
  while (stack.length) {
    const id = stack.pop();
    if (id >= m) {
      depth[nodeLeft[id]] = depth[id] + 1;
      depth[nodeRight[id]] = depth[id] + 1;
      stack.push(nodeLeft[id], nodeRight[id]);
    }
  }
  const blCount = new Int32Array(maxBits + 2);
  let overflow = 0;
  for (let i = 0; i < m; i++) {
    const d = depth[i];
    if (d > maxBits) { overflow++; blCount[maxBits]++; }
    else blCount[d]++;
  }
  while (overflow > 0) {
    let bits = maxBits - 1;
    while (bits > 0 && blCount[bits] === 0) bits--;
    if (bits === 0) break; // cannot happen for our symbol counts; guard anyway
    blCount[bits]--; blCount[bits + 1] += 2; blCount[maxBits]--; overflow -= 2;
  }
  const byFreq = [...syms].sort((a, b) => (freq[b] - freq[a]) || (a - b));
  let idx = 0;
  for (let len = 1; len <= maxBits; len++) {
    for (let k = 0; k < blCount[len]; k++) lengths[byFreq[idx++]] = len;
  }
  return lengths;
}

// A valid Huffman code needs at least two symbols with a length.
function ensureTwo(lengths) {
  let cnt = 0, first = -1;
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) { cnt++; if (first < 0) first = i; }
  if (cnt === 0) { lengths[0] = 1; lengths[1] = 1; }
  else if (cnt === 1) { lengths[first] = 1; lengths[first === 0 ? 1 : 0] = 1; }
}

function canonicalCodes(lengths) {
  const n = lengths.length;
  let maxLen = 0;
  for (let i = 0; i < n; i++) if (lengths[i] > maxLen) maxLen = lengths[i];
  const blCount = new Int32Array(maxLen + 1);
  for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const l = lengths[i];
    if (l > 0) codes[i] = nextCode[l]++;
  }
  return { codes, lengths };
}

function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}

// ---------- bit writer ----------
class BitWriter {
  constructor(cap) {
    this.buf = new Uint8Array(cap);
    this.pos = 0;
    this.acc = 0;
    this.nbits = 0;
  }
  grow() {
    const nb = new Uint8Array(this.buf.length * 2);
    nb.set(this.buf.subarray(0, this.pos));
    this.buf = nb;
  }
  writeBits(value, len) {
    this.acc |= (value << this.nbits) >>> 0;
    this.nbits += len;
    while (this.nbits >= 8) {
      if (this.pos >= this.buf.length) this.grow();
      this.buf[this.pos++] = this.acc & 0xff;
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  writeCode(code, len) { this.writeBits(reverseBits(code, len), len); }
  alignByte() {
    if (this.nbits > 0) {
      if (this.pos >= this.buf.length) this.grow();
      this.buf[this.pos++] = this.acc & 0xff;
      this.acc = 0; this.nbits = 0;
    }
  }
  bytes() { return this.buf.subarray(0, this.pos); }
}

// Fixed Huffman tables.
const FIXED_LIT_LEN = new Int32Array(288);
const FIXED_DIST_LEN = new Int32Array(30);
let FIXED_LIT_CODE, FIXED_DIST_CODE;
{
  for (let i = 0; i < 144; i++) FIXED_LIT_LEN[i] = 8;
  for (let i = 144; i < 256; i++) FIXED_LIT_LEN[i] = 9;
  for (let i = 256; i < 280; i++) FIXED_LIT_LEN[i] = 7;
  for (let i = 280; i < 288; i++) FIXED_LIT_LEN[i] = 8;
  FIXED_LIT_CODE = canonicalCodes(FIXED_LIT_LEN);
  FIXED_DIST_LEN.fill(5);
  FIXED_DIST_CODE = canonicalCodes(FIXED_DIST_LEN);
}

// ---------- LZ77 match search ----------
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
function hash3(d, p) {
  return (Math.imul(((d[p] << 16) ^ (d[p + 1] << 8) ^ d[p + 2]) >>> 0, 2654435761) >>> (32 - HASH_BITS)) >>> 0;
}

function matchLen(data, a, b, maxL) {
  let l = 0;
  while (l + 4 <= maxL) {
    if (data[a + l] !== data[b + l]) return l;
    if (data[a + l + 1] !== data[b + l + 1]) return l + 1;
    if (data[a + l + 2] !== data[b + l + 2]) return l + 2;
    if (data[a + l + 3] !== data[b + l + 3]) return l + 3;
    l += 4;
  }
  while (l < maxL && data[a + l] === data[b + l]) l++;
  return l;
}

// Exact bit cost of a parse under given code lengths.
function parseBits(parse, litLen, distLen) {
  let bits = 0;
  for (let i = 0; i < parse.syms.length; i++) {
    const s = parse.syms[i];
    bits += litLen[s];
    if (s >= 257) {
      bits += LEN_EXTRA[s - 257];
      const d = parse.dists[i];
      bits += distLen[DIST_SYM[d]] + DIST_EXT[d];
    }
  }
  bits += litLen[256];
  return bits;
}

// ---------- one block ----------
function encodeBlock(data, start, end, head, prev, bw, isLast) {
  const n = end - start;
  const len1 = new Uint16Array(n);
  const dist1 = new Uint16Array(n);
  const len2 = new Uint16Array(n);
  const dist2 = new Uint16Array(n);

  // Pass A: match search at every position; insert each position into the hash chains.
  let prevLong = 0;
  for (let p = start; p < end; p++) {
    if (p + 3 <= end) {
      const h = hash3(data, p);
      let cur = head[h];
      const maxL = Math.min(MAX_MATCH, end - p);
      let bestLen = 2, bestDist = 0, shortLen = 2, shortDist = 0;
      const maxChain = 512;
      let chain = 0;
      while (cur !== -1 && chain < maxChain) {
        const dist = p - cur;
        if (dist > MAX_DIST) break;
        // Quick check (zlib's longest_match trick): a candidate whose byte at
        // bestLen differs cannot beat the best match found so far; skip the
        // full compare. Makes deep chains affordable.
        if (bestLen >= 3 && bestLen < maxL && data[cur + bestLen] !== data[p + bestLen]) {
          cur = prev[cur];
          chain++;
          continue;
        }
        const l = matchLen(data, cur, p, maxL);
        if (l > bestLen) {
          bestLen = l; bestDist = dist;
          if (l >= maxL) break;
        }
        if (dist <= 1024 && l > shortLen) { shortLen = l; shortDist = dist; }
        cur = prev[cur];
        chain++;
      }
      const i = p - start;
      len1[i] = bestLen >= 3 ? bestLen : 0;
      dist1[i] = bestDist;
      len2[i] = shortLen >= 3 && shortDist !== bestDist ? shortLen : 0;
      dist2[i] = shortDist;
      prevLong = bestLen;
      prev[p] = head[h];
      head[h] = p;
    } else {
      prevLong = 0;
    }
  }

  // Symbols the DP may need a code for: every literal byte present, every length /
  // distance symbol any cached match uses. (Greedy/DP parses might never emit some of
  // them, but their frequency must be >= 1 or the DP cannot consider them.)
  const needLit = new Uint8Array(288);
  const needDist = new Uint8Array(30);
  for (let i = 0; i < n; i++) needLit[data[start + i]] = 1;
  for (let i = 0; i < n; i++) {
    if (len1[i] >= 3) { needLit[LEN_SYM[len1[i]]] = 1; needDist[DIST_SYM[dist1[i]]] = 1; }
    if (len2[i] >= 3) { needLit[LEN_SYM[len2[i]]] = 1; needDist[DIST_SYM[dist2[i]]] = 1; }
  }
  needLit[256] = 1;
  const smooth = (lf, df) => {
    for (let i = 0; i < 288; i++) if (needLit[i] && lf[i] === 0) lf[i] = 1;
    for (let i = 0; i < 30; i++) if (needDist[i] && df[i] === 0) df[i] = 1;
  };

  // Pass B: greedy lazy parse from the cache -> frequencies for the first Huffman.
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(30);
  {
    let p = 0;
    while (p < n) {
      const l = len1[p];
      if (l >= 3) {
        const lNext = p + 1 < n ? len1[p + 1] : 0;
        if (lNext > l) { litFreq[data[start + p]]++; p++; continue; }
        litFreq[LEN_SYM[l]]++;
        distFreq[DIST_SYM[dist1[p]]]++;
        p += l;
      } else {
        litFreq[data[start + p]]++;
        p++;
      }
    }
  }
  litFreq[256]++;
  smooth(litFreq, distFreq);

  // DP optimal parse with given code lengths.
  const dpParse = (litLen, distLen) => {
    const litCost = new Float64Array(288);
    const distCost = new Float64Array(30);
    for (let i = 0; i < 288; i++) litCost[i] = litLen[i] === 0 ? Infinity : litLen[i];
    for (let i = 0; i < 30; i++) distCost[i] = distLen[i] === 0 ? Infinity : distLen[i];
    const cost = new Float64Array(n + 1).fill(Infinity);
    const backLen = new Int32Array(n + 1);
    const backDist = new Int32Array(n + 1);
    cost[0] = 0;
    for (let p = 0; p < n; p++) {
      const c = cost[p];
      if (c === Infinity) continue;
      const lc = c + litCost[data[start + p]];
      if (lc < cost[p + 1]) { cost[p + 1] = lc; backLen[p + 1] = 1; backDist[p + 1] = 0; }
      for (let m = 0; m < 2; m++) {
        const ml = m === 0 ? len1[p] : len2[p];
        const md = m === 0 ? dist1[p] : dist2[p];
        if (ml < 3 || md === 0) continue;
        const base = c + distCost[DIST_SYM[md]] + DIST_EXT[md];
        for (let e = 0; e < LEN_ENDS.length; e++) {
          let L = LEN_ENDS[e];
          if (L > ml) L = ml;
          const nc = base + litCost[LEN_SYM[L]] + LEN_EXT[L];
          if (nc < cost[p + L]) { cost[p + L] = nc; backLen[p + L] = L; backDist[p + L] = md; }
          if (L === ml) break;
        }
      }
    }
    const syms = [], lens = [], dists = [];
    let p = n;
    while (p > 0) {
      const L = backLen[p];
      if (L === 1) { syms.push(data[start + p - 1]); lens.push(0); dists.push(0); p -= 1; }
      else { syms.push(LEN_SYM[L]); lens.push(L); dists.push(backDist[p]); p -= L; }
    }
    syms.reverse(); lens.reverse(); dists.reverse();
    return { syms, lens, dists };
  };

  // Iteration 1: Huffman from greedy stats, then DP.
  let litLen = buildLengths(litFreq, 15);
  let distLen = buildLengths(distFreq, 15);
  ensureTwo(litLen);
  ensureTwo(distLen);
  let parse = dpParse(litLen, distLen);
  // Iteration 2: rebuild Huffman from the DP parse, parse again.
  {
    const lf = new Int32Array(288);
    const df = new Int32Array(30);
    for (let i = 0; i < parse.syms.length; i++) {
      lf[parse.syms[i]]++;
      if (parse.dists[i] > 0) df[DIST_SYM[parse.dists[i]]]++;
    }
    lf[256]++;
    smooth(lf, df);
    litLen = buildLengths(lf, 15);
    distLen = buildLengths(df, 15);
    ensureTwo(litLen);
    ensureTwo(distLen);
    parse = dpParse(litLen, distLen);
  }

  // Final code lengths from the final parse's frequencies.
  const litFreqF = new Int32Array(288);
  const distFreqF = new Int32Array(30);
  for (let i = 0; i < parse.syms.length; i++) {
    litFreqF[parse.syms[i]]++;
    if (parse.dists[i] > 0) distFreqF[DIST_SYM[parse.dists[i]]]++;
  }
  litFreqF[256]++;
  smooth(litFreqF, distFreqF);
  const litLenF = buildLengths(litFreqF, 15);
  const distLenF = buildLengths(distFreqF, 15);
  ensureTwo(litLenF);
  ensureTwo(distLenF);

  // Dynamic vs fixed: exact bit costs.
  const fixBits = parseBits(parse, FIXED_LIT_LEN, FIXED_DIST_LEN);
  // Build the dynamic header structures and count its exact bits.
  let hlit = 286, hdist = 30;
  while (hlit > 257 && litLenF[hlit - 1] === 0) hlit--;
  while (hdist > 1 && distLenF[hdist - 1] === 0) hdist--;
  const seq = [];
  for (let i = 0; i < hlit; i++) seq.push(litLenF[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLenF[i]);
  const clSyms = [], clExtra = [];
  {
    let i = 0;
    while (i < seq.length) {
      const v = seq[i];
      let run = 1;
      while (i + run < seq.length && seq[i + run] === v) run++;
      const run0 = run;
      if (v === 0) {
        while (run >= 11) { const t = Math.min(run, 138); clSyms.push(18); clExtra.push(t - 11); run -= t; }
        if (run >= 3) { clSyms.push(17); clExtra.push(run - 3); run = 0; }
        while (run > 0) { clSyms.push(0); clExtra.push(0); run--; }
      } else {
        clSyms.push(v); clExtra.push(0); run--;
        while (run >= 3) { const t = Math.min(run, 6); clSyms.push(16); clExtra.push(t - 3); run -= t; }
        while (run > 0) { clSyms.push(v); clExtra.push(0); run--; }
      }
      i += run0;
    }
  }
  const clFreq = new Int32Array(19);
  for (const s of clSyms) clFreq[s]++;
  const clLen = buildLengths(clFreq, 7);
  ensureTwo(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  let headerBits = 14 + hclen * 3;
  for (let i = 0; i < clSyms.length; i++) {
    headerBits += clLen[clSyms[i]];
    if (clSyms[i] === 16) headerBits += 2;
    else if (clSyms[i] === 17) headerBits += 3;
    else if (clSyms[i] === 18) headerBits += 7;
  }
  const dynBits = parseBits(parse, litLenF, distLenF) + headerBits;
  const useDynamic = dynBits < fixBits;

  // Emit.
  bw.writeBits(isLast ? 1 : 0, 1);
  let litCode, distCode;
  if (useDynamic) {
    bw.writeBits(2, 2);
    const clCode = canonicalCodes(clLen);
    bw.writeBits(hlit - 257, 5);
    bw.writeBits(hdist - 1, 5);
    bw.writeBits(hclen - 4, 4);
    for (let i = 0; i < hclen; i++) bw.writeBits(clLen[CL_ORDER[i]], 3);
    for (let i = 0; i < clSyms.length; i++) {
      bw.writeCode(clCode.codes[clSyms[i]], clLen[clSyms[i]]);
      if (clSyms[i] === 16) bw.writeBits(clExtra[i], 2);
      else if (clSyms[i] === 17) bw.writeBits(clExtra[i], 3);
      else if (clSyms[i] === 18) bw.writeBits(clExtra[i], 7);
    }
    litCode = canonicalCodes(litLenF);
    distCode = canonicalCodes(distLenF);
  } else {
    bw.writeBits(1, 2);
    litCode = FIXED_LIT_CODE;
    distCode = FIXED_DIST_CODE;
  }
  for (let i = 0; i < parse.syms.length; i++) {
    const s = parse.syms[i];
    bw.writeCode(litCode.codes[s], litCode.lengths[s]);
    if (s >= 257) {
      const len = parse.lens[i];
      bw.writeBits(len - LEN_BASE[s - 257], LEN_EXTRA[s - 257]);
      const d = parse.dists[i];
      const ds = DIST_SYM[d];
      bw.writeCode(distCode.codes[ds], distCode.lengths[ds]);
      bw.writeBits(d - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  bw.writeCode(litCode.codes[256], litCode.lengths[256]);
}

function deflateOptimal(data) {
  const bw = new BitWriter(data.length + 1024);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(data.length).fill(-1);
  const nBlocks = Math.max(1, Math.ceil(data.length / BLOCK));
  for (let b = 0; b < nBlocks; b++) {
    const start = b * BLOCK;
    const end = Math.min(data.length, start + BLOCK);
    encodeBlock(data, start, end, head, prev, bw, b === nBlocks - 1);
  }
  bw.alignByte();
  const body = bw.bytes();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78; out[1] = 0xda;
  out.set(body, 2);
  new DataView(out.buffer).setUint32(2 + body.length, adler32(data));
  return out;
}

// ---------- Encode one image ----------
function encode(rgba, width, height) {
  const forms = formsOf(rgba);
  let best = null;
  for (const form of forms) {
    const size = height * (width * form.bpp + 1);
    const chunks = (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
    const choices = form.colourType === 3
      ? (form.order === 'count' ? [0] : [0, 'minsum', 'brute'])
      : [0, 1, 2, 4, 'minsum', 'pairs', 'brute'];
    for (const choice of choices) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        best = { form, data, bytes, chunks };
      }
    }
  }
  const zlib = deflateOptimal(best.data);
  const chunks = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', new Uint8Array(zlib)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------- Main: one run over the whole set ----------
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encode(image.rgba, image.width, image.height));
}
