// WebGPU parity: GPU batch engine vs reference.js (the original JS), byte-for-byte.
// Needs Chromium with WebGPU (real GPU, or SwiftShader for CI) and `playwright`.
// Usage: node test/gpu-parity.mjs [randomCases=300] [seed=1]
import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
let playwright;
try { playwright = require('playwright'); } catch (e) { playwright = require(process.env.PLAYWRIGHT_PATH || '/home/claude/.npm-global/lib/node_modules/playwright'); }

const N = parseInt(process.argv[2] || '300', 10);
const SEED = parseInt(process.argv[3] || '1', 10);
const files = { '/core.js': path.join(here, '..', 'seam-carving-core.js'), '/reference.js': path.join(here, 'reference.js') };
const srv = http.createServer((q, s) => {
  if (files[q.url]) { s.setHeader('content-type', 'text/javascript'); s.end(fs.readFileSync(files[q.url])); }
  else { s.setHeader('content-type', 'text/html'); s.end('<html><body></body></html>'); }
}).listen(0, '127.0.0.1');
await new Promise(r => srv.on('listening', r));
const port = srv.address().port;

const args = process.env.REAL_GPU ? ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist'] :
  ['--enable-unsafe-webgpu', '--enable-features=Vulkan,WebGPU', '--use-angle=swiftshader', '--ignore-gpu-blocklist', '--no-sandbox'];
const browser = await playwright.chromium.launch({ args });
const page = await browser.newPage();
page.on('console', m => { if (m.type() === 'error') console.error('[page]', m.text()); });
await page.goto(`http://127.0.0.1:${port}/`);
await page.addScriptTag({ url: '/core.js' });
const refCode = await (await fetch(`http://127.0.0.1:${port}/reference.js`)).text();

