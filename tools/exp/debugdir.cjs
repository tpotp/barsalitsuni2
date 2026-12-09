const fs = require('fs');
const { build, EXP } = require('./build.cjs');
const wasm = build('dpdir.ts', 'dpdir.wasm', true);
const inst = new WebAssembly.Instance(new WebAssembly.Module(wasm), {});
const x = inst.exports, mem = inst.exports.memory;

function photo(W, H, seed) {
  const d = new Uint8ClampedArray(W * H * 4); let s = seed >>> 0;
  for (let y = 0; y < H; y++) for (let xx = 0; xx < W; xx++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    const n = (s >>> 24) * 0.12, i = (y * W + xx) * 4, u = xx / W, v = y / H;
    const L = 90 + 70 * Math.sin(u * 6) * Math.cos(v * 4) + 35 * Math.sin((u + v) * 17);
    d[i] = (L + n + 20 * u) & 255; d[i + 1] = (L + n) & 255; d[i + 2] = (L + n + 30 * v) & 255; d[i + 3] = 255;
  }
  return d;
}

const W = 17, H = 9;
const data = photo(W, H, 5);
const lum = new Uint8Array(W * H);
for (let i = 0, j = 0; i < lum.length; i++, j += 4) lum[i] = (data[j] * 77 + data[j + 1] * 150 + data[j + 2] * 29) >> 8;

const align16 = n => Math.ceil(n / 16) * 16;
let off = 65536;
const pL = off; off += align16(W * H);
const pC32 = off; off += align16(W * H * 4);
const pDir = off; off += align16(W * H);
const pRowA = off; off += align16(W * 4);
const pRowB = off; off += align16(W * 4);
const pS32 = off; off += align16(Math.max(W, H) * 4);
const pSD = off; off += align16(Math.max(W, H) * 4);
mem.grow(Math.ceil((off - mem.buffer.byteLength) / 65536));
new Uint8Array(mem.buffer, pL, W * H).set(lum);

x.findSeam32(pL, pC32, pS32, W, H);
x.findSeamDir(pL, pDir, pRowA, pRowB, pSD, W, H);
const s32 = Array.from(new Int32Array(mem.buffer, pS32, H));
const sD = Array.from(new Int32Array(mem.buffer, pSD, H));
const dir = new Uint8Array(mem.buffer, pDir, W * H);
console.log('lum:'); for (let y = 0; y < H; y++) console.log(Array.from(lum.slice(y * W, (y + 1) * W)).join(' '));
console.log('cost32:'); const c32 = new Int32Array(mem.buffer, pC32, W * H);
for (let y = 0; y < H; y++) console.log(Array.from(c32.slice(y * W, (y + 1) * W)).join('\t'));
console.log('seam32', s32.join(','));
console.log('seamDir', sD.join(','));
console.log('dir:'); for (let y = 0; y < H; y++) console.log(Array.from(dir.slice(y * W, (y + 1) * W)).join(''));
