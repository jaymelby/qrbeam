/**
 * QRBeam Protocol & Codec Engine (pure ES module, zero DOM dependencies).
 *
 * Supports:
 * - RFC 9285 Base45 (QR Alphanumeric mode, ~29% denser than Base64 Byte mode)
 * - QB1 (legacy Base64) and QB2 (Base45 Alphanumeric) framing
 * - QB1C control frames: ACK and Selective NACK with compact index ranges
 * - QBF experimental Fountain codes (Systematic + Robust Soliton Luby Transform)
 *   with belief-propagation peeling and GF(2) Gaussian fallback for K <= 64
 */

export const BASE45_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';
export const QR_ALPHANUMERIC_RE = /^[0-9A-Z $%*+\-./:]+$/;

const BASE45_MAP = (() => {
  const map = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE45_ALPHABET.length; i++) {
    map[BASE45_ALPHABET.charCodeAt(i)] = i;
  }
  return map;
})();

/* -------------------------------------------------------------------------
 * 1. GENERAL UTILITIES & CRC-32
 * ----------------------------------------------------------------------- */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32Hex(uint8) {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < uint8.length; i++) {
    crc = CRC_TABLE[(crc ^ uint8[i]) & 0xFF] ^ (crc >>> 8);
  }
  return ((crc ^ 0xFFFFFFFF) >>> 0).toString(16).padStart(8, '0');
}