const out = await page.evaluate(async ({ refCode, N, SEED }) => {
  const self0 = {}; new Function('self', refCode)(self0); const ref = self0.LRSeamCarving;
  const L = window.LRSeamCarving ?? self.LRSeamCarving;
  const t0 = performance.now();
  const ok = await L.initGpu();
  if (!ok) return { init: false, err: String(L.lastGpuError && L.lastGpuError.message) };

  let seed = SEED >>> 0;
  const rnd = () => { seed = (seed + 0x6D2B79F5) >>> 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const ri = (a, b) => a + Math.floor(rnd() * (b - a + 1));
  function makeFrame(w, h, kind) {
    const d = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4; let r, g, b;
      switch (kind) {
        case 0: r = ri(0, 255); g = ri(0, 255); b = ri(0, 255); break;
        case 1: { const v = [0, 1, 2, 255][ri(0, 3)]; r = v; g = v; b = [0, 255][ri(0, 1)]; break; }
        case 2: r = g = b = 128; break;
        case 3: r = (x * 7) & 255; g = (y * 5) & 255; b = (x + y) & 255; break;
        case 4: { const v = ((x >> 2) + (y >> 2)) & 1 ? 200 : 20; r = v; g = v; b = v; break; }
        default: r = ri(100, 103); g = ri(100, 103); b = ri(100, 103);
      }
      d[i] = r; d[i + 1] = g; d[i + 2] = b; d[i + 3] = ri(0, 255);
    }
    return d;
  }
  const same = (a, b) => a.w === b.w && a.h === b.h && a.pixels.length === b.pixels.length && a.pixels.every((v, i) => v === b.pixels[i]);

  let checked = 0, fails = 0; const msgs = [];
  async function batch(label, specs, opts) {
    const items = specs.map(s => ({ data: s.data, width: s.w, height: s.h, targetWidth: s.tw, targetHeight: s.th }));
    const snaps = specs.map(s => new Uint8ClampedArray(s.data));
    const res = await L.applyToSizeBatch(items, Object.assign({ engine: 'gpu' }, opts || {}));
    const needsWork = specs.some(s => s.tw !== s.w || s.th !== s.h);
    if (needsWork && res.engine !== 'webgpu') { fails++; msgs.push(`${label}: engine=${res.engine} err=${L.lastGpuError && L.lastGpuError.message}`); }
    specs.forEach((s, i) => {
      checked++;
      const exp = ref.applyToSize(new Uint8ClampedArray(snaps[i]), s.w, s.h, s.tw, s.th);
      const unchanged = s.data.every((v, k) => v === snaps[i][k]);
      if (!same(exp, res[i]) || !unchanged) { if (fails++ < 12) msgs.push(`MISMATCH ${label} ${s.w}x${s.h}->${s.tw}x${s.th}${unchanged ? '' : ' (input mutated)'}`); }
    });
  }

  // 1) exhaustive-ish tiny sizes, one batch per (w,h) so groups share dimensions
  for (let w = 1; w <= 6; w++) for (let h = 1; h <= 6; h++) {
    const specs = [];
    for (let tw = 1; tw <= 8; tw++) for (let th = 1; th <= 8; th++) specs.push({ w, h, tw, th, data: makeFrame(w, h, ri(0, 5)) });
    await batch(`tiny ${w}x${h}`, specs);
  }
  // 2) random sizes, mixed targets inside one batch (different seam counts per frame)
  for (let c = 0; c < N; c++) {
    const w = ri(1, 70), h = ri(1, 50), specs = [], kind = ri(0, 5);
    for (let j = 0; j < ri(1, 6); j++) {
      const mode = ri(0, 4); let tw = w, th = h;
      if (mode === 0) tw = ri(1, w); else if (mode === 1) tw = w + ri(0, 40);
      else if (mode === 2) th = ri(1, h); else if (mode === 3) th = h + ri(0, 40); else { tw = ri(1, w + 30); th = ri(1, h + 30); }
      specs.push({ w, h, tw, th, data: makeFrame(w, h, kind) });
    }
    await batch(`rand/${kind}`, specs, { stepsPerDispatch: ri(1, 12), syncEvery: ri(1, 3) });
  }
  // 3) widths around the 256-thread workgroup boundary + larger frames
  for (const [w, h, tw, th] of [[255, 20, 200, 15], [256, 20, 180, 30], [257, 20, 300, 12], [300, 24, 250, 40], [512, 30, 400, 20], [97, 131, 40, 160], [64, 200, 64, 120]]) {
    const specs = [];
    for (let k = 0; k < 4; k++) specs.push({ w, h, tw, th, data: makeFrame(w, h, [0, 1, 3, 5][k]) });
    await batch(`large ${w}x${h}`, specs);
  }
  // 4) seamCarve-like batch + automatic engine selection + CPU fallback paths
  {
    const w = 120, h = 80, specs = [];
    for (let k = 0; k < 6; k++) specs.push({ w, h, tw: w - ri(0, 30), th: h - ri(0, 20), data: makeFrame(w, h, 0) });
    await batch('mixed-seams', specs);
    const items = specs.map(s => ({ data: s.data, width: s.w, height: s.h, targetWidth: s.tw, targetHeight: s.th }));
    const small = await L.applyToSizeBatch(items, { engine: 'auto' });      // below minPixels -> must use CPU
    const cpu = await L.applyToSizeBatch(items, { engine: 'cpu' });
    checked += 2;
    if (small.engine !== 'cpu' || cpu.engine !== 'cpu') { fails++; msgs.push('auto/cpu engine selection wrong: ' + small.engine + '/' + cpu.engine); }
    specs.forEach((s, i) => { if (!same(ref.applyToSize(new Uint8ClampedArray(s.data), s.w, s.h, s.tw, s.th), small[i])) { fails++; msgs.push('cpu fallback mismatch'); } });
    const bad = await L.applyToSizeBatch([{ data: specs[0].data, width: w, height: h, targetWidth: 0, targetHeight: h }, items[1]], { engine: 'gpu' });
    checked++;
    if (bad.length !== 2) { fails++; msgs.push('invalid item broke the batch'); }
  }
  return { init: true, checked, fails, msgs, seconds: ((performance.now() - t0) / 1000).toFixed(1) };
}, { refCode, N, SEED });

await browser.close(); srv.close();
if (!out.init) { console.error('WebGPU init failed:', out.err); process.exit(2); }
out.msgs.forEach(m => console.error(m));
console.log(`${out.checked} GPU comparisons in ${out.seconds}s -> ${out.fails ? out.fails + ' FAILED' : 'ALL BIT-EXACT'}`);
process.exit(out.fails ? 1 : 0);
