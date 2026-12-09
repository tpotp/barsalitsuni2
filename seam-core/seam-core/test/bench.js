// Usage: node test/bench.js [quick]
const fs = require('fs');
const path = require('path');
function load(code) { const self = {}; new Function('self', code)(self); return self.LRSeamCarving; }
const refCode = fs.readFileSync(path.join(__dirname, 'reference.js'), 'utf8');
const coreCode = fs.readFileSync(path.join(__dirname, '..', 'seam-carving-core.js'), 'utf8');
const scalarB64 = fs.readFileSync(path.join(__dirname, '..', 'build', 'seam.scalar.wasm')).toString('base64');

const ref = load(refCode);
const simd = load(coreCode);
const scalar = load(coreCode.replace(/(var WASM_SIMD_B64 = ")[^"]*(")/, (_, a, b) => a + scalarB64 + b));

// photo-like synthetic frame: smooth gradients + soft blobs + edges + sensor noise
function frame(w, h) {
  const d = new Uint8ClampedArray(w * h * 4);
  let s = 12345;
  const r = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4;
    const u = x / w, v = y / h;
    let L = 90 + 80 * Math.sin(u * 6) * Math.cos(v * 4) + 40 * Math.sin((u + v) * 17);
    if (((x / 90) | 0) % 3 === 0 && v > 0.5) L += 45;                 // hard edges
    const n = (r() - 0.5) * 14;
    d[i] = L + n + 20 * u; d[i + 1] = L + n; d[i + 2] = L + n + 30 * v; d[i + 3] = 255;
  }
  return d;
}

function time(fn, reps) {
  fn(); // warm-up (JIT + wasm memory growth)
  const t = [];
  for (let i = 0; i < reps; i++) { const a = process.hrtime.bigint(); fn(); t.push(Number(process.hrtime.bigint() - a) / 1e6); }
  t.sort((a, b) => a - b);
  return t[Math.floor(t.length / 2)];
}

const quick = process.argv[2] === 'quick';
const cases = [
  // name, w, h, targetW, targetH
  ['360p  remove  V100 + H50 ', 640, 360, 540, 310],
  ['360p  insert  V100 + H50 ', 640, 360, 740, 410],
  ['720p  remove  V100 + H50 ', 1280, 720, 1180, 670],
  ['720p  insert  V100 + H50 ', 1280, 720, 1380, 770],
  ['720p  remove  V300 only  ', 1280, 720, 980, 720],
  ['720p  remove  H150 only  ', 1280, 720, 1280, 570],
  ['1080p remove  V60 + H30  ', 1920, 1080, 1860, 1050],
  ['1080p insert  V60 + H30  ', 1920, 1080, 1980, 1110],
].slice(0, quick ? 3 : 99);

console.log('engine check:', simd.engine, '/ node', process.version);
console.log('case'.padEnd(27), 'ref JS'.padStart(9), 'new JS'.padStart(9), 'wasm scalar'.padStart(12), 'wasm SIMD'.padStart(10), '  SIMD vs ref   ms/seam(SIMD)');
for (const [name, w, h, tw, th] of cases) {
  const data = frame(w, h);
  const seams = Math.abs(w - tw) + Math.abs(h - th);
  const reps = w * h > 1e6 ? 3 : 5;
  const exp = ref.applyToSize(data, w, h, tw, th);
  const tRef = time(() => ref.applyToSize(data, w, h, tw, th), reps);
  const got = simd.applyToSize(data, w, h, tw, th);
  const ok = Buffer.compare(Buffer.from(exp.pixels.buffer), Buffer.from(got.pixels.buffer)) === 0;
  simd.setEngine('js');
  const tJs = time(() => simd.applyToSize(data, w, h, tw, th), reps);
  simd.setEngine('auto');
  const tSc = time(() => scalar.applyToSize(data, w, h, tw, th), reps);
  const tSi = time(() => simd.applyToSize(data, w, h, tw, th), reps);
  console.log(name.padEnd(27), (tRef.toFixed(0) + ' ms').padStart(9), (tJs.toFixed(0) + ' ms').padStart(9),
    (tSc.toFixed(0) + ' ms').padStart(12), (tSi.toFixed(0) + ' ms').padStart(10),
    ('  ' + (tRef / tSi).toFixed(1) + 'x').padEnd(14), (tSi / seams).toFixed(2), ok ? '' : ' << OUTPUT DIFFERS');
}
