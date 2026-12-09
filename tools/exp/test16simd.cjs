const fs = require('fs');
const path = require('path');
const { build, EXP } = require('./build.cjs');

const simd = build('dp16simd.ts', 'dp16simd.wasm', true);
const mod = new WebAssembly.Module(simd);
const inst = new WebAssembly.Instance(mod, {});
const x = inst.exports, mem = inst.exports.memory;

function lumOf(r, g, b) { return (r * 77 + g * 150 + b * 29) >> 8; }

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
function noise(W, H, seed) {
  const d = new Uint8ClampedArray(W * H * 4); let s = seed >>> 0;
  for (let i = 0; i < d.length; i++) { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; d[i] = (i & 3) === 3 ? 255 : (s >>> 24); }
  return d;
}
function checker(W, H) {
  const d = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) for (let xx = 0; xx < W; xx++) { const v = ((xx + y) & 1) ? 255 : 0, i = (y * W + xx) * 4; d[i] = d[i + 1] = d[i + 2] = v; d[i + 3] = 255; }
  return d;
}
function stripes(W, H, p) {
  const d = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) for (let xx = 0; xx < W; xx++) { const v = (xx % p) < p / 2 ? 255 : 0, i = (y * W + xx) * 4; d[i] = d[i + 1] = d[i + 2] = v; d[i + 3] = 255; }
  return d;
}
function flat(W, H) {
  const d = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < d.length; i += 4) { d[i] = 128; d[i + 1] = 128; d[i + 2] = 128; d[i + 3] = 255; }
  return d;
}

const cases = [
  ['photo 640x360', photo(640, 360, 7), 640, 360],
  ['photo 1280x720', photo(1280, 720, 7), 1280, 720],
  ['photo 480x1080', photo(480, 1080, 3), 480, 1080],
  ['noise 640x360', noise(640, 360, 9), 640, 360],
  ['noise 320x1080', noise(320, 1080, 9), 320, 1080],
  ['checker 640x360', checker(640, 360), 640, 360],
  ['checker 320x1080', checker(320, 1080), 320, 1080],
  ['stripes2 640x360', stripes(640, 360, 2), 640, 360],
  ['flat 640x360', flat(640, 360), 640, 360],
  ['flat 320x1080', flat(320, 1080), 320, 1080],
];

const align16 = n => Math.ceil(n / 16) * 16;
let base = 65536;

for (const [name, data, W, H] of cases) {
  const lum = new Uint8Array(W * H);
  for (let i = 0, j = 0; i < lum.length; i++, j += 4) lum[i] = lumOf(data[j], data[j + 1], data[j + 2]);

  let off = base;
  const pL = off; off += align16(W * H);
  const pC32 = off; off += align16(W * H * 4);
  const pC16 = off; off += align16(W * H * 2);
  const pSeam32 = off; off += align16(Math.max(W, H) * 4);
  const pSeam16 = off; off += align16(Math.max(W, H) * 4);
  if (off > mem.buffer.byteLength) mem.grow(Math.ceil((off - mem.buffer.byteLength) / 65536));
  new Uint8Array(mem.buffer, pL, W * H).set(lum);

  x.findSeam32(pL, pC32, pSeam32, W, H);
  const maxStored = x.findSeam16(pL, pC16, pSeam16, W, H);

  const s32 = new Int32Array(mem.buffer, pSeam32, H);
  const s16 = new Int32Array(mem.buffer, pSeam16, H);
  let diff = -1;
  for (let y = 0; y < H; y++) if (s32[y] !== s16[y]) { diff = y; break; }

  // time both
  const T = 20;
  const t32 = (() => { x.findSeam32(pL, pC32, pSeam32, W, H); const a = performance.now(); for (let i = 0; i < T; i++) x.findSeam32(pL, pC32, pSeam32, W, H); return (performance.now() - a) / T; })();
  const t16 = (() => { x.findSeam16(pL, pC16, pSeam16, W, H); const a = performance.now(); for (let i = 0; i < T; i++) x.findSeam16(pL, pC16, pSeam16, W, H); return (performance.now() - a) / T; })();

  console.log(`${name.padEnd(18)} exact=${diff < 0 ? 'YES' : 'NO@y' + diff} maxStored=${String(maxStored).padStart(5)}  i32 ${t32.toFixed(2)}ms  i16 ${t16.toFixed(2)}ms  ${(t32 / t16).toFixed(2)}x`);
}

