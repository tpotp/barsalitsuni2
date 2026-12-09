// Usage: node test/robustness.js
const fs = require('fs');
const path = require('path');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

const refCode = fs.readFileSync(path.join(__dirname, 'reference.js'), 'utf8');
const coreCode = fs.readFileSync(path.join(__dirname, '..', 'seam-carving-core.js'), 'utf8');
function load(code) { const self = {}; new Function('self', code)(self); return self.LRSeamCarving; }

function frame(w, h, seed) {
  const d = new Uint8ClampedArray(w * h * 4); let s = seed >>> 0;
  for (let i = 0; i < d.length; i++) { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; d[i] = (s >>> 24) & 0xff; }
  return d;
}
const eq = (a, b) => a.w === b.w && a.h === b.h && Buffer.compare(Buffer.from(a.pixels.buffer, a.pixels.byteOffset, a.pixels.length), Buffer.from(b.pixels.buffer, b.pixels.byteOffset, b.pixels.length)) === 0;

if (!isMainThread) {
  // ---- inside a real Web-Worker-like context: no DOM, only the core ----
  const L = load(workerData.coreCode);
  const out = L.applyToSize(new Uint8ClampedArray(workerData.data), workerData.w, workerData.h, workerData.tw, workerData.th);
  parentPort.postMessage({ engine: L.engine, w: out.w, h: out.h, pixels: Buffer.from(out.pixels.buffer, out.pixels.byteOffset, out.pixels.length) });
  return;
}

let bad = 0;
const ok = (cond, msg) => { console.log((cond ? 'PASS ' : 'FAIL ') + msg); if (!cond) bad++; };
const ref = load(refCode);

(async () => {
  const w = 53, h = 37, tw = 31, th = 61, data = frame(w, h, 99);
  const exp = ref.applyToSize(new Uint8ClampedArray(data), w, h, tw, th);

  // 1) main-thread style: synchronous compile refused -> JS first, WASM after `ready`
  {
    const RealModule = WebAssembly.Module;
    WebAssembly.Module = function () { throw new RangeError('sync compile disallowed on main thread'); };
    const L = load(coreCode);
    WebAssembly.Module = RealModule;
    ok(L.engine === 'js', 'sync compile blocked -> starts on js (engine=' + L.engine + ')');
    ok(eq(exp, L.applyToSize(data, w, h, tw, th)), 'output identical while still on js');
    const name = await L.ready;
    ok(name === 'wasm-simd' && L.engine === 'wasm-simd', 'ready resolves to wasm-simd (engine=' + L.engine + ')');
    ok(eq(exp, L.applyToSize(data, w, h, tw, th)), 'output identical after async upgrade');
  }

  // 2) memory.grow refused -> falls back per call, same output, engine stays available
  {
    const realGrow = WebAssembly.Memory.prototype.grow;
    const L = load(coreCode);
    WebAssembly.Memory.prototype.grow = function () { throw new RangeError('out of memory'); };
    const got = L.applyToSize(data, w, h, tw, th);
    WebAssembly.Memory.prototype.grow = realGrow;
    ok(eq(exp, got), 'grow() failure -> js fallback gives identical output');
    ok(L.lastWasmError instanceof RangeError, 'failure recorded in lastWasmError');
    ok(eq(exp, L.applyToSize(data, w, h, tw, th)) && L.engine === 'wasm-simd', 'engine recovers on next call');
  }

  // 3) no WebAssembly at all
  {
    const RealWA = global.WebAssembly; global.WebAssembly = undefined;
    const L = load(coreCode); global.WebAssembly = RealWA;
    ok(L.engine === 'js' && (await L.ready) === 'js', 'no WebAssembly -> engine js');
    ok(eq(exp, L.applyToSize(data, w, h, tw, th)), 'output identical without WebAssembly');
  }

  // 4) input larger than w*h*4 (e.g. a reused canvas buffer) and input never mutated
  {
    const L = load(coreCode);
    const big = new Uint8ClampedArray(w * h * 4 + 4096); big.set(data);
    const before = Buffer.from(big).toString('hex');
    ok(eq(exp, L.applyToSize(big, w, h, tw, th)), 'oversized input buffer handled');
    ok(Buffer.from(big).toString('hex') === before, 'input buffer not mutated');
    const same = L.applyToSize(data, w, h, w, h);
    ok(same.pixels === data && same.w === w && same.h === h, 'no-op size returns the input array itself (as before)');
  }

  // 5) resetWasm keeps working and frees the old memory
  {
    const L = load(coreCode);
    L.applyToSize(frame(200, 120, 5), 200, 120, 300, 180);
    L.resetWasm();
    ok(eq(exp, L.applyToSize(data, w, h, tw, th)), 'resetWasm() then identical output');
  }

  // 6) inside a real worker thread
  {
    const res = await new Promise((resolve, reject) => {
      const wk = new Worker(__filename, { workerData: { coreCode, data, w, h, tw, th } });
      wk.once('message', resolve); wk.once('error', reject);
    });
    ok(res.engine === 'wasm-simd', 'worker thread boots wasm-simd synchronously (engine=' + res.engine + ')');
    ok(res.w === exp.w && res.h === exp.h && Buffer.compare(res.pixels, Buffer.from(exp.pixels.buffer)) === 0, 'worker output identical');
  }

  // 7) memory footprint of one instance after big frames
  {
    const L = load(coreCode);
    const mk = (w, h) => frame(w, h, 3);
    const mem = () => process.memoryUsage().arrayBuffers / 1048576;
    const m0 = mem();
    L.applyToSize(mk(1920, 1080), 1920, 1080, 1860, 1050);
    const m1 = mem();
    L.applyToSize(mk(1920, 1080), 1920, 1080, 1980, 1110);
    const m2 = mem();
    console.log(`INFO  arrayBuffers MB: before ${m0.toFixed(0)} | after 1080p remove ${m1.toFixed(0)} | after 1080p insert ${m2.toFixed(0)}`);
  }

  console.log(bad ? `\n${bad} FAILED` : '\nall robustness checks passed');
  process.exit(bad ? 1 : 0);
})();
