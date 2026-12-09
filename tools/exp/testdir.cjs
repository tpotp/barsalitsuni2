const fs = require('fs');
const path = require('path');
const { build, EXP } = require('./build.cjs');

const which = process.argv[2] || 'dpdir';
const wasm = build(which + '.ts', which + '.wasm', true);
const mod = new WebAssembly.Module(wasm);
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
function flat(W, H) {
  const d = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < d.length; i += 4) { d[i] = d[i + 1] = d[i + 2] = 128; d[i + 3] = 255; }
  return d;
}

const cases = [
  ['photo 640x360', photo(640, 360, 7), 640, 360],
  ['photo 1280x720', photo(1280, 720, 7), 1280, 720],
  ['photo 480x1080', photo(480, 1080, 3), 480, 1080],
  ['noise 640x360', noise(640, 360, 9), 640, 360],
  ['noise 320x1080', noise(320, 1080, 9), 320, 1080],
  ['checker 640x360', checker(640, 360), 640, 360],
  ['flat 640x360', flat(640, 360), 640, 360],
  ['photo 97x131', photo(97, 131, 5), 97, 131],
  ['photo 33x17', photo(33, 17, 5), 33, 17],
  ['photo 17x9', photo(17, 9, 5), 17, 9],
];

const align16 = n => Math.ceil(n / 16) * 16;
let base = 65536;

let allOk = true;
for (const [name, data, W, H] of cases) {
  const lum = new Uint8Array(W * H);
  for (let i = 0, j = 0; i < lum.length; i++, j += 4) lum[i] = lumOf(data[j], data[j + 1], data[j + 2]);

  let off = base;
  const pL = off; off += align16(W * H);
  const pC32 = off; off += align16(W * H * 4);
  const pDir = off; off += align16(W * H);
  const pRowA = off; off += align16(W * 4);
  const pRowB = off; off += align16(W * 4);
  const pSeam32 = off; off += align16(Math.max(W, H) * 4);
  const pSeamD = off; off += align16(Math.max(W, H) * 4);
  if (off > mem.buffer.byteLength) mem.grow(Math.ceil((off - mem.buffer.byteLength) / 65536));
  new Uint8Array(mem.buffer, pL, W * H).set(lum);

  x.findSeam32(pL, pC32, pSeam32, W, H);
  x.findSeamDir(pL, pDir, pRowA, pRowB, pSeamD, W, H);

  const s32 = new Int32Array(mem.buffer, pSeam32, H);
  const sD = new Int32Array(mem.buffer, pSeamD, H);
  let diff = -1;
  for (let y = 0; y < H; y++) if (s32[y] !== sD[y]) { diff = y; break; }
  if (diff >= 0) allOk = false;

  const T = 20;
  const t32 = (() => { x.findSeam32(pL, pC32, pSeam32, W, H); const a = performance.now(); for (let i = 0; i < T; i++) x.findSeam32(pL, pC32, pSeam32, W, H); return (performance.now() - a) / T; })();
  const tD = (() => { x.findSeamDir(pL, pDir, pRowA, pRowB, pSeamD, W, H); const a = performance.now(); for (let i = 0; i < T; i++) x.findSeamDir(pL, pDir, pRowA, pRowB, pSeamD, W, H); return (performance.now() - a) / T; })();

  console.log(`${name.padEnd(18)} exact=${diff < 0 ? 'YES' : 'NO@y' + diff}  i32 ${t32.toFixed(3)}ms  dir ${tD.toFixed(3)}ms  ${(t32 / tD).toFixed(2)}x`);
}
console.log(allOk ? 'ALL EXACT' : 'MISMATCH');
