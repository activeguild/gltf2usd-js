// LZ4 block compression (the format USDC uses for its compressed sections). Only the
// encoder is needed. Written from the LZ4 block format description; greedy matching with a
// single-entry hash table, like LZ4's fast mode.

const MIN_MATCH = 4;
const LAST_LITERALS = 5;  // the last 5 bytes of a block are always literals
const MATCH_LIMIT = 12;   // no match may start within the last 12 bytes
const MAX_DISTANCE = 0xffff;
const HASH_BITS = 14;

/** @param {Uint8Array} src @returns {Uint8Array} one LZ4 block (no frame header, no size) */
export function lz4Compress(src) {
  const n = src.length;
  const out = new Uint8Array(n + Math.ceil(n / 255) + 16);
  const table = new Int32Array(1 << HASH_BITS).fill(-1);
  const read32 = (i) => src[i] | (src[i + 1] << 8) | (src[i + 2] << 16) | (src[i + 3] << 24);
  let o = 0;
  let anchor = 0; // first literal not written yet

  const writeLength = (rest) => {
    for (; rest >= 255; rest -= 255) out[o++] = 255;
    out[o++] = rest;
  };
  /** One sequence: literals [anchor, end), then a match (matchLength 0: the final literals). */
  const sequence = (end, distance, matchLength) => {
    const literals = end - anchor;
    const extra = matchLength ? matchLength - MIN_MATCH : 0;
    out[o++] = (Math.min(literals, 15) << 4) | Math.min(extra, 15);
    if (literals >= 15) writeLength(literals - 15);
    out.set(src.subarray(anchor, end), o);
    o += literals;
    if (!matchLength) return;
    out[o++] = distance & 0xff;
    out[o++] = distance >>> 8;
    if (extra >= 15) writeLength(extra - 15);
  };

  let i = 0;
  let misses = 0;
  while (i <= n - MATCH_LIMIT - 1) {
    const word = read32(i);
    const h = Math.imul(word, 2654435761) >>> (32 - HASH_BITS);
    const candidate = table[h];
    table[h] = i;
    if (candidate < 0 || i - candidate > MAX_DISTANCE || read32(candidate) !== word) {
      i += 1 + (misses++ >> 6); // step faster through data that does not compress
      continue;
    }
    let length = MIN_MATCH;
    const max = n - LAST_LITERALS - i;
    while (length < max && src[candidate + length] === src[i + length]) length++;
    sequence(i, i - candidate, length);
    i += length;
    anchor = i;
    misses = 0;
  }
  sequence(n, 0, 0);
  return out.subarray(0, o);
}
