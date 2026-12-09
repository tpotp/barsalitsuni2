/* ═══════════════════════════════════════════════════════════════
   LIQUID REACTOR PRO — SEAM CARVING WEB WORKER
   Off-thread seam carving with Transferable ArrayBuffers
   Double-buffer protocol: main thread renders frame N-1
   while this worker processes frame N.
   ═══════════════════════════════════════════════════════════════ */
'use strict';

/* ── Pooled buffers (reused across frames) ── */
var _cost = null, _costCap = 0, _seam = null, _seamCap = 0;
var _costH = null, _costHCap = 0, _seamH = null, _seamHCap = 0;
var _lum = null, _lumCap = 0;
var _poolA = null, _poolB = null, _poolCapA = 0, _poolCapB = 0, _poolUse = 0;

function getPoolBuf(n) {
  _poolUse = (_poolUse + 1) & 1;
  if (_poolUse) { if (!_poolA || _poolCapA < n) { _poolA = new Uint8ClampedArray(n); _poolCapA = n; } return _poolA; }
  else { if (!_poolB || _poolCapB < n) { _poolB = new Uint8ClampedArray(n); _poolCapB = n; } return _poolB; }
}

function ensureI32(buf, cap, n) {
  return (!buf || cap < n) ? [new Int32Array(n), n] : [buf, cap];
}

function getLum(data, w, h) {
  var n = w * h;
  if (!_lum || _lumCap < n) { _lum = new Uint8Array(n); _lumCap = n; }
  for (var i = 0, j = 0; i < n; i++, j += 4)
    _lum[i] = (data[j] * 77 + data[j + 1] * 150 + data[j + 2] * 29) >> 8;
  return _lum;
}

function findSeamV(lum, w, h) {
  var r = ensureI32(_cost, _costCap, w * h); _cost = r[0]; _costCap = r[1];
  var cost = _cost, w1 = w - 1;
  for (var x = 0; x < w; x++) cost[x] = lum[x];
  for (var y = 1, row = w, prev = 0; y < h; y++, row += w, prev += w) {
    for (var x = 0, i = row; x < w; x++, i++) {
      var L = (x > 0 ? lum[i - 1] : lum[i]) | 0, R = (x < w1 ? lum[i + 1] : lum[i]) | 0, U = lum[prev + x] | 0;
      var d = R - L; d = (d ^ (d >> 31)) - (d >> 31); var mc = cost[prev + x] + d;
      if (x > 0) { var dL = U - L; dL = (dL ^ (dL >> 31)) - (dL >> 31); var m1 = cost[prev + x - 1] + d + dL; if (m1 < mc) mc = m1; }
      if (x < w1) { var dR = U - R; dR = (dR ^ (dR >> 31)) - (dR >> 31); var m2 = cost[prev + x + 1] + d + dR; if (m2 < mc) mc = m2; }
      cost[i] = mc;
    }
  }
  var sr = ensureI32(_seam, _seamCap, h); _seam = sr[0]; _seamCap = sr[1];
  var seam = _seam, base = (h - 1) * w, minX = 0, minC = cost[base];
  for (var x = 1; x < w; x++) { var c = cost[base + x]; if (c < minC) { minC = c; minX = x; } }
  seam[h - 1] = minX;
  for (var y = h - 2; y >= 0; y--) {
    var x = seam[y + 1], rr = y * w, bx = x, mc = cost[rr + x];
    if (x > 0 && cost[rr + x - 1] < mc) { mc = cost[rr + x - 1]; bx = x - 1; }
    if (x < w1 && cost[rr + x + 1] < mc) bx = x + 1;
    seam[y] = bx;
  }
  return seam;
}

