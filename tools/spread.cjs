// Measures the per-row spread of the forward-energy DP cost matrix, to see
// whether a 16-bit cost matrix (row-normalized) is safe for real content.
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

function lumOf(r, g, b) { return (r * 77 + g * 150 + b * 29) >> 8; }
function abs(v) { return v < 0 ? -v : v; }

function spreadStats(lum, W, H) {
  const cost = new Int32Array(W * H);
  for (let x = 0; x < W; x++) cost[x] = lum[x];
  let maxSpread = 0, maxAbs = 0;
  let base = 0; // running offset subtracted (min of previous row)
  const rowOff = new Int32Array(H);
  rowOff[0] = 0;
  for (let y = 1; y < H; y++) {
    const row = y * W, prev = row - W;
    let rowMin = Infinity;
    for (let x = 0; x < W; x++) {
      const cur = lum[row + x];
      const up = lum[prev + x];
      let best;
      if (x === 0) {
        const right = lum[row + 1];
        const d = abs(right - cur);
        best = Math.min(cost[prev] + d, cost[prev + 1] + d + abs(up - right));
      } else if (x === W - 1) {
        const left = lum[row + x - 1];
        const d = abs(cur - left);
        best = Math.min(cost[prev + x] + d, cost[prev + x - 1] + d + abs(up - left));
      } else {
        const left = lum[row + x - 1], right = lum[row + x + 1];
        const d = abs(right - left);
        best = Math.min(cost[prev + x] + d,
          Math.min(cost[prev + x - 1] + d + abs(up - left), cost[prev + x + 1] + d + abs(up - right)));
      }
      cost[row + x] = best;
      if (best < rowMin) rowMin = best;
    }
    // spread relative to the previous row's minimum (what an i16 scheme would store)
    const off = rowOff[y - 1];
    let mn = Infinity, mx = -Infinity;
    for (let x = 0; x < W; x++) {
      const v = cost[row + x] - off;
      if (v < mn) mn = v;
      if (v > mx) mx = v;
    }
    rowOff[y] = rowMin;
    const sp = mx - mn;
    if (sp > maxSpread) maxSpread = sp;
    if (mx > maxAbs) maxAbs = mx;
  }
  return { maxSpread, maxStored: maxAbs };
}

function fromRGBA(d, W, H) {
  const l = new Uint8Array(W * H);
  for (let i = 0, j = 0; i < l.length; i++, j += 4) l[i] = lumOf(d[j], d[j + 1], d[j + 2]);
  return l;
}

function photo(W, H, seed) {
  const d = new Uint8ClampedArray(W * H * 4);
  let s = seed >>> 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    const n = (s >>> 24) * 0.12, i = (y * W + x) * 4, u = x / W, v = y / H;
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
function checker(W, H, step) {
  const d = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const v = (((x / step) | 0) + ((y / step) | 0)) & 1 ? 255 : 0, i = (y * W + x) * 4;
    d[i] = d[i + 1] = d[i + 2] = v; d[i + 3] = 255;
  }
  return d;
}
function stripes(W, H, period) {
  const d = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const v = (x % period) < period / 2 ? 255 : 0, i = (y * W + x) * 4;
    d[i] = d[i + 1] = d[i + 2] = v; d[i + 3] = 255;
  }
  return d;
}

const cases = [
  ['photo 640x360', fromRGBA(photo(640, 360, 7), 640, 360), 640, 360],
  ['photo 1280x720', fromRGBA(photo(1280, 720, 7), 1280, 720), 1280, 720],
  ['photo 480x1080 (tall)', fromRGBA(photo(480, 1080, 3), 480, 1080), 480, 1080],
  ['noise 640x360', fromRGBA(noise(640, 360, 9), 640, 360), 640, 360],
  ['noise 320x1080', fromRGBA(noise(320, 1080, 9), 320, 1080), 320, 1080],
  ['checker1 640x360', fromRGBA(checker(640, 360, 1), 640, 360), 640, 360],
  ['checker1 320x1080', fromRGBA(checker(320, 1080, 1), 320, 1080), 320, 1080],
  ['stripes2 640x360', fromRGBA(stripes(640, 360, 2), 640, 360), 640, 360],
  ['stripes2 320x1080', fromRGBA(stripes(320, 1080, 2), 320, 1080), 320, 1080],
];

for (const [name, lum, W, H] of cases) {
  const t0 = Date.now();
  const r = spreadStats(lum, W, H);
  console.log(name.padEnd(22), 'maxSpread', String(r.maxSpread).padStart(7), 'maxStored', String(r.maxStored).padStart(9), `(${Date.now() - t0}ms)`);
}