export function hashString32(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

export function defaultFilename() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}-beam.md`;
}

export function sanitizeFilename(name) {
  const cleaned = (name || defaultFilename())
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .trim();
  return cleaned || defaultFilename();
}

export function randomTransferId() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let id = '';
  for (let i = 0; i < 4; i++) {
    id += chars[Math.floor(Math.random() * chars.length)];
  }
  return id;
}

/**
 * Detects whether a message requests a reply via UI toggle, YAML frontmatter,
 * or inline Markdown markers.
 */
export function detectReplyRequested(content, toggleChecked = false) {
  if (toggleChecked) return { requested: true, source: 'toggle' };
  const text = String(content || '');

  const fmMatch = text.match(/^\s*---\r?\n([\s\S]*?)\r?\n---/);
  if (fmMatch) {
    const fmBody = fmMatch[1];
    if (/^(?:reply_requested|expect_reply|request_reply|qrbeam_reply)\s*:\s*(?:true|yes|1)\s*$/im.test(fmBody)) {
      return { requested: true, source: 'frontmatter' };
    }
  }

  if (/<!--\s*(?:qrbeam:reply|reply_requested)\s*-->|\[REPLY_REQUESTED\]/i.test(text)) {
    return { requested: true, source: 'marker' };
  }

  return { requested: false, source: null };
}

/* -------------------------------------------------------------------------
 * 2. BASE64 & RFC 9285 BASE45 CODECS
 * ----------------------------------------------------------------------- */

export function uint8ToBase64(bytes) {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

export function base64ToUint8(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Encodes a Uint8Array into RFC 9285 Base45 (QR Alphanumeric safe).
 */
export function uint8ToBase45(bytes) {
  const out = [];
  const len = bytes.length;
  for (let i = 0; i < len; i += 2) {
    if (i + 1 < len) {
      const v = (bytes[i] << 8) + bytes[i + 1];
      const c = v % 45;
      const d = Math.floor(v / 45) % 45;
      const e = Math.floor(v / 2025);
      out.push(BASE45_ALPHABET[c], BASE45_ALPHABET[d], BASE45_ALPHABET[e]);
    } else {
      const v = bytes[i];
      const c = v % 45;
      const d = Math.floor(v / 45);
      out.push(BASE45_ALPHABET[c], BASE45_ALPHABET[d]);
    }
  }
  return out.join('');
}

/**
 * Decodes an RFC 9285 Base45 string into a Uint8Array with strict validation.
 */
export function base45ToUint8(str) {
  if (typeof str !== 'string') {
    throw new Error('Base45 input must be a string.');
  }
  const len = str.length;
  if (len % 3 === 1) {
    throw new Error(`Invalid Base45 length (${len}).`);
  }

  const out = [];
  for (let i = 0; i < len; i += 3) {
    const cCode = str.charCodeAt(i);
    const dCode = str.charCodeAt(i + 1);
    const c = cCode < 128 ? BASE45_MAP[cCode] : -1;
    const d = dCode < 128 ? BASE45_MAP[dCode] : -1;
    if (c < 0 || d < 0) {
      throw new Error(`Invalid Base45 character at offset ${i}.`);
    }

    if (i + 2 < len) {
      const eCode = str.charCodeAt(i + 2);
      const e = eCode < 128 ? BASE45_MAP[eCode] : -1;
      if (e < 0) {
        throw new Error(`Invalid Base45 character at offset ${i + 2}.`);
      }
      const v = c + d * 45 + e * 2025;
      if (v > 65535) {
        throw new Error(`Base45 triplet overflow at offset ${i}.`);
      }
      out.push((v >>> 8) & 0xFF, v & 0xFF);
    } else {
      const v = c + d * 45;
      if (v > 255) {
        throw new Error(`Base45 trailing pair overflow at offset ${i}.`);
      }
      out.push(v & 0xFF);
    }
  }

  return new Uint8Array(out);
}

/* -------------------------------------------------------------------------
 * 3. GZIP COMPRESSION (WEB STREAMS)
 * ----------------------------------------------------------------------- */

export async function compressBytes(rawBytes) {
  if (typeof CompressionStream === 'function') {
    try {
      const cs = new CompressionStream('gzip');
      const writer = cs.writable.getWriter();
      writer.write(rawBytes);
      writer.close();
      const buf = await new Response(cs.readable).arrayBuffer();
      return { bytes: new Uint8Array(buf), mode: 'z' };
    } catch (_) {
      // Fallback to uncompressed
    }
  }
  return { bytes: rawBytes, mode: 'r' };
}

export async function decompressBytes(bytes, mode) {
  if (mode === 'r') return bytes;
  if (typeof DecompressionStream !== 'function') {
    throw new Error('Browser does not support DecompressionStream("gzip").');
  }
  const ds = new DecompressionStream('gzip');
  const writer = ds.writable.getWriter();
  writer.write(bytes);
  writer.close();
  const buf = await new Response(ds.readable).arrayBuffer();
  return new Uint8Array(buf);
}

/* -------------------------------------------------------------------------
 * 4. QB1 (LEGACY BASE64) & QB2 (BASE45 ALPHANUMERIC) FRAMING
 * ----------------------------------------------------------------------- */

export async function packPayloadBytes(filename, content, options = {}) {
  const payloadObj = {
    f: sanitizeFilename(filename),
    c: content,
  };
  if (options.replyRequested) payloadObj.r = true;
  if (options.inReplyTo) payloadObj.re = String(options.inReplyTo);
  if (options.seq) payloadObj.seq = Number(options.seq);

  const payloadJson = JSON.stringify(payloadObj);
  const rawBytes = new TextEncoder().encode(payloadJson);
  const { bytes: packedBytes, mode } = await compressBytes(rawBytes);
  const crc = crc32Hex(packedBytes);
  const transferId = options.transferId ? String(options.transferId).toUpperCase() : randomTransferId();

  return {
    filename: payloadObj.f,
    transferId,
    crc,
    mode,
    rawBytes,
    packedBytes,
    rawBytesLength: rawBytes.length,
    packedBytesLength: packedBytes.length,
    replyRequested: Boolean(payloadObj.r),
    inReplyTo: payloadObj.re || null,
    seq: payloadObj.seq || null,
  };
}

export async function encodePayload(filename, content, chunkSize = 260, options = {}) {
  const protocol = options.protocol === 'qb1' ? 'qb1' : 'qb2';
  const packed = await packPayloadBytes(filename, content, options);
  const { transferId, crc, mode, packedBytes } = packed;

  let encoded;
  let qrMode;
  const frames = [];

  if (protocol === 'qb1') {
    encoded = uint8ToBase64(packedBytes);
    qrMode = 'Byte';
    const total = Math.max(1, Math.ceil(encoded.length / chunkSize));
    for (let i = 0; i < total; i++) {
      const chunk = encoded.slice(i * chunkSize, (i + 1) * chunkSize);
      frames.push(`QB1|${transferId}|${i}|${total}|${crc}|${mode}|${chunk}`);
    }
  } else {
    encoded = uint8ToBase45(packedBytes);
    qrMode = 'Alphanumeric';
    const crcUpper = crc.toUpperCase();
    const modeUpper = mode.toUpperCase();
    const total = Math.max(1, Math.ceil(encoded.length / chunkSize));
    for (let i = 0; i < total; i++) {
      const chunk = encoded.slice(i * chunkSize, (i + 1) * chunkSize);
      frames.push(`QB2:${transferId}:${i}:${total}:${crcUpper}:${modeUpper}:${chunk}`);
    }
  }

  return {
    protocol,
    qrMode,
    transferId,
    crc,
    mode,
    filename: packed.filename,
    packedBytes,
    rawBytesLength: packed.rawBytesLength,
    packedBytesLength: packed.packedBytesLength,
    replyRequested: packed.replyRequested,
    inReplyTo: packed.inReplyTo,
    seq: packed.seq,
    frames,
  };
}

function splitFirstN(text, delim, count) {
  const parts = [];
  let start = 0;
  for (let i = 0; i < count; i++) {
    const idx = text.indexOf(delim, start);
    if (idx === -1) return null;
    parts.push(text.slice(start, idx));
    start = idx + delim.length;
  }
  parts.push(text.slice(start));
  return parts;
}

/**
 * Parses either a QB1 (Base64) or QB2 (Base45) data frame.
 * Returns null if the text does not match either format.
 */
export function parseDataFrame(text) {
  if (!text || typeof text !== 'string') return null;

  if (text.startsWith('QB1|')) {
    const parts = splitFirstN(text, '|', 6);
    if (!parts) return null;
    const [magic, transferId, idxStr, totalStr, crc, mode, chunk] = parts;
    if (magic !== 'QB1' || !transferId || !crc) return null;
    const index = parseInt(idxStr, 10);
    const total = parseInt(totalStr, 10);
    if (!Number.isInteger(index) || !Number.isInteger(total) || total < 1 || index < 0 || index >= total) {
      return null;
    }
    if (mode !== 'z' && mode !== 'r') return null;
    return {
      protocol: 'qb1',
      transferId: transferId.toUpperCase(),
      index,
      total,
      crc: crc.toLowerCase(),
      mode,
      chunk,
    };
  }

  if (text.startsWith('QB2:')) {
    const parts = splitFirstN(text, ':', 6);
    if (!parts) return null;
    const [magic, transferId, idxStr, totalStr, crcRaw, modeRaw, chunk] = parts;
    if (magic !== 'QB2' || !transferId || !crcRaw) return null;
    const index = parseInt(idxStr, 10);
    const total = parseInt(totalStr, 10);
    if (!Number.isInteger(index) || !Number.isInteger(total) || total < 1 || index < 0 || index >= total) {
      return null;
    }
    const mode = modeRaw.toLowerCase();
    if (mode !== 'z' && mode !== 'r') return null;
    return {
      protocol: 'qb2',
      transferId: transferId.toUpperCase(),
      index,
      total,
      crc: crcRaw.toLowerCase(),
      mode,
      chunk,
    };
  }

  return null;
}

/* -------------------------------------------------------------------------
 * 5. QB1C CONTROL FRAMES: ACK & SELECTIVE NACK WITH INDEX RANGES
 * ----------------------------------------------------------------------- */

export function compressIndexRanges(indices, maxIndices = 40) {
  const unique = [...new Set(indices.filter((n) => Number.isInteger(n) && n >= 0))].sort((a, b) => a - b);
  const sliced = unique.slice(0, maxIndices);
  if (sliced.length === 0) return '';

  const ranges = [];
  let start = sliced[0];
  let end = sliced[0];
  for (let i = 1; i < sliced.length; i++) {
    if (sliced[i] === end + 1) {
      end = sliced[i];
    } else {
      ranges.push(start === end ? `${start}` : `${start}-${end}`);
      start = sliced[i];
      end = sliced[i];
    }
  }
  ranges.push(start === end ? `${start}` : `${start}-${end}`);
  return ranges.join(',');
}

export function expandIndexRanges(rangeStr, maxTotal = 10000) {
  if (!rangeStr || typeof rangeStr !== 'string') return [];
  const result = new Set();
  const segments = rangeStr.split(',');
  for (const seg of segments) {
    const trimmed = seg.trim();
    if (!trimmed) continue;
    const dash = trimmed.indexOf('-');
    if (dash === -1) {
      const n = parseInt(trimmed, 10);
      if (Number.isInteger(n) && n >= 0 && n < maxTotal) result.add(n);
    } else {
      const a = parseInt(trimmed.slice(0, dash), 10);
      const b = parseInt(trimmed.slice(dash + 1), 10);
      if (Number.isInteger(a) && Number.isInteger(b) && a >= 0 && b >= a && b - a <= maxTotal) {
        for (let i = a; i <= b && i < maxTotal; i++) {
          result.add(i);
        }
      }
    }
  }
  return [...result].sort((a, b) => a - b);
}

export function buildAckFrame(transferId, crc, nextState) {
  const state = nextState === 'WAIT' ? 'WAIT' : 'DONE';
  return `QB1C|ACK|${String(transferId).toUpperCase()}|${String(crc).toLowerCase()}|${state}`;
}

export function buildNackFrame(transferId, crc, missingIndices, maxIndices = 40) {
  const ranges = compressIndexRanges(missingIndices, maxIndices);
  return `QB1C|NACK|${String(transferId).toUpperCase()}|${String(crc).toLowerCase()}|${ranges}`;
}

export function parseControlFrame(text) {
  if (!text || typeof text !== 'string' || !text.startsWith('QB1C|')) return null;
  const parts = text.split('|');
  if (parts.length !== 5) return null;
  const [magic, kind, transferId, crc, payload] = parts;
  if (magic !== 'QB1C' || !transferId || !crc) return null;

  if (kind === 'ACK') {
    if (payload !== 'WAIT' && payload !== 'DONE') return null;
    return {
      kind: 'ACK',
      transferId: transferId.toUpperCase(),
      crc: crc.toLowerCase(),
      nextState: payload,
    };
  }

  if (kind === 'NACK') {
    const missing = expandIndexRanges(payload);
    if (missing.length === 0) return null;
    return {
      kind: 'NACK',
      transferId: transferId.toUpperCase(),
      crc: crc.toLowerCase(),
      missing,
    };
  }

  return null;
}

/* -------------------------------------------------------------------------
 * 6. EXPERIMENTAL FOUNTAIN CODES (QBF: SYSTEMATIC + LUBY TRANSFORM)
 * ----------------------------------------------------------------------- */

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildRobustSolitonCdf(k, c = 0.08, delta = 0.05) {
  const rho = new Float64Array(k + 1);
  rho[1] = 1 / k;
  for (let d = 2; d <= k; d++) {
    rho[d] = 1 / (d * (d - 1));
  }

  const R = Math.max(1, c * Math.log(Math.max(2, k / delta)) * Math.sqrt(k));
  const tau = new Float64Array(k + 1);
  const threshold = Math.max(1, Math.min(k, Math.floor(k / R)));
  for (let d = 1; d < threshold; d++) {
    tau[d] = R / (d * k);
  }
  tau[threshold] = (R * Math.log(Math.max(1.01, R / delta))) / k;

  const mu = new Float64Array(k + 1);
  let total = 0;
  for (let d = 1; d <= k; d++) {
    mu[d] = rho[d] + tau[d];
    total += mu[d];
  }

  // Normalize and enforce small-degree mixing floor (8% deg-1, 35% deg-2)
  const probs = new Float64Array(k + 1);
  for (let d = 1; d <= k; d++) {
    probs[d] = mu[d] / total;
  }
  if (probs[1] < 0.08) probs[1] = 0.08;
  if (k >= 2 && probs[2] < 0.35) probs[2] = 0.35;

  let norm = 0;
  for (let d = 1; d <= k; d++) norm += probs[d];
  const cdf = new Float64Array(k + 1);
  let acc = 0;
  for (let d = 1; d <= k; d++) {
    acc += probs[d] / norm;
    cdf[d] = acc;
  }
  cdf[k] = 1;
  return cdf;
}

const SOLITON_CDF_CACHE = new Map();

function getSolitonCdf(k) {
  let cdf = SOLITON_CDF_CACHE.get(k);
  if (!cdf) {
    cdf = buildRobustSolitonCdf(k);
    if (SOLITON_CDF_CACHE.size > 32) SOLITON_CDF_CACHE.clear();
    SOLITON_CDF_CACHE.set(k, cdf);
  }
  return cdf;
}

/**
 * Deterministic source-block index selection for a QBF packet.
 * Seeds 0..k-1 are systematic (single block [seed]).
 */
export function sampleLtIndices(seed, k, transferIdHash = 0) {
  if (k <= 1) return [0];
  if (seed < k) return [seed];

  if (k === 2) {
    const slot = (seed - k) % 3;
    if (slot === 0) return [0, 1];
    if (slot === 1) return [0];
    return [1];
  }

  const rng = mulberry32(((seed * 2654435761) ^ transferIdHash ^ 0x9E3779B9) >>> 0);
  const cdf = getSolitonCdf(k);
  const u = rng();
  let degree = 1;
  while (degree < k && u > cdf[degree]) {
    degree++;
  }

  // Partial Fisher-Yates / Set sampling without duplicates
  const chosen = [];
  if (degree >= k) {
    for (let i = 0; i < k; i++) chosen.push(i);
    return chosen;
  }
  const seen = new Set();
  while (seen.size < degree) {
    const idx = Math.floor(rng() * k);
    if (!seen.has(idx)) {
      seen.add(idx);
      chosen.push(idx);
    }
  }
  return chosen;
}

export class FountainEncoder {
  constructor(packedBytes, { transferId, crc, mode, blockSize }) {
    this.packedBytes = packedBytes;
    this.totalLen = packedBytes.length;
    this.transferId = String(transferId).toUpperCase();
    this.crc = String(crc).toLowerCase();
    this.crcUpper = this.crc.toUpperCase();
    this.mode = String(mode).toLowerCase();
    this.modeUpper = this.mode.toUpperCase();
    this.blockSize = Math.max(16, Math.floor(blockSize || 160));
    this.k = Math.max(1, Math.ceil(this.totalLen / this.blockSize));
    this.idHash = hashString32(this.transferId);
    this.seedCursor = 0;

    // Pre-slice source blocks padded with zeros to uniform blockSize
    this.blocks = new Array(this.k);
    for (let i = 0; i < this.k; i++) {
      const block = new Uint8Array(this.blockSize);
      const start = i * this.blockSize;
      const end = Math.min(this.totalLen, start + this.blockSize);
      if (start < end) {
        block.set(packedBytes.subarray(start, end), 0);
      }
      this.blocks[i] = block;
    }
  }

  frameAt(seed) {
    const indices = sampleLtIndices(seed, this.k, this.idHash);
    const out = new Uint8Array(this.blockSize);
    for (let j = 0; j < indices.length; j++) {
      const src = this.blocks[indices[j]];
      for (let b = 0; b < this.blockSize; b++) {
        out[b] ^= src[b];
      }
    }
    const payload = uint8ToBase45(out);
    return `QBF:${this.transferId}:${seed}:${this.k}:${this.totalLen}:${this.crcUpper}:${this.modeUpper}:${payload}`;
  }

  nextFrame() {
    const seed = this.seedCursor++;
    return this.frameAt(seed);
  }
}

/**
 * Parses a QBF Fountain frame (pure QR Alphanumeric).
 */
export function parseFountainFrame(text) {
  if (!text || typeof text !== 'string' || !text.startsWith('QBF:')) return null;
  const parts = splitFirstN(text, ':', 7);
  if (!parts) return null;
  const [magic, transferId, seedStr, kStr, lenStr, crcRaw, modeRaw, chunk] = parts;
  if (magic !== 'QBF' || !transferId || !crcRaw) return null;

  const seed = parseInt(seedStr, 10);
  const k = parseInt(kStr, 10);
  const totalLen = parseInt(lenStr, 10);
  if (!Number.isInteger(seed) || seed < 0) return null;
  if (!Number.isInteger(k) || k < 1 || k > 4096) return null;
  if (!Number.isInteger(totalLen) || totalLen < 0) return null;

  const mode = modeRaw.toLowerCase();
  if (mode !== 'z' && mode !== 'r') return null;

  return {
    protocol: 'qbf',
    transferId: transferId.toUpperCase(),
    seed,
    k,
    totalLen,
    crc: crcRaw.toLowerCase(),
    mode,
    chunk,
  };
}

export class FountainDecoder {
  constructor({ transferId, k, totalLen, crc, mode }) {
    this.transferId = String(transferId).toUpperCase();
    this.k = k;
    this.totalLen = totalLen;
    this.crc = String(crc).toLowerCase();
    this.mode = String(mode).toLowerCase();
    this.idHash = hashString32(this.transferId);

    this.blockSize = null;
    this.solved = new Array(k).fill(null);
    this.solvedCount = 0;
    this.pending = [];
    this.seenSeeds = new Set();
    this.packetsReceived = 0;
  }

  _xorInto(target, src) {
    for (let i = 0; i < target.length; i++) {
      target[i] ^= src[i];
    }
  }

  _peel(initialQueue) {
    const queue = initialQueue;
    while (queue.length > 0) {
      const { idx, data } = queue.shift();
      if (this.solved[idx] !== null) continue;
      this.solved[idx] = data;
      this.solvedCount++;

      // Reduce all pending equations containing idx
      const remaining = [];
      for (let i = 0; i < this.pending.length; i++) {
        const eq = this.pending[i];
        if (eq.indices.has(idx)) {
          eq.indices.delete(idx);
          this._xorInto(eq.data, data);
        }
        if (eq.indices.size === 1) {
          const [lastIdx] = eq.indices;
          if (this.solved[lastIdx] === null) {
            queue.push({ idx: lastIdx, data: eq.data });
          }
        } else if (eq.indices.size > 1) {
          remaining.push(eq);
        }
      }
      this.pending = remaining;
    }
  }

  /**
   * Compact GF(2) Gauss-Jordan fallback using BigInt bitmasks when K <= 64.
   * Allows small/medium transfers to finish in the exact theoretical minimum packets.
   */
  _tryGaussianSolve() {
    if (this.k > 64 || this.solvedCount >= this.k) return;
    if (this.solvedCount + this.pending.length < this.k) return;
    if (this.blockSize === null) return;

    const rows = [];
    for (let i = 0; i < this.pending.length; i++) {
      const eq = this.pending[i];
      let mask = 0n;
      for (const idx of eq.indices) {
        mask |= (1n << BigInt(idx));
      }
      if (mask === 0n) continue;
      rows.push({ mask, data: eq.data.slice() });
    }

    const pivotRowByCol = new Map();
    for (let col = 0; col < this.k; col++) {
      if (this.solved[col] !== null) continue;
      const bit = 1n << BigInt(col);
      let pivotIdx = -1;
      for (let r = 0; r < rows.length; r++) {
        if ((rows[r].mask & bit) !== 0n && !rows[r].used) {
          pivotIdx = r;
          break;
        }
      }
      if (pivotIdx === -1) continue;

      const pivot = rows[pivotIdx];
      pivot.used = true;
      pivotRowByCol.set(col, pivot);

      // Eliminate column across all other rows
      for (let r = 0; r < rows.length; r++) {
        if (r === pivotIdx) continue;
        if ((rows[r].mask & bit) !== 0n) {
          rows[r].mask ^= pivot.mask;
          this._xorInto(rows[r].data, pivot.data);
        }
      }
    }

    const newlySolved = [];
    for (const [col, row] of pivotRowByCol.entries()) {
      const bit = 1n << BigInt(col);
      if (row.mask === bit && this.solved[col] === null) {
        newlySolved.push({ idx: col, data: row.data });
      }
    }
    if (newlySolved.length > 0) {
      this._peel(newlySolved);
    }
  }

  addFrame(frame) {
    if (!frame || frame.transferId !== this.transferId) return false;
    if (this.seenSeeds.has(frame.seed)) return false;
    this.seenSeeds.add(frame.seed);
    this.packetsReceived++;

    const rawBlock = base45ToUint8(frame.chunk);
    if (this.blockSize === null) {
      this.blockSize = rawBlock.length;
    } else if (rawBlock.length !== this.blockSize) {
      return false;
    }

    if (this.isComplete()) return true;

    const idxArr = sampleLtIndices(frame.seed, this.k, this.idHash);
    const data = rawBlock.slice();
    const indices = new Set();
    for (let i = 0; i < idxArr.length; i++) {
      const idx = idxArr[i];
      if (this.solved[idx] !== null) {
        this._xorInto(data, this.solved[idx]);
      } else {
        indices.add(idx);
      }
    }

    if (indices.size === 1) {
      const [onlyIdx] = indices;
      this._peel([{ idx: onlyIdx, data }]);
    } else if (indices.size > 1) {
      this.pending.push({ indices, data });
    }

    if (!this.isComplete() && this.k <= 64 && this.solvedCount + this.pending.length >= this.k) {
      this._tryGaussianSolve();
    }

    return true;
  }

  isComplete() {
    return this.solvedCount === this.k;
  }

  getProgress() {
    return {
      solved: this.solvedCount,
      k: this.k,
      pending: this.pending.length,
      packetsReceived: this.packetsReceived,
    };
  }

  assembleBytes() {
    if (!this.isComplete()) {
      throw new Error(`Fountain decode incomplete (${this.solvedCount}/${this.k}).`);
    }
    const out = new Uint8Array(this.totalLen);
    let offset = 0;
    for (let i = 0; i < this.k && offset < this.totalLen; i++) {
      const block = this.solved[i];
      const copyLen = Math.min(block.length, this.totalLen - offset);
      out.set(block.subarray(0, copyLen), offset);
      offset += copyLen;
    }
    return out;
  }
}
