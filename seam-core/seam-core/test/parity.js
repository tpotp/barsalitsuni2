// Bit-exact parity: new core (wasm-simd, wasm-scalar, forced-js) vs reference.js
// Usage: node test/parity.js [cases=4000] [seed=1]
const fs = require('fs');
const path = require('path');

const N = parseInt(process.argv[2] || '4000', 10);
let seed = parseInt(process.argv[3] || '1', 10) >>> 0;

function load(code) { const self = {}; new Function('self', code)(self); return self.LRSeamCarving; }
const refCode = fs.readFileSync(path.join(__dirname, 'reference.js'), 'utf8');
const coreCode = fs.readFileSync(path.join(__dirname, '..', 'seam-carving-core.js'), 'utf8');
const scalarB64 = fs.readFileSync(path.join(__dirname, '..', 'build', 'seam.scalar.wasm')).toString('base64');

const ref = load(refCode);
// WASM_OVERRIDE=<file.wasm> swaps the SIMD blob (used to prove the test catches regressions)
const simdCode = process.env.WASM_OVERRIDE
  ? coreCode.replace(/(var WASM_SIMD_B64 = ")[^"]*(")/, (_, a, b) => a + fs.readFileSync(process.env.WASM_OVERRIDE).toString('base64') + b)
  : coreCode;
const simd = load(simdCode);
// scalar build: swap the SIMD blob for the scalar blob so the scalar path is the one exercised
const scalar = load(coreCode.replace(/(var WASM_SIMD_B64 = ")[^"]*(")/, (_, a, b) => a + scalarB64 + b));
const forcedJs = load(coreCode); forcedJs.setEngine('js');

if (simd.engine !== 'wasm-simd') { console.error('SIMD engine not active:', simd.engine, simd.lastWasmError); process.exit(2); }
if (scalar.engine === 'js') { console.error('scalar engine not active', scalar.lastWasmError); process.exit(2); }
console.log('engines under test:', simd.engine, '|', scalar.engine, '| js');

function rnd() { // mulberry32
  seed = (seed + 0x6D2B79F5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const ri = (a, b) => a + Math.floor(rnd() * (b - a + 1));

function makeFrame(w, h, kind) {
  const d = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4;
    let r, g, b;
    switch (kind) {
      case 0: r = ri(0, 255); g = ri(0, 255); b = ri(0, 255); break;                       // noise
      case 1: { const v = [0, 1, 2, 255][ri(0, 3)]; r = v; g = v; b = [0, 255][ri(0, 1)]; break; } // heavy ties
      case 2: r = g = b = 128; break;                                                      // flat: every cost ties
      case 3: r = (x * 7) & 255; g = (y * 5) & 255; b = (x + y) & 255; break;             // gradient
      case 4: { const v = ((x >> 2) + (y >> 2)) & 1 ? 200 : 20; r = v; g = v; b = v; break; } // blocks
      default: r = ri(100, 103); g = ri(100, 103); b = ri(100, 103);                        // near-flat
    }
    d[i] = r; d[i + 1] = g; d[i + 2] = b; d[i + 3] = ri(0, 255); // alpha is random: must be preserved on copies
  }
  return d;
}

let fails = 0, checked = 0;
function same(a, b) {
  if (a.w !== b.w || a.h !== b.h || a.pixels.length !== b.pixels.length) return false;
  return Buffer.compare(Buffer.from(a.pixels.buffer, a.pixels.byteOffset, a.pixels.length),
                        Buffer.from(b.pixels.buffer, b.pixels.byteOffset, b.pixels.length)) === 0;
}
function check(label, w, h, tw, th, data) {
  const snapshot = new Uint8ClampedArray(data);
  const exp = ref.applyToSize(new Uint8ClampedArray(data), w, h, tw, th);
  for (const [name, impl] of [['simd', simd], ['scalar', scalar], ['js', forcedJs]]) {
    const got = impl.applyToSize(data, w, h, tw, th);
    checked++;
    if (!same(exp, got) || Buffer.compare(Buffer.from(snapshot.buffer), Buffer.from(data.buffer)) !== 0) {
      if (fails++ < 10) console.error(`MISMATCH [${name}] ${label} ${w}x${h} -> ${tw}x${th}`);
    }
  }
}

const t0 = Date.now();

// 1) exhaustive tiny sizes, every direction, structured + noisy content
for (let w = 1; w <= 7; w++) for (let h = 1; h <= 7; h++) {
  for (let tw = 1; tw <= 9; tw++) for (let th = 1; th <= 9; th++) {
    if (w * h > 30 && (tw + th) % 3) continue; // thin out a bit
    check('tiny', w, h, tw, th, makeFrame(w, h, ri(0, 5)));
  }
}

// 2) random sizes crossing the 16-wide SIMD boundary and remainder paths
for (let c = 0; c < N; c++) {
  const w = ri(1, 70), h = ri(1, 50);
  const mode = ri(0, 5);
  let tw = w, th = h;
  if (mode === 0) tw = ri(1, w);                       // V remove
  else if (mode === 1) tw = w + ri(0, 40);             // V insert
  else if (mode === 2) th = ri(1, h);                  // H remove
  else if (mode === 3) th = h + ri(0, 40);             // H insert
  else { tw = ri(1, w + 30); th = ri(1, h + 30); }     // any mix
  check('rand/mode' + mode, w, h, tw, th, makeFrame(w, h, ri(0, 5)));
}

// 3) the public seamCarve() entry point, same parameter space the app uses
for (let c = 0; c < Math.max(200, N / 8); c++) {
  const w = ri(8, 90), h = ri(8, 60);
  const data = makeFrame(w, h, ri(0, 5));
  const args = [w, h, rnd(), rnd() * 2, ri(1, 20), ['x', 'y', 'xy'][ri(0, 2)], rnd() < 0.5];
  const exp = ref.seamCarve(new Uint8ClampedArray(data), ...args);
  for (const [name, impl] of [['simd', simd], ['scalar', scalar], ['js', forcedJs]]) {
    const got = impl.seamCarve(new Uint8ClampedArray(data), ...args);
    checked++;
    if (!same(exp, got) && fails++ < 10) console.error(`MISMATCH [${name}] seamCarve`, JSON.stringify(args));
  }
}

// 4) a few larger frames (multiple SIMD iterations per row, many seams)
for (const [w, h, tw, th] of [[160, 90, 100, 60], [160, 90, 230, 140], [97, 131, 40, 160], [200, 40, 120, 40], [64, 200, 64, 120]]) {
  check('large', w, h, tw, th, makeFrame(w, h, 0));
  check('large-ties', w, h, tw, th, makeFrame(w, h, 1));
  check('large-grad', w, h, tw, th, makeFrame(w, h, 3));
}

// 5) state hygiene: wasm memory reuse across wildly different sizes/orders
for (let c = 0; c < 60; c++) {
  const w = ri(1, 120), h = ri(1, 80);
  check('reuse', w, h, ri(1, w + 20), ri(1, h + 20), makeFrame(w, h, ri(0, 5)));
}

console.log(`${checked} comparisons in ${((Date.now() - t0) / 1000).toFixed(1)}s -> ${fails ? fails + ' FAILED' : 'ALL BIT-EXACT'}`);
process.exit(fails ? 1 : 0);
