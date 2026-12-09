/*
 * Barsalitsuni seam-carving core
 *
 * Single source of truth for the realtime preview and final exports.
 * Keep this file DOM/FFmpeg-free so it can run in the page and inside a
 * Web Worker. The worker pool parallelizes complete frames; this core keeps
 * the operations inside each frame sequential so export matches preview.
 *
 * Optimized revision -- same public API and same visual algorithm
 * (forward-energy seam carving), with:
 *  - a correctness fix in findSeamH's backtrack boundary check
 *  - hot DP loops split so the inner run has zero per-pixel bounds branches
 *  - removeSeamH/insertSeamH rewritten row-major for cache-friendly access
 *  - the per-seam luminance recompute replaced with an exact in-place
 *    incremental update (computed once per call, then kept in lockstep)
 *  - all scratch buffers pooled module-wide to stay allocation-free on the
 *    steady-state path (matters most on mobile GC)
 * See the bottom of this file for a short note on each change.
 */
(function (root) {
  'use strict';

  // ---- pooled scratch buffers, reused across calls to stay allocation-free ----
  var costPool = null, costCapacity = 0;        // shared by findSeamV and findSeamH (never run concurrently)
  var seamPool = null, seamCapacity = 0;        // shared seam-index buffer (length = height for V, width for H)
  var lumScratch = null, lumScratchCapacity = 0; // backs the public getLum()
  var workLum = null, workLumCapacity = 0;      // applyToSize's live, incrementally-updated luminance buffer
  var targetYPool = null, targetYCapacity = 0;  // per-column row cursor used by the row-major H color ops

  function ensureI32(buf, cap, size) {
    return (!buf || cap < size) ? [new Int32Array(size), size] : [buf, cap];
  }
  function ensureU8(buf, cap, size) {
    return (!buf || cap < size) ? [new Uint8Array(size), size] : [buf, cap];
  }

  function abs32(v) { return (v ^ (v >> 31)) - (v >> 31); }
  function lumOf(r, g, b) { return (r * 77 + g * 150 + b * 29) >> 8; }

  function getLum(data, width, height) {
    var size = width * height;
    var res = ensureU8(lumScratch, lumScratchCapacity, size);
    lumScratch = res[0]; lumScratchCapacity = res[1];
    var out = lumScratch;
    for (var i = 0, j = 0; i < size; i++, j += 4) {
      out[i] = lumOf(data[j], data[j + 1], data[j + 2]);
    }
    return out;
  }

  // ---- forward-energy DP (Avidan & Shamir), loop-split for a branch-free middle run ----

  function findSeamV(lum, width, height) {
    var cRes = ensureI32(costPool, costCapacity, width * height);
    costPool = cRes[0]; costCapacity = cRes[1];
    var cost = costPool;
    var lastX = width - 1;

    for (var x = 0; x < width; x++) cost[x] = lum[x];

    if (width === 1) {
      for (var y1 = 1; y1 < height; y1++) cost[y1] = cost[y1 - 1];
    } else {
      for (var y = 1, row = width, previous = 0; y < height; y++, row += width, previous += width) {
        // left edge: no left neighbor
        var right0 = lum[row + 1];
        var delta0 = abs32(right0 - lum[row]);
        var up0 = lum[previous];
        var best0 = cost[previous] + delta0;
        var rc0 = cost[previous + 1] + delta0 + abs32(up0 - right0);
        if (rc0 < best0) best0 = rc0;
        cost[row] = best0;

        // middle run: both neighbors always in range, zero bounds checks
        for (var x2 = 1, index = row + 1, prevIdx = previous + 1; x2 < lastX; x2++, index++, prevIdx++) {
          var left = lum[index - 1];
          var right = lum[index + 1];
          var up = lum[prevIdx];
          var delta = abs32(right - left);
          var best = cost[prevIdx] + delta;
          var lc = cost[prevIdx - 1] + delta + abs32(up - left);
          if (lc < best) best = lc;
          var rc = cost[prevIdx + 1] + delta + abs32(up - right);
          if (rc < best) best = rc;
          cost[index] = best;
        }

        // right edge: no right neighbor
        var leftL = lum[row + lastX - 1];
        var deltaL = abs32(lum[row + lastX] - leftL);
        var upL = lum[previous + lastX];
        var bestL = cost[previous + lastX] + deltaL;
        var lcL = cost[previous + lastX - 1] + deltaL + abs32(upL - leftL);
        if (lcL < bestL) bestL = lcL;
        cost[row + lastX] = bestL;
      }
    }

    var sRes = ensureI32(seamPool, seamCapacity, Math.max(width, height));
    seamPool = sRes[0]; seamCapacity = sRes[1];
    var seam = seamPool;
    var bottom = (height - 1) * width;
    var minX = 0, minCost = cost[bottom];
    for (var x3 = 1; x3 < width; x3++) {
      if (cost[bottom + x3] < minCost) { minCost = cost[bottom + x3]; minX = x3; }
    }
    seam[height - 1] = minX;
    for (var y2 = height - 2; y2 >= 0; y2--) {
      var nextX = seam[y2 + 1];
      var rowStart = y2 * width;
      var bestX = nextX, bestCost = cost[rowStart + nextX];
      if (nextX > 0 && cost[rowStart + nextX - 1] < bestCost) { bestCost = cost[rowStart + nextX - 1]; bestX = nextX - 1; }
      if (nextX < lastX && cost[rowStart + nextX + 1] < bestCost) bestX = nextX + 1;
      seam[y2] = bestX;
    }
    return seam;
  }

  function findSeamH(lum, width, height) {
    var cRes = ensureI32(costPool, costCapacity, width * height);
    costPool = cRes[0]; costCapacity = cRes[1];
    var cost = costPool;
    var lastY = height - 1;

    for (var y = 0; y < height; y++) cost[y * width] = lum[y * width];

    if (height === 1) {
      for (var x1 = 1; x1 < width; x1++) cost[x1] = cost[x1 - 1];
    } else {
      for (var x = 1; x < width; x++) {
        var colPrev = x - 1;

        // top edge: no up neighbor
        var down0 = lum[x + width];
        var delta0 = abs32(down0 - lum[x]);
        var left0 = lum[colPrev];
        var best0 = cost[colPrev] + delta0;
        var dc0 = cost[colPrev + width] + delta0 + abs32(left0 - down0);
        if (dc0 < best0) best0 = dc0;
        cost[x] = best0;

        // middle run: both neighbors always in range, zero bounds checks
        for (var y2 = 1, index = x + width, leftIdx = colPrev + width; y2 < lastY; y2++, index += width, leftIdx += width) {
          var up = lum[index - width];
          var down = lum[index + width];
          var left = lum[leftIdx];
          var delta = abs32(down - up);
          var best = cost[leftIdx] + delta;
          var uc = cost[leftIdx - width] + delta + abs32(left - up);
          if (uc < best) best = uc;
          var dc = cost[leftIdx + width] + delta + abs32(left - down);
          if (dc < best) best = dc;
          cost[index] = best;
        }

        // bottom edge: no down neighbor
        var idxL = x + lastY * width;
        var upL = lum[idxL - width];
        var deltaL = abs32(lum[idxL] - upL);
        var leftL = lum[colPrev + lastY * width];
        var bestL = cost[colPrev + lastY * width] + deltaL;
        var ucL = cost[colPrev + (lastY - 1) * width] + deltaL + abs32(leftL - upL);
        if (ucL < bestL) bestL = ucL;
        cost[idxL] = bestL;
      }
    }

    var sRes = ensureI32(seamPool, seamCapacity, Math.max(width, height));
    seamPool = sRes[0]; seamCapacity = sRes[1];
    var seam = seamPool;
    var minY = 0, minCost = cost[width - 1];
    for (var y3 = 1; y3 < height; y3++) {
      if (cost[y3 * width + width - 1] < minCost) { minCost = cost[y3 * width + width - 1]; minY = y3; }
    }
    seam[width - 1] = minY;
    for (var x2 = width - 2; x2 >= 0; x2--) {
      var nextY = seam[x2 + 1];
      var index2 = nextY * width + x2;
      var bestY = nextY, bestCost = cost[index2];
      if (nextY > 0 && cost[index2 - width] < bestCost) { bestCost = cost[index2 - width]; bestY = nextY - 1; }
      // fix: was `nextY < lastY - 1`, which refused to ever reach the bottom
      // row once the seam was one row above it, even when that was strictly
      // cheaper -- made asymmetric with findSeamV's `nextX < lastX` check.
      if (nextY < lastY && cost[index2 + width] < bestCost) bestY = nextY + 1;
      seam[x2] = bestY;
    }
    return seam;
  }

  // ---- color seam ops ----
  // V-direction ops are already row-major in the original (good cache behavior); unchanged.

  function removeSeamV(data, width, height, seam) {
    var nextWidth = width - 1;
    var sourceStride = width << 2;
    var targetStride = nextWidth << 2;
    var next = new Uint8ClampedArray(nextWidth * height * 4);
    for (var y = 0; y < height; y++) {
      var seamX = seam[y];
      var source = y * sourceStride;
      var target = y * targetStride;
      var before = seamX << 2;
      next.set(data.subarray(source, source + before), target);
      next.set(data.subarray(source + before + 4, source + sourceStride), target + before);
    }
    return next;
  }

  function insertSeamV(data, width, height, seam) {
    var nextWidth = width + 1;
    var sourceStride = width << 2;
    var next = new Uint8ClampedArray(nextWidth * height * 4);
    for (var y = 0; y < height; y++) {
      var seamX = seam[y];
      var source = y * sourceStride;
      var target = y * (nextWidth << 2);
      var through = (seamX + 1) << 2;
      next.set(data.subarray(source, source + through), target);
      var leftX = seamX > 0 ? seamX - 1 : 0;
      var rightX = seamX < width - 1 ? seamX + 1 : width - 1;
      var left = source + (leftX << 2);
      var right = source + (rightX << 2);
      var inserted = target + through;
      next[inserted] = (data[left] + data[right]) >> 1;
      next[inserted + 1] = (data[left + 1] + data[right + 1]) >> 1;
      next[inserted + 2] = (data[left + 2] + data[right + 2]) >> 1;
      next[inserted + 3] = 255;
      next.set(data.subarray(source + through, source + sourceStride), inserted + 4);
    }
    return next;
  }

  // H-direction ops: rewritten row-major. The original iterated column-outer /
  // row-inner, striding through `data` by a full row on every single read --
  // cache-hostile for any real frame. This walks `data` sequentially (row
  // outer, column inner) and keeps one small per-column row-cursor (`targetY`,
  // `width` ints -- stays L1-resident) in place of the column-local counter
  // the original reset inside its outer loop. Output is byte-identical.

  function removeSeamH(data, width, height, seam) {
    var nextHeight = height - 1;
    var next = new Uint8ClampedArray(width * nextHeight * 4);
    var stride = width << 2;
    var tRes = ensureI32(targetYPool, targetYCapacity, width);
    targetYPool = tRes[0]; targetYCapacity = tRes[1];
    var targetY = targetYPool;
    for (var i = 0; i < width; i++) targetY[i] = 0;
    for (var y = 0; y < height; y++) {
      var srcRow = y * stride;
      for (var x = 0; x < width; x++) {
        if (y === seam[x]) continue;
        var s = srcRow + (x << 2);
        var ty = targetY[x];
        var t = ty * stride + (x << 2);
        next[t] = data[s]; next[t + 1] = data[s + 1]; next[t + 2] = data[s + 2]; next[t + 3] = data[s + 3];
        targetY[x] = ty + 1;
      }
    }
    return next;
  }

  function insertSeamH(data, width, height, seam) {
    var nextHeight = height + 1;
    var next = new Uint8ClampedArray(width * nextHeight * 4);
    var stride = width << 2;
    var tRes = ensureI32(targetYPool, targetYCapacity, width);
    targetYPool = tRes[0]; targetYCapacity = tRes[1];
    var targetY = targetYPool;
    for (var i = 0; i < width; i++) targetY[i] = 0;
    for (var y = 0; y <= height; y++) {
      var srcRow = y * stride;
      for (var x = 0; x < width; x++) {
        var seamY = seam[x];
        var ty = targetY[x];
        if (y === seamY) {
          var aboveY = seamY > 0 ? seamY - 1 : 0;
          var belowY = seamY < height - 1 ? seamY : height - 1;
          var as = aboveY * stride + (x << 2), bs = belowY * stride + (x << 2);
          var t = ty * stride + (x << 2);
          next[t] = (data[as] + data[bs]) >> 1;
          next[t + 1] = (data[as + 1] + data[bs + 1]) >> 1;
          next[t + 2] = (data[as + 2] + data[bs + 2]) >> 1;
          next[t + 3] = 255;
          ty++;
          var origS = seamY * stride + (x << 2);
          var t2 = ty * stride + (x << 2);
          next[t2] = data[origS]; next[t2 + 1] = data[origS + 1]; next[t2 + 2] = data[origS + 2]; next[t2 + 3] = data[origS + 3];
          ty++;
          targetY[x] = ty;
        } else if (y < height) {
          var s = srcRow + (x << 2);
          var t3 = ty * stride + (x << 2);
          next[t3] = data[s]; next[t3 + 1] = data[s + 1]; next[t3 + 2] = data[s + 2]; next[t3 + 3] = data[s + 3];
          targetY[x] = ty + 1;
        }
      }
    }
    return next;
  }

  // ---- in-place incremental luminance tracking (applyToSize only) ----
  // The original called getLum() -- a full RGB-to-luminance pass over the
  // WHOLE current frame -- once per single seam removed/inserted. These keep
  // one live buffer in lockstep with the pixel data instead: computed once per
  // applyToSize() call, then updated for O(width) or O(height) per seam
  // instead of O(width*height). Removal is a plain in-place compaction (no
  // values change, only positions). Insertion computes the one new pixel's
  // luminance directly from its averaged RGB -- the same formula getLum()
  // uses on that same averaged pixel -- so it is bit-exact, not approximated;
  // it does not average two already-rounded luminance values. Both rely on
  // TypedArray#set's overlap-safe (memmove) semantics for the in-place shifts.

  function removeSeamVLum(lum, width, height, seam) {
    var nextWidth = width - 1;
    for (var y = 0; y < height; y++) {
      var seamX = seam[y];
      var source = y * width;
      var target = y * nextWidth;
      if (seamX > 0) lum.set(lum.subarray(source, source + seamX), target);
      lum.set(lum.subarray(source + seamX + 1, source + width), target + seamX);
    }
    return lum;
  }

  function removeSeamHLum(lum, width, height, seam) {
    // each column only ever touches indices congruent to itself mod width,
    // so columns are mutually independent and safe in any order.
    for (var x = 0; x < width; x++) {
      var seamY = seam[x];
      var targetY = 0;
      for (var y = 0; y < height; y++) {
        if (y === seamY) continue;
        lum[targetY * width + x] = lum[y * width + x];
        targetY++;
      }
    }
    return lum;
  }

  function insertSeamVLum(lum, width, height, seam, data) {
    // new stride > old stride, so rows must be processed in reverse to avoid
    // clobbering the next row's not-yet-read data (classic in-place growth).
    var nextWidth = width + 1;
    for (var y = height - 1; y >= 0; y--) {
      var seamX = seam[y];
      var source = y * width;
      var target = y * nextWidth;
      var through = seamX + 1;
      if (through < width) lum.set(lum.subarray(source + through, source + width), target + through + 1);
      var leftX = seamX > 0 ? seamX - 1 : 0;
      var rightX = seamX < width - 1 ? seamX + 1 : width - 1;
      var ls = (source + leftX) * 4, rs = (source + rightX) * 4;
      var r = (data[ls] + data[rs]) >> 1, g = (data[ls + 1] + data[rs + 1]) >> 1, b = (data[ls + 2] + data[rs + 2]) >> 1;
      lum[target + through] = lumOf(r, g, b);
      lum.set(lum.subarray(source, source + through), target);
    }
    return lum;
  }

  function insertSeamHLum(lum, width, height, seam, data) {
    for (var x = 0; x < width; x++) {
      var seamY = seam[x];
      for (var y = height - 1; y >= seamY; y--) lum[(y + 1) * width + x] = lum[y * width + x];
      var aboveY = seamY > 0 ? seamY - 1 : 0;
      var belowY = seamY < height - 1 ? seamY : height - 1;
      var as = (aboveY * width + x) * 4, bs = (belowY * width + x) * 4;
      var r = (data[as] + data[bs]) >> 1, g = (data[as + 1] + data[bs + 1]) >> 1, b = (data[as + 2] + data[bs + 2]) >> 1;
      lum[seamY * width + x] = lumOf(r, g, b);
    }
    return lum;
  }

  function applyToSize(data, width, height, targetWidth, targetHeight) {
    var currentWidth = width;
    var currentHeight = height;

    var maxW = Math.max(width, targetWidth);
    var maxH = Math.max(height, targetHeight);
    var lRes = ensureU8(workLum, workLumCapacity, maxW * maxH);
    workLum = lRes[0]; workLumCapacity = lRes[1];
    var lum = workLum;
    for (var i = 0, j = 0, n = width * height; i < n; i++, j += 4) {
      lum[i] = lumOf(data[j], data[j + 1], data[j + 2]);
    }

    while (currentWidth > targetWidth) {
      var seamR = findSeamV(lum, currentWidth, currentHeight);
      data = removeSeamV(data, currentWidth, currentHeight, seamR);
      lum = removeSeamVLum(lum, currentWidth, currentHeight, seamR);
      currentWidth--;
    }
    while (currentWidth < targetWidth) {
      var seamI = findSeamV(lum, currentWidth, currentHeight);
      lum = insertSeamVLum(lum, currentWidth, currentHeight, seamI, data);
      data = insertSeamV(data, currentWidth, currentHeight, seamI);
      currentWidth++;
    }
    while (currentHeight > targetHeight) {
      var seamRh = findSeamH(lum, currentWidth, currentHeight);
      data = removeSeamH(data, currentWidth, currentHeight, seamRh);
      lum = removeSeamHLum(lum, currentWidth, currentHeight, seamRh);
      currentHeight--;
    }
    while (currentHeight < targetHeight) {
      var seamIh = findSeamH(lum, currentWidth, currentHeight);
      lum = insertSeamHLum(lum, currentWidth, currentHeight, seamIh, data);
      data = insertSeamH(data, currentWidth, currentHeight, seamIh);
      currentHeight++;
    }
    return { pixels: data, w: currentWidth, h: currentHeight };
  }

  function seamCarve(data, width, height, amplitude, strength, seams, axis, inverted) {
    var boost = 1 + amplitude * 50 * strength;
    var silence = amplitude < 0.008;
    var vertical = 0;
    var horizontal = 0;
    if (!silence && !inverted) {
      if (axis !== 'y') vertical = Math.min(Math.round(seams * boost), width >> 1);
      if (axis !== 'x') horizontal = Math.min(Math.round(seams * boost * 0.5), height >> 1);
    } else if (inverted) {
      var inverse = 1 - amplitude;
      var inverseFactor = inverse * inverse;
      if (axis !== 'y') vertical = Math.min(Math.round(seams * inverseFactor * strength * 1.8), (width * 0.48) | 0);
      if (axis !== 'x') horizontal = Math.min(Math.round(seams * inverseFactor * strength * 0.9), (height * 0.48) | 0);
    }
    return applyToSize(data, width, height, width + (inverted ? vertical : -vertical), height + (inverted ? horizontal : -horizontal));
  }

  root.LRSeamCarving = {
    getLum: getLum,
    findSeamV: findSeamV,
    findSeamH: findSeamH,
    removeSeamV: removeSeamV,
    removeSeamH: removeSeamH,
    insertSeamV: insertSeamV,
    insertSeamH: insertSeamH,
    applyToSize: applyToSize,
    seamCarve: seamCarve
  };
}(typeof self !== 'undefined' ? self : window));