function findSeamH(lum, w, h) {
  var r = ensureI32(_costH, _costHCap, w * h); _costH = r[0]; _costHCap = r[1];
  var cost = _costH, h1 = h - 1;
  for (var y = 0; y < h; y++) cost[y * w] = lum[y * w];
  for (var x = 1; x < w; x++) {
    for (var y = 0, i = x; y < h; y++, i += w) {
      var U = (y > 0 ? lum[i - w] : lum[i]) | 0, D = (y < h1 ? lum[i + w] : lum[i]) | 0, Lv = lum[i - 1] | 0;
      var d = D - U; d = (d ^ (d >> 31)) - (d >> 31); var mc = cost[i - 1] + d;
      if (y > 0) { var dU = Lv - U; dU = (dU ^ (dU >> 31)) - (dU >> 31); var m1 = cost[i - 1 - w] + d + dU; if (m1 < mc) mc = m1; }
      if (y < h1) { var dD = Lv - D; dD = (dD ^ (dD >> 31)) - (dD >> 31); var m2 = cost[i - 1 + w] + d + dD; if (m2 < mc) mc = m2; }
      cost[i] = mc;
    }
  }
  var sr = ensureI32(_seamH, _seamHCap, w); _seamH = sr[0]; _seamHCap = sr[1];
  var seam = _seamH, minY = 0, minC = cost[w - 1];
  for (var y = 1; y < h; y++) { var c = cost[y * w + w - 1]; if (c < minC) { minC = c; minY = y; } }
  seam[w - 1] = minY;
  for (var x = w - 2; x >= 0; x--) {
    var y = seam[x + 1], ii = y * w + x, by = y, mc = cost[ii];
    if (y > 0 && cost[ii - w] < mc) { mc = cost[ii - w]; by = y - 1; }
    if (y < h1 - 1 && cost[ii + w] < mc) by = y + 1;
    seam[x] = by;
  }
  return seam;
}

function removeSeamV(data, w, h, seam) {
  var nw = w - 1, s4 = w << 2, ns4 = nw << 2, next = getPoolBuf(nw * h * 4);
  for (var y = 0; y < h; y++) {
    var sx = seam[y], o = y * s4, n = y * ns4, pre = sx << 2;
    next.set(data.subarray(o, o + pre), n);
    next.set(data.subarray(o + pre + 4, o + s4), n + pre);
  }
  return next;
}

function removeSeamH(data, w, h, seam) {
  var nh = h - 1, next = getPoolBuf(w * nh * 4);
  for (var x = 0; x < w; x++) {
    var sy = seam[x], ny = 0;
    for (var y = 0; y < h; y++) {
      if (y === sy) continue;
      var o = (y * w + x) << 2, n = (ny * w + x) << 2;
      next[n] = data[o]; next[n + 1] = data[o + 1]; next[n + 2] = data[o + 2]; next[n + 3] = data[o + 3];
      ny++;
    }
  }
  return next;
}

function insertSeamV(data, w, h, seam) {
  var nw = w + 1, s4 = w << 2, next = getPoolBuf(nw * h * 4);
  for (var y = 0; y < h; y++) {
    var sx = seam[y], o = y * s4, n = y * (nw << 2), pre = (sx + 1) << 2;
    next.set(data.subarray(o, o + pre), n);
    var lx = sx > 0 ? sx - 1 : 0, rx = sx < w - 1 ? sx + 1 : w - 1;
    var lo = o + (lx << 2), ro = o + (rx << 2), ni = n + pre;
    next[ni] = (data[lo] + data[ro]) >> 1; next[ni + 1] = (data[lo + 1] + data[ro + 1]) >> 1;
    next[ni + 2] = (data[lo + 2] + data[ro + 2]) >> 1; next[ni + 3] = 255;
    next.set(data.subarray(o + pre, o + s4), n + pre + 4);
  }
  return next;
}

function insertSeamH(data, w, h, seam) {
  var nh = h + 1, next = getPoolBuf(w * nh * 4);
  for (var x = 0; x < w; x++) {
    var sy = seam[x], ny = 0;
    for (var y = 0; y < h + 1; y++) {
      var n = (ny * w + x) << 2;
      if (y === sy) {
        var ay = sy > 0 ? sy - 1 : 0, by2 = sy < h - 1 ? sy : h - 1;
        var ao = (ay * w + x) << 2, bo = (by2 * w + x) << 2;
        next[n] = (data[ao] + data[bo]) >> 1; next[n + 1] = (data[ao + 1] + data[bo + 1]) >> 1;
        next[n + 2] = (data[ao + 2] + data[bo + 2]) >> 1; next[n + 3] = 255;
        ny++;
        var op = (sy * w + x) << 2; n = (ny * w + x) << 2;
        next[n] = data[op]; next[n + 1] = data[op + 1]; next[n + 2] = data[op + 2]; next[n + 3] = 255;
        ny++;
      } else if (y < h) {
        var op = (y * w + x) << 2;
        next[n] = data[op]; next[n + 1] = data[op + 1]; next[n + 2] = data[op + 2]; next[n + 3] = 255;
        ny++;
      }
    }
  }
  return next;
}

