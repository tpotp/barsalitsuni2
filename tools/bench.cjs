const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const CORE = path.join(ROOT, 'public', 'seamCarvingCore.js');

function loadCore() {
  const sandbox = {
    self: null,
    window: undefined,
    atob,
    WebAssembly,
    performance,
    console,
    Math,
    Date,
    Uint8Array,
    Uint8ClampedArray,
    Uint32Array,
    Int32Array,
    Float32Array,
    ArrayBuffer,
    Promise,
    Error,
    RangeError,
    TypeError,
    String,
    Number,
    Object,
    Array,
    isFinite,
    setTimeout,
  };
  sandbox.self = sandbox;
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(CORE, 'utf8'), sandbox, { filename: CORE });
  return sandbox.LRSeamCarving;
}

function ffmpegRGBA(name, w, h) {
  const file = path.join(ROOT, 'tools', 'fixtures', name);
  if (!fs.existsSync(file)) return null;
  const buf = fs.readFileSync(file);
  const need = w * h * 4;
  if (buf.length < need) return null;
  return new Uint8ClampedArray(buf.buffer, buf.byteOffset, need);
}

function synthRGBA(w, h, seed) {
  const d = new Uint8ClampedArray(w * h * 4);
  let s = seed >>> 0;
  for (let i = 0; i < d.length; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    d[i] = (i & 3) === 3 ? 255 : (s >>> 24);
  }
  return d;
}

function noiseRGBA(w, h, seed) {
  // smoother, photo-like content: low-frequency + noise
  const d = new Uint8ClampedArray(w * h * 4);
  let s = seed >>> 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      const n = (s >>> 24) * 0.15;
      const i = (y * w + x) * 4;
      d[i] = (x * 255 / w + n) & 255;
      d[i + 1] = (y * 255 / h + n) & 255;
      d[i + 2] = ((x + y) * 127 / (w + h) + n) & 255;
      d[i + 3] = 255;
    }
  }
  return d;
}

function time(fn, iters) {
  // warmup
  fn();
  const t0 = performance.now();
  for (let i = 0; i < iters; i++) fn();
  return (performance.now() - t0) / iters;
}

function same(a, b) {
  if (a.length !== b.length) return 'len ' + a.length + ' vs ' + b.length;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return 'byte ' + i + ': ' + a[i] + ' vs ' + b[i];
  return null;
}

async function main() {
  const core = loadCore();
  const engine = await core.ready;
  console.log('engine =', engine, '| gpu =', core.gpuEngine, '| wasmErr =', core.lastWasmError && core.lastWasmError.message);

  const cases = [];
  const p1 = ffmpegRGBA('photo480x360.rgba', 480, 360);
  if (p1) cases.push({ name: 'photo 480x360', data: p1, w: 480, h: 360 });
  const p2 = ffmpegRGBA('photo640x360.rgba', 640, 360);
  if (p2) cases.push({ name: 'photo 640x360', data: p2, w: 640, h: 360 });
  const p3 = ffmpegRGBA('photo270x480.rgba', 270, 480);
  if (p3) cases.push({ name: 'photo 270x480', data: p3, w: 270, h: 480 });
  cases.push({ name: 'noise 480x360', data: noiseRGBA(480, 360, 7), w: 480, h: 360 });
  cases.push({ name: 'noise 360x480', data: noiseRGBA(360, 480, 9), w: 360, h: 480 });

  for (const c of cases) {
    const tw = c.w - 40, th = c.h - 24;
    core.setEngine('js');
    const js = core.jsApplyToSize(c.data, c.w, c.h, tw, th);
    core.setEngine('auto');
    const wa = core.applyToSize(c.data, c.w, c.h, tw, th);
    const diff = same(js.pixels, wa.pixels);
    console.log(`\n[${c.name}] ${c.w}x${c.h} -> ${tw}x${th}  js(${js.w}x${js.h}) vs wasm(${wa.w}x${wa.h}) identical=${diff === null}${diff ? ' (' + diff + ')' : ''}`);

    core.setEngine('js');
    const tjs = time(() => core.jsApplyToSize(c.data, c.w, c.h, tw, th), 3);
    core.setEngine('auto');
    const twa = time(() => core.applyToSize(c.data, c.w, c.h, tw, th), 3);
    console.log(`  js   ${tjs.toFixed(2)} ms`);
    console.log(`  wasm ${twa.toFixed(2)} ms  (${(tjs / twa).toFixed(2)}x)`);

    if (c.w * c.h < 200000) {
      const ref = core.jsApplyToSizeRef(c.data, c.w, c.h, tw, th);
      const d2 = same(ref.pixels, js.pixels);
      console.log(`  ref-vs-js identical=${d2 === null}${d2 ? ' (' + d2 + ')' : ''}`);
    }
  }
}

main().catch(e => { console.error(e); process.exit(1); });
