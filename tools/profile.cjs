const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const CORE = path.join(ROOT, 'public', 'seamCarvingCore.js');

function loadCore() {
  const sandbox = {
    self: null, window: undefined, atob, WebAssembly, performance, console, Math, Date,
    Uint8Array, Uint8ClampedArray, Uint32Array, Int32Array, Float32Array, ArrayBuffer,
    Promise, Error, RangeError, TypeError, String, Number, Object, Array, isFinite, setTimeout,
  };
  sandbox.self = sandbox; sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(CORE, 'utf8'), sandbox, { filename: CORE });
  return sandbox.LRSeamCarving;
}

function noiseRGBA(w, h, seed) {
  const d = new Uint8ClampedArray(w * h * 4);
  let s = seed >>> 0;
  for (let i = 0; i < d.length; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    d[i] = (i & 3) === 3 ? 255 : (s >>> 24);
  }
  return d;
}
function photoRGBA(w, h, seed) {
  const d = new Uint8ClampedArray(w * h * 4);
  let s = seed >>> 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    const n = (s >>> 24) * 0.12;
    const i = (y * w + x) * 4;
    const u = x / w, v = y / h;
    const L = 90 + 70 * Math.sin(u * 6) * Math.cos(v * 4) + 35 * Math.sin((u + v) * 17);
    d[i] = (L + n + 20 * u) & 255; d[i + 1] = (L + n) & 255; d[i + 2] = (L + n + 30 * v) & 255; d[i + 3] = 255;
  }
  return d;
}

const W = +(process.argv[2] || 640), H = +(process.argv[3] || 360);
const K = +(process.argv[4] || 100);

const wasmBytes = fs.readFileSync(path.join(ROOT, 'seam-core', 'seam-core', 'build', 'seam.simd.wasm'));
const mod = new WebAssembly.Module(wasmBytes);
const inst = new WebAssembly.Instance(mod, {});
const x = inst.exports, mem = inst.exports.memory;

const cap = W * H, maxLen = Math.max(W, H);
const align16 = n => Math.ceil(n / 16) * 16;
let off = 65536;
const pA = off; off += align16(cap * 4);
const pB = off; off += align16(cap * 4);
const pL1 = off; off += align16(cap);
const pL2 = off; off += align16(cap);
const pCost = off; off += align16(cap * 4);
const pSeam = off; off += align16(maxLen * 4);
const pTable = off; off += align16(K * H * 4);
const pScr = off; off += align16((maxLen + 1) * 4 + maxLen);
mem.grow(Math.ceil((off - mem.buffer.byteLength) / 65536));

const data = photoRGBA(W, H, 7);
new Uint8ClampedArray(mem.buffer, pA, W * H * 4).set(data);

function time(label, fn, reps) {
  fn();
  const t = [];
  for (let i = 0; i < reps; i++) { const a = performance.now(); fn(); t.push(performance.now() - a); }
  t.sort((a, b) => a - b);
  console.log(label.padEnd(30), (t[Math.floor(t.length / 2)]).toFixed(2), 'ms');
  return t[Math.floor(t.length / 2)];
}

console.log(`== ${W}x${H}  K=${K} ==`);
const tLum = time('lumFromRgba', () => x.lumFromRgba(pA, pL1, W * H), 20);
const tDP = time(`findSeam x${K}`, () => {
  let w = W;
  for (let i = 0; i < K; i++) x.findSeam(pL1, pCost, pSeam, w, H);
}, 5);
const tRem = time(`removePhase x${K}`, () => x.removePhase(pL1, pCost, pSeam, pTable, W, H, K), 5);
const tReplay = time(`replayRemove x${K}`, () => x.replayRemove(pA, pB, pTable, pScr, W, H, K), 5);
const tIns = time(`insertPhase x${K}`, () => x.insertPhase(pL1, pA, pCost, pSeam, W, H, K, 0), 5);
const tTU8 = time('transposeU8', () => x.transposeU8(pL1, pL2, W, H), 10);
const tTU32 = time('transposeU32', () => x.transposeU32(pA, pB, W, H), 10);

console.log('---');
console.log(`remove seam total/seam: ${((tDP + tRem) / K).toFixed(3)} ms  (dp ${(tDP / K).toFixed(3)}, compact ${((tRem - tDP) / K).toFixed(3)})`);
console.log(`replay/seam: ${(tReplay / K).toFixed(3)} ms`);
console.log(`insert/seam: ${(tIns / K).toFixed(3)} ms`);
console.log(`lum/seam: ${(tLum / K).toFixed(3)} ms`);