/* ── Datamosh (CPU-side for recording export) ── */
var _dmBuf = { data: null, w: 0, h: 0 };

function applyDM(srcPx, w, h, ampVal, dmB, dmC, dmM) {
  var bs = dmB | 0; if (bs < 4) bs = 4;
  var corr = dmC, mblur = dmM;
  if (!_dmBuf.data || _dmBuf.w !== w || _dmBuf.h !== h) {
    _dmBuf.data = new Uint8ClampedArray(srcPx); _dmBuf.w = w; _dmBuf.h = h; return srcPx;
  }
  var result = new Uint8ClampedArray(srcPx);
  var bC = Math.ceil(w / bs), bR = Math.ceil(h / bs);
  var nCorr = Math.floor(bC * bR * corr * ampVal * 0.8) | 0;
  for (var k = 0; k < nCorr; k++) {
    var bx = (Math.random() * bC) | 0, by = (Math.random() * bR) | 0;
    var mvx = ((Math.random() - 0.5) * corr * bC * 4) | 0;
    var mvy = ((Math.random() - 0.5) * corr * bR * 2) | 0;
    var sbx = bx + mvx; if (sbx < 0) sbx = 0; else if (sbx >= bC) sbx = bC - 1;
    var sby = by + mvy; if (sby < 0) sby = 0; else if (sby >= bR) sby = bR - 1;
    var x0 = bx * bs, y0 = by * bs, sx0 = sbx * bs, sy0 = sby * bs;
    for (var dy = 0; dy < bs; dy++) {
      var dY = y0 + dy, sY = sy0 + dy; if (dY >= h || sY >= h) continue;
      var dR = dY * w, sR = sY * w;
      for (var dx = 0; dx < bs; dx++) {
        var dX = x0 + dx, sX = sx0 + dx; if (dX >= w || sX >= w) continue;
        var di = (dR + dX) << 2, si = (sR + sX) << 2;
        result[di] = _dmBuf.data[si]; result[di + 1] = _dmBuf.data[si + 1];
        result[di + 2] = _dmBuf.data[si + 2]; result[di + 3] = 255;
      }
    }
  }
  if (mblur > 0.05) {
    var al = mblur * 0.6, invA = 1 - al;
    for (var i = 0, n = (w * h) << 2; i < n; i += 4) {
      result[i] = (result[i] * invA + _dmBuf.data[i] * al) | 0;
      result[i + 1] = (result[i + 1] * invA + _dmBuf.data[i + 1] * al) | 0;
      result[i + 2] = (result[i + 2] * invA + _dmBuf.data[i + 2] * al) | 0;
    }
  }
  var tC = Math.floor(corr * ampVal * 8) | 0;
  for (var t = 0; t < tC; t++) {
    var ty = (Math.random() * h) | 0;
    var sh = ((Math.random() - 0.5) * corr * 40) | 0;
    var sl2 = Math.min(h - 1, Math.max(0, ty + ((Math.random() * 4) | 0)));
    var ll = ((Math.random() * 0.5 + 0.1) * w) | 0;
    var stX = (Math.random() * (w - ll)) | 0;
    var tyR = ty * w, slR = sl2 * w;
    for (var dx = 0; dx < ll; dx++) {
      var sx2 = stX + dx + sh; if (sx2 < 0 || sx2 >= w) continue;
      var di2 = (tyR + stX + dx) << 2, si2 = (slR + sx2) << 2;
      result[di2] = result[si2]; result[di2 + 1] = result[si2 + 1]; result[di2 + 2] = result[si2 + 2];
    }
  }
  var ur = 0.12 + (1 - corr) * 0.2, invUR = 1 - ur;
  for (var i = 0, n = (w * h) << 2; i < n; i += 4) {
    _dmBuf.data[i] = (_dmBuf.data[i] * invUR + srcPx[i] * ur) | 0;
    _dmBuf.data[i + 1] = (_dmBuf.data[i + 1] * invUR + srcPx[i + 1] * ur) | 0;
    _dmBuf.data[i + 2] = (_dmBuf.data[i + 2] * invUR + srcPx[i + 2] * ur) | 0;
  }
  return result;
}

