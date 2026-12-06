// A small QR code encoder (ISO/IEC 18004): byte mode, error correction
// L or M, versions 1 to 10 (up to 213 bytes at M), the eight masks with
// the standard penalty rules. Written here so the page needs no extra
// dependency; checked module for module against a reference encoder in
// apps/mobile/__tests__/qr.test.ts (fixture made with reportlab's encoder).

export type EcLevel = 'L' | 'M';

// [blocks, total codewords, data codewords] groups per version, for L and M.
const RS_BLOCKS: Record<EcLevel, number[][]> = {
  L: [[1, 26, 19], [1, 44, 34], [1, 70, 55], [1, 100, 80], [1, 134, 108], [2, 86, 68], [2, 98, 78], [2, 121, 97], [2, 146, 116], [2, 86, 68, 2, 87, 69]],
  M: [[1, 26, 16], [1, 44, 28], [1, 70, 44], [2, 50, 32], [2, 67, 43], [4, 43, 27], [4, 49, 31], [2, 60, 38, 2, 61, 39], [3, 58, 36, 2, 59, 37], [4, 69, 43, 1, 70, 44]],
};
const ALIGN: number[][] = [[], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
const EC_BITS: Record<EcLevel, number> = { L: 1, M: 0 };

// GF(256) with the QR polynomial x^8 + x^4 + x^3 + x^2 + 1.
const EXP = new Array<number>(256);
const LOG = new Array<number>(256);
for (let i = 0, x = 1; i < 256; i++) {
  EXP[i] = x;
  LOG[x] = i;
  x <<= 1;
  if (x & 0x100) x ^= 0x11d;
}
const gmul = (a: number, b: number) => (a && b ? EXP[(LOG[a] + LOG[b]) % 255] : 0);

function rsGenerator(n: number): number[] {
  let g = [1];
  for (let i = 0; i < n; i++) {
    const next = new Array<number>(g.length + 1).fill(0);
    g.forEach((c, j) => { next[j] ^= c; next[j + 1] ^= gmul(c, EXP[i]); });
    g = next;
  }
  return g;
}

function rsRemainder(data: number[], n: number): number[] {
  const gen = rsGenerator(n);
  const r = [...data, ...new Array<number>(n).fill(0)];
  for (let i = 0; i < data.length; i++) {
    const c = r[i];
    if (c) for (let j = 0; j < gen.length; j++) r[i + j] ^= gmul(gen[j], c);
  }
  return r.slice(data.length);
}

function blocks(version: number, ec: EcLevel): { total: number; data: number }[] {
  const t = RS_BLOCKS[ec][version - 1];
  const out = [];
  for (let i = 0; i < t.length; i += 3) for (let k = 0; k < t[i]; k++) out.push({ total: t[i + 1], data: t[i + 2] });
  return out;
}

const capacity = (version: number, ec: EcLevel) => blocks(version, ec).reduce((s, b) => s + b.data, 0);

/** The codewords for these bytes in a symbol of this version and level, interleaved. */
function codewords(bytes: Uint8Array, version: number, ec: EcLevel): number[] {
  const bits: number[] = [];
  const put = (v: number, n: number) => { for (let i = n - 1; i >= 0; i--) bits.push((v >>> i) & 1); };
  put(0b0100, 4);
  put(bytes.length, version < 10 ? 8 : 16);
  bytes.forEach((b) => put(b, 8));
  const cap = capacity(version, ec) * 8;
  if (bits.length > cap) throw new Error('Too much data for this QR version');
  for (let i = 0; i < 4 && bits.length < cap; i++) bits.push(0);
  while (bits.length % 8) bits.push(0);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
  for (let pad = 0xec; data.length < cap / 8; pad ^= 0xec ^ 0x11) data.push(pad);
  const bs = blocks(version, ec);
  const dcs: number[][] = [];
  const ecs: number[][] = [];
  let off = 0;
  for (const b of bs) {
    const dc = data.slice(off, off + b.data);
    off += b.data;
    dcs.push(dc);
    ecs.push(rsRemainder(dc, b.total - b.data));
  }
  const out: number[] = [];
  for (let i = 0; i < Math.max(...dcs.map((d) => d.length)); i++) for (const d of dcs) if (i < d.length) out.push(d[i]);
  for (let i = 0; i < ecs[0].length; i++) for (const e of ecs) out.push(e[i]);
  return out;
}

const MASKS: ((i: number, j: number) => boolean)[] = [
  (i, j) => (i + j) % 2 === 0,
  (i) => i % 2 === 0,
  (_, j) => j % 3 === 0,
  (i, j) => (i + j) % 3 === 0,
  (i, j) => (Math.floor(i / 2) + Math.floor(j / 3)) % 2 === 0,
  (i, j) => ((i * j) % 2) + ((i * j) % 3) === 0,
  (i, j) => (((i * j) % 2) + ((i * j) % 3)) % 2 === 0,
  (i, j) => (((i * j) % 3) + ((i + j) % 2)) % 2 === 0,
];

const digits = (d: number) => { let n = 0; while (d) { n++; d >>>= 1; } return n; };
function bch(data: number, gen: number, shift: number): number {
  let d = data << shift;
  while (digits(d) - digits(gen) >= 0) d ^= gen << (digits(d) - digits(gen));
  return (data << shift) | d;
}

type Grid = (boolean | null)[][];

/** The module matrix for a fixed version, level and mask (true = dark). */
export function qrMatrix(bytes: Uint8Array, version: number, ec: EcLevel, mask: number): boolean[][] {
  const n = version * 4 + 17;
  const m: Grid = Array.from({ length: n }, () => new Array<boolean | null>(n).fill(null));
  for (const [r0, c0] of [[0, 0], [n - 7, 0], [0, n - 7]]) {
    for (let r = -1; r <= 7; r++) for (let c = -1; c <= 7; c++) {
      if (r0 + r < 0 || r0 + r >= n || c0 + c < 0 || c0 + c >= n) continue;
      m[r0 + r][c0 + c] = (r >= 0 && r <= 6 && (c === 0 || c === 6)) || (c >= 0 && c <= 6 && (r === 0 || r === 6)) || (r >= 2 && r <= 4 && c >= 2 && c <= 4);
    }
  }
  const pos = ALIGN[version - 1];
  for (const row of pos) for (const col of pos) {
    if (m[row][col] !== null) continue;
    for (let r = -2; r <= 2; r++) for (let c = -2; c <= 2; c++) m[row + r][col + c] = r === -2 || r === 2 || c === -2 || c === 2 || (r === 0 && c === 0);
  }
  for (let i = 8; i < n - 8; i++) {
    if (m[i][6] === null) m[i][6] = i % 2 === 0;
    if (m[6][i] === null) m[6][i] = i % 2 === 0;
  }
  const fmt = bch((EC_BITS[ec] << 3) | mask, 0x537, 10) ^ 0x5412;
  for (let i = 0; i < 15; i++) {
    const on = ((fmt >> i) & 1) === 1;
    if (i < 6) m[i][8] = on; else if (i < 8) m[i + 1][8] = on; else m[n - 15 + i][8] = on;
    if (i < 8) m[8][n - i - 1] = on; else if (i < 9) m[8][15 - i] = on; else m[8][15 - i - 1] = on;
  }
  m[n - 8][8] = true;
  if (version >= 7) {
    const v = bch(version, 0x1f25, 12);
    for (let i = 0; i < 18; i++) {
      const on = ((v >> i) & 1) === 1;
      m[Math.floor(i / 3)][(i % 3) + n - 11] = on;
      m[(i % 3) + n - 11][Math.floor(i / 3)] = on;
    }
  }
  const data = codewords(bytes, version, ec);
  let inc = -1, row = n - 1, bit = 7, idx = 0;
  for (let col = n - 1; col > 0; col -= 2) {
    if (col === 6) col--;
    for (;;) {
      for (let c = 0; c < 2; c++) {
        if (m[row][col - c] === null) {
          let dark = idx < data.length && ((data[idx] >>> bit) & 1) === 1;
          if (MASKS[mask](row, col - c)) dark = !dark;
          m[row][col - c] = dark;
          if (--bit === -1) { idx++; bit = 7; }
        }
      }
      row += inc;
      if (row < 0 || row >= n) { row -= inc; inc = -inc; break; }
    }
  }
  return m as boolean[][];
}

/** The standard penalty score (lower is easier to scan). */
export function penalty(m: boolean[][]): number {
  const n = m.length;
  let p = 0, dark = 0;
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    let same = 0;
    for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
      if ((dr || dc) && r + dr >= 0 && r + dr < n && c + dc >= 0 && c + dc < n && m[r + dr][c + dc] === m[r][c]) same++;
    }
    if (same > 5) p += 3 + same - 5;
    if (m[r][c]) dark++;
  }
  for (let r = 0; r < n - 1; r++) for (let c = 0; c < n - 1; c++) {
    const k = +m[r][c] + +m[r + 1][c] + +m[r][c + 1] + +m[r + 1][c + 1];
    if (k === 0 || k === 4) p += 3;
  }
  const finder = (get: (k: number) => boolean) => get(0) && !get(1) && get(2) && get(3) && get(4) && !get(5) && get(6);
  for (let r = 0; r < n; r++) for (let c = 0; c < n - 6; c++) if (finder((k) => m[r][c + k])) p += 40;
  for (let c = 0; c < n; c++) for (let r = 0; r < n - 6; r++) if (finder((k) => m[r + k][c])) p += 40;
  return p + (Math.abs((100 * dark) / n / n - 50) / 5) * 10;
}

/** Encodes text (UTF-8) in the smallest version that fits, with the best mask. */
export function qrEncode(text: string, ec: EcLevel = 'M'): boolean[][] {
  const bytes = new TextEncoder().encode(text);
  for (let v = 1; v <= 10; v++) {
    if (4 + (v < 10 ? 8 : 16) + bytes.length * 8 > capacity(v, ec) * 8) continue;
    let best: boolean[][] | null = null, bestP = Infinity;
    for (let mask = 0; mask < 8; mask++) {
      const m = qrMatrix(bytes, v, ec, mask);
      const p = penalty(m);
      if (p < bestP) { best = m; bestP = p; }
    }
    return best!;
  }
  throw new Error('Too long for a QR code');
}

/** An SVG path (one unit per module, with a 4-module quiet zone). */
export function qrPath(m: boolean[][]): { d: string; size: number } {
  let d = '';
  m.forEach((row, r) => row.forEach((on, c) => { if (on) d += `M${c + 4} ${r + 4}h1v1h-1z`; }));
  return { d, size: m.length + 8 };
}