/* ── Main seam carve pipeline ── */
function seamCarve(px, W, H, ampVal, strVal, nSeam, axis, isInv, useDM, dmB, dmC, dmM, maxV, maxH) {
  var boost = 1 + ampVal * 80 * strVal;
  var silence = ampVal < 0.002;
  var nV = 0, nH = 0;

  if (!silence && !isInv) {
    if (axis !== 'y') { nV = Math.min(Math.round(nSeam * boost), W >> 1); if (nV < 0) nV = 0; }
    if (axis !== 'x') { nH = Math.min(Math.round(nSeam * boost * 0.7), H >> 1); if (nH < 0) nH = 0; }
  } else if (isInv) {
    var inv1 = 1 - ampVal, invF = inv1 * inv1;
    if (axis !== 'y') { nV = Math.min(Math.round(nSeam * invF * strVal * 1.8), (W * 0.48) | 0); if (nV < 0) nV = 0; }
    if (axis !== 'x') { nH = Math.min(Math.round(nSeam * invF * strVal * 0.9), (H * 0.48) | 0); if (nH < 0) nH = 0; }
  }

  if (nV > maxV) nV = maxV;
  if (nH > maxH) nH = maxH;

  var curW = W, curH = H;
  if (isInv) {
    for (var i = 0; i < nV; i++) { var lum = getLum(px, curW, curH); px = insertSeamV(px, curW, curH, findSeamV(lum, curW, curH)); curW++; }
    for (var j = 0; j < nH; j++) { var lum = getLum(px, curW, curH); px = insertSeamH(px, curW, curH, findSeamH(lum, curW, curH)); curH++; }
  } else {
    for (var i = 0; i < nV; i++) { var lum = getLum(px, curW, curH); px = removeSeamV(px, curW, curH, findSeamV(lum, curW, curH)); curW--; }
    for (var j = 0; j < nH; j++) { var lum = getLum(px, curW, curH); px = removeSeamH(px, curW, curH, findSeamH(lum, curW, curH)); curH--; }
  }

  if (useDM && (nV > 0 || nH > 0 || isInv)) {
    px = applyDM(px, curW, curH, ampVal, dmB, dmC, dmM);
  }

  return { pixels: px, w: curW, h: curH };
}

/* ── CPU Benchmark (for hardware tier detection) ── */
function cpuBenchmark() {
  var W = 160, H = 120, n = W * H * 4;
  var px = new Uint8ClampedArray(n);
  for (var i = 0; i < n; i += 4) { px[i] = (i * 3) & 255; px[i + 1] = (i * 7) & 255; px[i + 2] = (i * 11) & 255; px[i + 3] = 255; }
  var ITERS = 8, t0 = performance.now();
  var curW = W;
  for (var it = 0; it < ITERS; it++) {
    var lum = getLum(px, curW, H);
    var seam = findSeamV(lum, curW, H);
    px = removeSeamV(px, curW, H, seam);
    curW--;
  }
  return (performance.now() - t0) / ITERS;
}

/* ═══ MESSAGE HANDLER ═══ */
self.onmessage = function (e) {
  var msg = e.data;

  if (msg.cmd === 'carve') {
    var px = new Uint8ClampedArray(msg.pixels);
    var res = seamCarve(
      px, msg.W, msg.H, msg.amp, msg.str, msg.nSeam,
      msg.axis, msg.isInv, msg.useDM,
      msg.dmB, msg.dmC, msg.dmM,
      msg.maxV, msg.maxH
    );
    /* Transfer the result buffer back (zero-copy) */
    var outBuf = res.pixels.buffer.slice(0, res.w * res.h * 4);
    var outArr = new Uint8ClampedArray(outBuf);
    outArr.set(res.pixels.subarray(0, res.w * res.h * 4));
    self.postMessage({ cmd: 'result', pixels: outBuf, w: res.w, h: res.h, id: msg.id }, [outBuf]);
  }
  else if (msg.cmd === 'bench') {
    var cpuMs = cpuBenchmark();
    self.postMessage({ cmd: 'bench-result', cpuMs: cpuMs });
  }
};

self.postMessage({ cmd: 'ready' });


