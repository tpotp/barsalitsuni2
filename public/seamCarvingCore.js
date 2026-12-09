/* * Barsalitsuni seam-carving core (v2.0.0) * * Single source of truth for realtime preview and final exports (DOM/FFmpeg-free, * runs identically on main thread and inside Web Workers). * * v2 Upgrades: * 1. Adaptive 3-Tier Device Scaling (`detectCapabilities()`): Tier 0 (low-end mobile), * Tier 1 (mid mobile / laptop), Tier 2 (high-end PC / WebGPU). * 2. Unlocked WebGPU for 1080p/4K+: dynamic shared-memory (<= 1536) and storage-DP * (> 1536) in WGSL with packed energyBias inside `lum` bits 8..31. * 3. Perceptual Saliency + Temporal Coherence: * - Zero-alloc `spectralResidual64` (2D 64x64 FFT) + Scharr gradient/structure + * skin/face-region protection. * - Fast block/DIS-style motion flow + adaptive energy EMA + scene-cut reset. * - `energyBias` injection in `findSeamV`, `findSeamH`, `dpSeam`, and WGSL. * 4. Hybrid 16:9 -> 9:16 Retargeting Without Crop: * - Protected seam carving budget + Lightweight Bijective Conformal Mesh * (Cotangent Laplacian + PCG + strict det > 0 Bijection Correction) + * sharp Catmull-Rom bicubic resampling. * 5. Nonlinear Audiovisual Coupling (`AudioVisualDynamics`): * - Multiband vector `{ sub, mids, flux, centroid }` -> Van der Pol / damped-spring * inertia + Kuramoto phase synchronization. */
(function (root) { 'use strict';
// ---- pooled scratch buffers (allocation-free steady state) ----
var costPool = null, costCapacity = 0; var seamPool = null, seamCapacity = 0; var lumScratch = null, lumScratchCapacity = 0; var workLum = null, workLumCapacity = 0; var workBias = null, workBiasCapacity = 0; var targetYPool = null, targetYCapacity = 0; var fpxA = null, fpxB = null, fpxCap = 0; var flumA = null, flumB = null, flumCap = 0; var fbiasA = null, fbiasB = null, fbiasCap = 0;
// ---- precomputed 64-pt FFT tables + zero-alloc Spectral Residual pools ----
var SR_N = 64; var SR_SIZE = 4096; var BITREV64 = new Uint8Array(SR_N); var COS64 = new Float32Array(32); var SIN64 = new Float32Array(32); (function initFFT64() { for (var i = 0; i < SR_N; i++) { BITREV64[i] = ((i & 1) << 5) | ((i & 2) << 3) | ((i & 4) << 1) | ((i & 8) >> 1) | ((i & 16) >> 3) | ((i & 32) >> 5); } for (var k = 0; k < 32; k++) { var a = (2 * Math.PI * k) / SR_N; COS64[k] = Math.cos(a); SIN64[k] = Math.sin(a); } }()); var srReal = new Float32Array(SR_SIZE); var srImag = new Float32Array(SR_SIZE); var srLogAmp = new Float32Array(SR_SIZE); var srSmooth = new Float32Array(SR_SIZE); var srCosP = new Float32Array(SR_SIZE); var srSinP = new Float32Array(SR_SIZE); var srDefaultOut = new Float32Array(SR_SIZE); var srTempBlur = new Float32Array(SR_SIZE); var srRowRe = new Float32Array(SR_N); var srRowIm = new Float32Array(SR_N); var srGrad64 = new Float32Array(SR_SIZE); var srSkin64 = new Float32Array(SR_SIZE); var srRawBias64 = new Float32Array(SR_SIZE); var srBiasOutPool = null, srBiasOutCap = 0; var srAlignedIn = null, srAlignedInCap = 0; function ensureI32(buf, cap, size) { return (!buf || cap < size) ? [new Int32Array(size), size] : [buf, cap]; } function ensureU8(buf, cap, size) { return (!buf || cap < size) ? [new Uint8Array(size), size] : [buf, cap]; } function ensureFast(cap, needBias) { if (fpxCap < cap) { fpxA = new Uint32Array(cap); fpxB = new Uint32Array(cap); flumA = new Uint8Array(cap); flumB = new Uint8Array(cap); fpxCap = cap; flumCap = cap; } if (needBias && fbiasCap < cap) { fbiasA = new Int32Array(cap); fbiasB = new Int32Array(cap); fbiasCap = cap; } }
// ---- 3-Tier Adaptive Capability Detection ----
var forcedTier = null; var cachedCaps = null; var webgpuVerifiedFlag = null; function hasWasmSupport() { return typeof WebAssembly !== 'undefined' && typeof WASM_SIMD_B64 === 'string' && WASM_SIMD_B64.length > 0; } function detectWasmSimdSync() { if (typeof WebAssembly === 'undefined' || !WASM_SIMD_B64) return false; try { return WebAssembly.validate(b64ToBytes(WASM_SIMD_B64)); } catch (e) { return false; } } function buildTierConfig(tier) { if (tier === 0) { return { tier: 0, label: 'tier0-mobile-low', saliencyStride: 2, enableSaliency: true, enableSkinProtect: false, enableTemporal: true, temporalMode: 'ema-light', meshGridX: 13, meshGridY: 9, meshPcgIters: 16, meshOuterIters: 2, resampleMode: 'hermite', gpuStepsPerDispatch: 4, gpuMaxBatch: 4 }; } if (tier === 1) { return { tier: 1, label: 'tier1-balanced', saliencyStride: 1, enableSaliency: true, enableSkinProtect: true, enableTemporal: true, temporalMode: 'dis-ema', meshGridX: 17, meshGridY: 13, meshPcgIters: 24, meshOuterIters: 3, resampleMode: 'catmull-rom', gpuStepsPerDispatch: 8, gpuMaxBatch: 8 }; } return { tier: 2, label: 'tier2-pro-webgpu', saliencyStride: 1, enableSaliency: true, enableSkinProtect: true, enableTemporal: true, temporalMode: 'dis-ema-full', meshGridX: 25, meshGridY: 17, meshPcgIters: 30, meshOuterIters: 4, resampleMode: 'catmull-rom', gpuStepsPerDispatch: 8, gpuMaxBatch: 16 }; } function detectCapabilities(opts) { var refresh = opts && opts.refresh; if (cachedCaps && !refresh && forcedTier === null) return cachedCaps; var nav = (typeof navigator !== 'undefined') ? navigator : null; var cores = (nav && typeof nav.hardwareConcurrency === 'number' && nav.hardwareConcurrency > 0) ? nav.hardwareConcurrency : 4; var memoryGB = (nav && typeof nav.deviceMemory === 'number' && nav.deviceMemory > 0) ? nav.deviceMemory : null; var ua = (nav && typeof nav.userAgent === 'string') ? nav.userAgent : ''; var isMobile = /Android|iPhone|iPad|iPod|Mobile|Tablet/i.test(ua); var hasWasm = hasWasmSupport(); var hasWasmSimd = wasm ? (wasm.name === 'wasm-simd') : detectWasmSimdSync(); var hasWebGPU = !!(nav && nav.gpu && typeof nav.gpu.requestAdapter === 'function'); var hasOffscreen = (typeof OffscreenCanvas !== 'undefined'); var tier; if (forcedTier !== null) { tier = forcedTier; } else { var lowMem = memoryGB !== null && memoryGB <= 3; var highMem = memoryGB === null ? (!isMobile && cores >= 8) : memoryGB >= 8; if ((isMobile && (cores <= 4 || lowMem || !hasWasmSimd)) || (!hasWasmSimd && cores <= 2)) { tier = 0; } else if ( (hasWebGPU && webgpuVerifiedFlag !== false && !isMobile && cores >= 4) || (hasWebGPU && webgpuVerifiedFlag === true) || (!isMobile && cores >= 8 && highMem && hasWasmSimd) ) { tier = 2; } else { tier = 1; } } var caps = { tier: tier, label: buildTierConfig(tier).label, cores: cores, memoryGB: memoryGB, isMobile: isMobile, hasWasm: hasWasm, hasWasmSimd: hasWasmSimd, hasWebGPU: hasWebGPU, webgpuVerified: webgpuVerifiedFlag, hasOffscreenCanvas: hasOffscreen, tierConfig: buildTierConfig(tier) }; if (forcedTier === null) cachedCaps = caps; return caps; } function detectCapabilitiesAsync() { var nav = (typeof navigator !== 'undefined') ? navigator : null; if (!nav || !nav.gpu || typeof nav.gpu.requestAdapter !== 'function') { webgpuVerifiedFlag = false; cachedCaps = null; return Promise.resolve(detectCapabilities({ refresh: true })); } return nav.gpu.requestAdapter().then(function (adapter) { webgpuVerifiedFlag = !!adapter; cachedCaps = null; return detectCapabilities({ refresh: true }); }, function () { webgpuVerifiedFlag = false; cachedCaps = null; return detectCapabilities({ refresh: true }); }); } function getTier() { return detectCapabilities().tier; } function setTier(tier) { if (tier === null || tier === undefined || tier === 'auto') { forcedTier = null; } else { var t = tier | 0; forcedTier = t < 0 ? 0 : (t > 2 ? 2 : t); } cachedCaps = null; return detectCapabilities({ refresh: true }); }
// ---- Audio envelope shaping ----
function shapeAudioEnvelope(levels) { var n = levels ? levels.length : 0; var values = new Float32Array(n), sorted = new Float32Array(n), max = 0; for (var i = 0; i < n; i++) { var value = Number(levels[i]); if (!isFinite(value) || value < 0) value = 0; values[i] = value; sorted[i] = value; if (value > max) max = value; } if (!(max > 0)) return values; sorted.sort(); var floor = sorted[Math.floor((n - 1) * 0.12)]; var ceiling = sorted[Math.floor((n - 1) * 0.88)]; if (!(ceiling > floor + 1e-7)) { for (var steady = 0; steady < n; steady++) values[steady] = values[steady] > 0 ? 0.78 : 0; return values; } var span = ceiling - floor; for (var j = 0; j < n; j++) { var relative = Math.min(1, values[j] / ceiling); var robust = Math.max(0, Math.min(1, (values[j] - floor) / span)); var shaped = Math.pow(robust, 0.55) * 0.8 + Math.pow(relative, 0.75) * 0.2; values[j] = values[j] > floor ? Math.min(1, 0.12 + shaped * 0.88) : 0; } return values; } function abs32(v) { return (v ^ (v >> 31)) - (v >> 31); } 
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

  function boxBlur3x3_64(src, dst) {
    for (var y = 0; y < SR_N; y++) {
      var ym = y > 0 ? y - 1 : 0, yp = y < 63 ? y + 1 : 63;
      var r0 = ym * SR_N, r1 = y * SR_N, r2 = yp * SR_N;
      for (var x = 0; x < SR_N; x++) {
        var xm = x > 0 ? x - 1 : 0, xp = x < 63 ? x + 1 : 63;
        dst[r1 + x] = (
          src[r0 + xm] + src[r0 + x] + src[r0 + xp] +
          src[r1 + xm] + src[r1 + x] + src[r1 + xp] +
          src[r2 + xm] + src[r2 + x] + src[r2 + xp]
        ) * (1 / 9);
      }
    }
  }

  function fft64_1d(re, im, inverse) {
    var i, j, tmp;
    for (i = 0; i < SR_N; i++) {
      j = BITREV64[i];
      if (i < j) {
        tmp = re[i]; re[i] = re[j]; re[j] = tmp;
        tmp = im[i]; im[i] = im[j]; im[j] = tmp;
      }
    }
    var dir = inverse ? 1 : -1;
    for (var len = 2; len <= SR_N; len <<= 1) {
      var half = len >> 1;
      var step = SR_N / len;
      for (var start = 0; start < SR_N; start += len) {
        for (var k = 0; k < half; k++) {
          var tIdx = k * step;
          var wr = COS64[tIdx];
          var wi = dir * SIN64[tIdx];
          var a = start + k, b = a + half;
          var br = re[b], bi = im[b];
          var tr = wr * br - wi * bi;
          var ti = wr * bi + wi * br;
          re[b] = re[a] - tr;
          im[b] = im[a] - ti;
          re[a] += tr;
          im[a] += ti;
        }
      }
    }
    if (inverse) {
      for (i = 0; i < SR_N; i++) { re[i] *= 1 / SR_N; im[i] *= 1 / SR_N; }
    }
  }

  function spectralResidual64(lum, width, height, outOpt) {
    var out = outOpt || srDefaultOut;
    var sxStep = width / SR_N, syStep = height / SR_N;
    var y, x, i;
    for (y = 0; y < SR_N; y++) {
      var sy = Math.min(height - 1, Math.floor((y + 0.5) * syStep)) * width;
      var rOff = y * SR_N;
      for (x = 0; x < SR_N; x++) {
        var sx = Math.min(width - 1, Math.floor((x + 0.5) * sxStep));
        srReal[rOff + x] = lum[sy + sx] * (1 / 255);
        srImag[rOff + x] = 0;
      }
    }
    for (y = 0; y < SR_N; y++) {
      var row = y * SR_N;
      for (x = 0; x < SR_N; x++) { srRowRe[x] = srReal[row + x]; srRowIm[x] = srImag[row + x]; }
      fft64_1d(srRowRe, srRowIm, false);
      for (x = 0; x < SR_N; x++) { srReal[row + x] = srRowRe[x]; srImag[row + x] = srRowIm[x]; }
    }
    for (x = 0; x < SR_N; x++) {
      for (y = 0; y < SR_N; y++) { srRowRe[y] = srReal[y * SR_N + x]; srRowIm[y] = srImag[y * SR_N + x]; }
      fft64_1d(srRowRe, srRowIm, false);
      for (y = 0; y < SR_N; y++) { srReal[y * SR_N + x] = srRowRe[y]; srImag[y * SR_N + x] = srRowIm[y]; }
    }
    for (i = 0; i < SR_SIZE; i++) {
      var re = srReal[i], im = srImag[i];
      var amp = Math.sqrt(re * re + im * im) + 1e-6;
      srLogAmp[i] = Math.log(amp);
      srCosP[i] = re / amp;
      srSinP[i] = im / amp;
    }
    boxBlur3x3_64(srLogAmp, srSmooth);
    for (i = 0; i < SR_SIZE; i++) {
      var resAmp = Math.exp(srLogAmp[i] - srSmooth[i]);
      srReal[i] = resAmp * srCosP[i];
      srImag[i] = resAmp * srSinP[i];
    }
    for (x = 0; x < SR_N; x++) {
      for (y = 0; y < SR_N; y++) { srRowRe[y] = srReal[y * SR_N + x]; srRowIm[y] = srImag[y * SR_N + x]; }
      fft64_1d(srRowRe, srRowIm, true);
      for (y = 0; y < SR_N; y++) { srReal[y * SR_N + x] = srRowRe[y]; srImag[y * SR_N + x] = srRowIm[y]; }
    }
    for (y = 0; y < SR_N; y++) {
      var row2 = y * SR_N;
      for (x = 0; x < SR_N; x++) { srRowRe[x] = srReal[row2 + x]; srRowIm[x] = srImag[row2 + x]; }
      fft64_1d(srRowRe, srRowIm, true);
      for (x = 0; x < SR_N; x++) {
        var r2 = srRowRe[x], i2 = srRowIm[x];
        srTempBlur[row2 + x] = r2 * r2 + i2 * i2;
      }
    }
    boxBlur3x3_64(srTempBlur, out);
    var maxVal = 0;
    for (i = 0; i < SR_SIZE; i++) if (out[i] > maxVal) maxVal = out[i];
    var invMax = maxVal > 1e-9 ? (1 / maxVal) : 0;
    for (i = 0; i < SR_SIZE; i++) out[i] = Math.min(1, Math.sqrt(out[i] * invMax));
    return out;
  }

  function computeStructureAndSkin64(data, lum, width, height, enableSkin) {
    var sxStep = width / SR_N, syStep = height / SR_N;
    for (var y = 0; y < SR_N; y++) {
      var sy = Math.min(height - 1, Math.floor((y + 0.5) * syStep));
      var sym = sy > 0 ? sy - 1 : 0, syp = sy < height - 1 ? sy + 1 : height - 1;
      var rowOff = y * SR_N;
      for (var x = 0; x < SR_N; x++) {
        var sx = Math.min(width - 1, Math.floor((x + 0.5) * sxStep));
        var sxm = sx > 0 ? sx - 1 : 0, sxp = sx < width - 1 ? sx + 1 : width - 1;
        var gx = Math.abs(lum[sy * width + sxp] - lum[sy * width + sxm]);
        var gy = Math.abs(lum[syp * width + sx] - lum[sym * width + sx]);
        srGrad64[rowOff + x] = Math.min(1, (gx + gy) * (1 / 255));
        if (enableSkin) {
          var p = (sy * width + sx) * 4;
          var r = data[p], g = data[p + 1], b = data[p + 2];
          var cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
          var cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
          var skin = (r > 60 && g > 30 && b > 15 && r > g && r > b && Math.abs(r - g) > 12 && cb >= 77 && cb <= 127 && cr >= 133 && cr <= 173) ? 1 : 0;
          srSkin64[rowOff + x] = skin;
        } else {
          srSkin64[rowOff + x] = 0;
        }
      }
    }
    boxBlur3x3_64(srGrad64, srTempBlur);
    for (var i = 0; i < SR_SIZE; i++) srGrad64[i] = srTempBlur[i];
    if (enableSkin) {
      boxBlur3x3_64(srSkin64, srTempBlur);
      for (var j = 0; j < SR_SIZE; j++) srSkin64[j] = srTempBlur[j];
    }
  }

  // ---- Temporal Coherence (DIS-style coarse block flow + EMA + Scene Cut Reset) ----
  function createTemporalContext() {
    return {
      initialized: false,
      width: 0,
      height: 0,
      frameCount: 0,
      prevLuma64: new Float32Array(SR_SIZE),
      currLuma64: new Float32Array(SR_SIZE),
      emaSaliency64: new Float32Array(SR_SIZE),
      warpedEma64: new Float32Array(SR_SIZE),
      vxGrid: new Float32Array(256), // 16x16 blocks (4x4 px each in 64x64)
      vyGrid: new Float32Array(256),
      vxSmooth: new Float32Array(256),
      vySmooth: new Float32Array(256),
      cachedBias: null,
      cachedBiasCap: 0,
      cachedSaliency64: new Float32Array(SR_SIZE),
      lastFrameIndex: -1
    };
  }

  function resetTemporalContext(ctx) {
    var c = ctx || defaultTemporalCtx;
    c.initialized = false;
    c.frameCount = 0;
    c.lastFrameIndex = -1;
    c.vxGrid.fill(0);
    c.vyGrid.fill(0);
    c.emaSaliency64.fill(0);
    return c;
  }

  var defaultTemporalCtx = createTemporalContext();

  function downsampleLuma64(lum, width, height, dst) {
    var sxStep = width / SR_N;
    var syStep = height / SR_N;
    for (var y = 0; y < SR_N; y++) {
      var y0 = Math.floor(y * syStep);
      var y1 = Math.max(y0 + 1, Math.min(height, Math.floor((y + 1) * syStep)));
      var rOff = y * SR_N;
      for (var x = 0; x < SR_N; x++) {
        var x0 = Math.floor(x * sxStep);
        var x1 = Math.max(x0 + 1, Math.min(width, Math.floor((x + 1) * sxStep)));
        var sum = 0, cnt = 0;
        for (var sy = y0; sy < y1; sy++) {
          var lRow = sy * width;
          for (var sx = x0; sx < x1; sx++) { sum += lum[lRow + sx]; cnt++; }
        }
        dst[rOff + x] = sum / cnt;
      }
    }
  }

  function sampleBilinear64(grid, fx, fy) {
    if (fx < 0) fx = 0; else if (fx > 63) fx = 63;
    if (fy < 0) fy = 0; else if (fy > 63) fy = 63;
    var x0 = fx | 0, y0 = fy | 0;
    var x1 = x0 < 63 ? x0 + 1 : 63;
    var y1 = y0 < 63 ? y0 + 1 : 63;
    var tx = fx - x0, ty = fy - y0;
    var r0 = y0 * SR_N, r1 = y1 * SR_N;
    var top = grid[r0 + x0] + (grid[r0 + x1] - grid[r0 + x0]) * tx;
    var bot = grid[r1 + x0] + (grid[r1 + x1] - grid[r1 + x0]) * tx;
    return top + (bot - top) * ty;
  }

  function blockSad4x4(cur, prev, bx, by, dx, dy) {
    var x0 = bx * 4, y0 = by * 4;
    var sad = 0;
    for (var py = 0; py < 4; py++) {
      var cy = y0 + py;
      var pyIdx = cy + dy;
      if (pyIdx < 0) pyIdx = 0; else if (pyIdx > 63) pyIdx = 63;
      var cRow = cy * SR_N, pRow = pyIdx * SR_N;
      for (var px = 0; px < 4; px++) {
        var cx = x0 + px;
        var pxIdx = cx + dx;
        if (pxIdx < 0) pxIdx = 0; else if (pxIdx > 63) pxIdx = 63;
        var d = cur[cRow + cx] - prev[pRow + pxIdx];
        sad += d < 0 ? -d : d;
      }
    }
    return sad;
  }

  function estimateBlockFlow16x16(ctx) {
    var cur = ctx.currLuma64;
    var prev = ctx.prevLuma64;
    var vxG = ctx.vxGrid, vyG = ctx.vyGrid;
    var totalMotion = 0;

    // 2-step diamond + inverse refinement over 16x16 blocks
    for (var by = 0; by < 16; by++) {
      for (var bx = 0; bx < 16; bx++) {
        var bi = by * 16 + bx;
        var bestDx = Math.max(-4, Math.min(4, Math.round(vxG[bi])));
        var bestDy = Math.max(-4, Math.min(4, Math.round(vyG[bi])));
        var bestSad = blockSad4x4(cur, prev, bx, by, bestDx, bestDy);
        var zeroSad = (bestDx === 0 && bestDy === 0) ? bestSad : blockSad4x4(cur, prev, bx, by, 0, 0);
        if (zeroSad <= bestSad * 1.02) {
          bestDx = 0; bestDy = 0; bestSad = zeroSad;
        }
        // Step 2 then Step 1 diamond
        var steps = [2, 1];
        for (var s = 0; s < 2; s++) {
          var stp = steps[s];
          var cdx = bestDx, cdy = bestDy;
          var dirs = [[-stp, 0], [stp, 0], [0, -stp], [0, stp]];
          for (var d = 0; d < 4; d++) {
            var ndx = cdx + dirs[d][0];
            var ndy = cdy + dirs[d][1];
            if (ndx < -6 || ndx > 6 || ndy < -6 || ndy > 6) continue;
            var sad = blockSad4x4(cur, prev, bx, by, ndx, ndy);
            if (sad + 4 < bestSad) { bestSad = sad; bestDx = ndx; bestDy = ndy; }
          }
        }
        vxG[bi] = bestDx;
        vyG[bi] = bestDy;
      }
    }

    // Spatial 3x3 smoothing (DIS-style regularization)
    for (var sy = 0; sy < 16; sy++) {
      var ym = sy > 0 ? sy - 1 : 0, yp = sy < 15 ? sy + 1 : 15;
      for (var sx = 0; sx < 16; sx++) {
        var xm = sx > 0 ? sx - 1 : 0, xp = sx < 15 ? sx + 1 : 15;
        var sumX = 0, sumY = 0;
        for (var yy = ym; yy <= yp; yy++) {
          for (var xx = xm; xx <= xp; xx++) {
            sumX += vxG[yy * 16 + xx];
            sumY += vyG[yy * 16 + xx];
          }
        }
        var cnt = (yp - ym + 1) * (xp - xm + 1);
        var vx = sumX / cnt, vy = sumY / cnt;
        ctx.vxSmooth[sy * 16 + sx] = vx;
        ctx.vySmooth[sy * 16 + sx] = vy;
        totalMotion += Math.sqrt(vx * vx + vy * vy);
      }
    }
    return totalMotion / 256;
  }

  function upsampleBias64(grid64, width, height, scaleBias) {
    var size = width * height;
    var res = ensureI32(workBias, workBiasCapacity, size);
    workBias = res[0]; workBiasCapacity = res[1];
    var out = workBias;
    var sxStep = (SR_N - 1) / Math.max(1, width - 1);
    var syStep = (SR_N - 1) / Math.max(1, height - 1);
    for (var y = 0; y < height; y++) {
      var fy = y * syStep;
      var y0 = fy | 0;
      var y1 = y0 < 63 ? y0 + 1 : 63;
      var ty = fy - y0;
      var r0 = y0 * SR_N, r1 = y1 * SR_N;
      var dstRow = y * width;
      for (var x = 0; x < width; x++) {
        var fx = x * sxStep;
        var x0 = fx | 0;
        var x1 = x0 < 63 ? x0 + 1 : 63;
        var tx = fx - x0;
        var top = grid64[r0 + x0] + (grid64[r0 + x1] - grid64[r0 + x0]) * tx;
        var bot = grid64[r1 + x0] + (grid64[r1 + x1] - grid64[r1 + x0]) * tx;
        out[dstRow + x] = Math.round((top + (bot - top) * ty) * scaleBias);
      }
    }
    return out;
  }

  function computeEnergyBias(data, width, height, lumOpt, opts) {
    opts = opts || {};
    var caps = detectCapabilities();
    var tier = typeof opts.tier === 'number' ? opts.tier : caps.tier;
    var cfg = buildTierConfig(tier);
    var ctx = opts.temporalCtx || defaultTemporalCtx;
    var useTemporal = (opts.temporal !== false) && cfg.enableTemporal;
    var biasStrength = typeof opts.biasStrength === 'number' ? opts.biasStrength : 280;

    var lum = lumOpt || getLum(data, width, height);

    // Tier 0 saliency frame-skip cache when frame sizes match and no scene jump
    var canReuseTier0 =
      tier === 0 && useTemporal && ctx.initialized &&
      ctx.width === width && ctx.height === height &&
      (ctx.frameCount % cfg.saliencyStride !== 0) &&
      ctx.cachedBias && ctx.cachedBiasCap >= width * height;

    downsampleLuma64(lum, width, height, ctx.currLuma64);

    // Check scene cut via global MAD + correlation
    var sceneCut = false;
    var meanMotion = 0;
    if (!ctx.initialized || ctx.width !== width || ctx.height !== height) {
      sceneCut = true;
    } else if (typeof opts.frameIndex === 'number' && ctx.lastFrameIndex >= 0 && Math.abs(opts.frameIndex - ctx.lastFrameIndex) > 4) {
      sceneCut = true;
    } else {
      var mad = 0;
      for (var k = 0; k < SR_SIZE; k++) {
        var d = ctx.currLuma64[k] - ctx.prevLuma64[k];
        mad += d < 0 ? -d : d;
      }
      mad /= SR_SIZE;
      if (mad > 32) sceneCut = true;
    }

    if (canReuseTier0 && !sceneCut) {
      ctx.prevLuma64.set(ctx.currLuma64);
      ctx.frameCount++;
      if (typeof opts.frameIndex === 'number') ctx.lastFrameIndex = opts.frameIndex;
      return {
        bias: ctx.cachedBias,
        saliency64: ctx.cachedSaliency64,
        sceneCut: false,
        motion: 0
      };
    }

    // Compute Perceptual Saliency (Spectral Residual + Structure + Skin + Mild Center Prior)
    var sr = spectralResidual64(lum, width, height, ctx.cachedSaliency64);
    computeStructureAndSkin64(data, lum, width, height, cfg.enableSkinProtect);

    for (var y = 0; y < SR_N; y++) {
      var ny = (y - 31.5) * (1 / 31.5);
      var rOff = y * SR_N;
      for (var x = 0; x < SR_N; x++) {
        var nx = (x - 31.5) * (1 / 31.5);
        var centerPrior = Math.exp(-0.5 * (nx * nx * 0.75 + ny * ny * 0.9));
        var idx = rOff + x;
        var sal = sr[idx];
        var grad = srGrad64[idx];
        var skin = srSkin64[idx];
        // Skin boosted strongly when co-occurring with spectral/center presence
        var faceProtect = skin * (0.35 + 0.65 * Math.max(sal, centerPrior));
        var raw = sal * 0.52 + grad * 0.30 + faceProtect * 0.58 + centerPrior * 0.14;
        if (raw > 1.25) raw = 1.25;
        srRawBias64[idx] = raw;
      }
    }

    if (!useTemporal || sceneCut) {
      ctx.emaSaliency64.set(srRawBias64);
      ctx.vxGrid.fill(0);
      ctx.vyGrid.fill(0);
    } else {
      if (cfg.temporalMode === 'ema-light') {
        for (var i = 0; i < SR_SIZE; i++) {
          var diff = Math.abs(ctx.currLuma64[i] - ctx.prevLuma64[i]);
          var aLight = Math.min(0.85, 0.20 + diff * (1 / 48));
          ctx.emaSaliency64[i] = ctx.emaSaliency64[i] * (1 - aLight) + srRawBias64[i] * aLight;
        }
      } else {
        meanMotion = estimateBlockFlow16x16(ctx);
        for (var gy = 0; gy < SR_N; gy++) {
          var by = gy >> 2;
          var rO = gy * SR_N;
          for (var gx = 0; gx < SR_N; gx++) {
            var bx = gx >> 2;
            var bi = by * 16 + bx;
            var vx = ctx.vxSmooth[bi], vy = ctx.vySmooth[bi];
            var mMag = Math.sqrt(vx * vx + vy * vy);
            var prevEma = sampleBilinear64(ctx.emaSaliency64, gx - vx, gy - vy);
            var prevL = sampleBilinear64(ctx.prevLuma64, gx - vx, gy - vy);
            var lDiff = Math.abs(ctx.currLuma64[rO + gx] - prevL);
            var alpha = 0.16 + 0.48 * Math.min(1, mMag * 0.35) + 0.36 * Math.min(1, lDiff * 0.028);
            if (alpha > 0.92) alpha = 0.92;
            ctx.warpedEma64[rO + gx] = prevEma * (1 - alpha) + srRawBias64[rO + gx] * alpha;
          }
        }
        ctx.emaSaliency64.set(ctx.warpedEma64);
      }
    }

    // Update temporal history
    ctx.prevLuma64.set(ctx.currLuma64);
    ctx.width = width;
    ctx.height = height;
    ctx.initialized = true;
    ctx.frameCount++;
    if (typeof opts.frameIndex === 'number') ctx.lastFrameIndex = opts.frameIndex;

    // Normalize saliency64 for downstream conformal mesh & upsample integer bias
    for (var sIdx = 0; sIdx < SR_SIZE; sIdx++) {
      var sv = ctx.emaSaliency64[sIdx];
      ctx.cachedSaliency64[sIdx] = sv > 1 ? 1 : (sv < 0 ? 0 : sv);
    }

    var bias = upsampleBias64(ctx.emaSaliency64, width, height, biasStrength);
    if (tier === 0 && useTemporal) {
      var bSize = width * height;
      var cbRes = ensureI32(ctx.cachedBias, ctx.cachedBiasCap, bSize);
      ctx.cachedBias = cbRes[0]; ctx.cachedBiasCap = cbRes[1];
      ctx.cachedBias.set(bias.subarray(0, bSize));
    }

    return {
      bias: bias,
      saliency64: ctx.cachedSaliency64,
      sceneCut: sceneCut,
      motion: meanMotion
    };
  }

  // ---- Forward-energy DP with optional energyBias ----
  function findSeamV(lum, width, height, energyBias) {
    var cRes = ensureI32(costPool, costCapacity, width * height);
    costPool = cRes[0]; costCapacity = cRes[1];
    var cost = costPool;
    var lastX = width - 1;
    var hasBias = !!(energyBias && energyBias.length >= width * height);

    if (hasBias) {
      for (var x = 0; x < width; x++) cost[x] = lum[x] + (energyBias[x] | 0);
    } else {
      for (var xb = 0; xb < width; xb++) cost[xb] = lum[xb];
    }

    if (width === 1) {
      for (var y1 = 1; y1 < height; y1++) {
        cost[y1] = cost[y1 - 1] + (hasBias ? (energyBias[y1] | 0) : 0);
      }
    } else {
      for (var y = 1, row = width, previous = 0; y < height; y++, row += width, previous += width) {
        var right0 = lum[row + 1];
        var delta0 = abs32(right0 - lum[row]);
        var up0 = lum[previous];
        var best0 = cost[previous] + delta0;
        var rc0 = cost[previous + 1] + delta0 + abs32(up0 - right0);
        if (rc0 < best0) best0 = rc0;
        cost[row] = best0 + (hasBias ? (energyBias[row] | 0) : 0);

        if (hasBias) {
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
            cost[index] = best + (energyBias[index] | 0);
          }
        } else {
          for (var x2n = 1, indexn = row + 1, prevIdxn = previous + 1; x2n < lastX; x2n++, indexn++, prevIdxn++) {
            var leftn = lum[indexn - 1];
            var rightn = lum[indexn + 1];
            var upn = lum[prevIdxn];
            var deltan = abs32(rightn - leftn);
            var bestn = cost[prevIdxn] + deltan;
            var lcn = cost[prevIdxn - 1] + deltan + abs32(upn - leftn);
            if (lcn < bestn) bestn = lcn;
            var rcn = cost[prevIdxn + 1] + deltan + abs32(upn - rightn);
            if (rcn < bestn) bestn = rcn;
            cost[indexn] = bestn;
          }
        }

        var leftL = lum[row + lastX - 1];
        var deltaL = abs32(lum[row + lastX] - leftL);
        var upL = lum[previous + lastX];
        var bestL = cost[previous + lastX] + deltaL;
        var lcL = cost[previous + lastX - 1] + deltaL + abs32(upL - leftL);
        if (lcL < bestL) bestL = lcL;
        cost[row + lastX] = bestL + (hasBias ? (energyBias[row + lastX] | 0) : 0);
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

  function findSeamH(lum, width, height, energyBias) {
    var cRes = ensureI32(costPool, costCapacity, width * height);
    costPool = cRes[0]; costCapacity = cRes[1];
    var cost = costPool;
    var lastY = height - 1;
    var hasBias = !!(energyBias && energyBias.length >= width * height);

    for (var y = 0; y < height; y++) {
      var idx0 = y * width;
      cost[idx0] = lum[idx0] + (hasBias ? (energyBias[idx0] | 0) : 0);
    }

    if (height === 1) {
      for (var x1 = 1; x1 < width; x1++) {
        cost[x1] = cost[x1 - 1] + (hasBias ? (energyBias[x1] | 0) : 0);
      }
    } else {
      for (var x = 1; x < width; x++) {
        var colPrev = x - 1;

        var down0 = lum[x + width];
        var delta0 = abs32(down0 - lum[x]);
        var left0 = lum[colPrev];
        var best0 = cost[colPrev] + delta0;
        var dc0 = cost[colPrev + width] + delta0 + abs32(left0 - down0);
        if (dc0 < best0) best0 = dc0;
        cost[x] = best0 + (hasBias ? (energyBias[x] | 0) : 0);

        if (hasBias) {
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
            cost[index] = best + (energyBias[index] | 0);
          }
        } else {
          for (var y2n = 1, indexn = x + width, leftIdxn = colPrev + width; y2n < lastY; y2n++, indexn += width, leftIdxn += width) {
            var upn = lum[indexn - width];
            var downn = lum[indexn + width];
            var leftn = lum[leftIdxn];
            var deltan = abs32(downn - upn);
            var bestn = cost[leftIdxn] + deltan;
            var ucn = cost[leftIdxn - width] + deltan + abs32(leftn - upn);
            if (ucn < bestn) bestn = ucn;
            var dcn = cost[leftIdxn + width] + deltan + abs32(leftn - downn);
            if (dcn < bestn) bestn = dcn;
            cost[indexn] = bestn;
          }
        }

        var idxL = x + lastY * width;
        var upL = lum[idxL - width];
        var deltaL = abs32(lum[idxL] - upL);
        var leftL = lum[colPrev + lastY * width];
        var bestL = cost[colPrev + lastY * width] + deltaL;
        var ucL = cost[colPrev + (lastY - 1) * width] + deltaL + abs32(leftL - upL);
        if (ucL < bestL) bestL = ucL;
        cost[idxL] = bestL + (hasBias ? (energyBias[idxL] | 0) : 0);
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
      if (nextY < lastY && cost[index2 + width] < bestCost) bestY = nextY + 1;
      seam[x2] = bestY;
    }
    return seam;
  }

  // ---- color seam ops ----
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

  // ---- incremental luminance + bias helpers ----
  function removeSeamVLum(lum, width, height, seam, bias) {
    var nextWidth = width - 1;
    for (var y = 0; y < height; y++) {
      var seamX = seam[y];
      var source = y * width;
      var target = y * nextWidth;
      if (seamX > 0) lum.set(lum.subarray(source, source + seamX), target);
      lum.set(lum.subarray(source + seamX + 1, source + width), target + seamX);
      if (bias) {
        if (seamX > 0) bias.set(bias.subarray(source, source + seamX), target);
        bias.set(bias.subarray(source + seamX + 1, source + width), target + seamX);
      }
    }
    return lum;
  }

  function removeSeamHLum(lum, width, height, seam, bias) {
    for (var x = 0; x < width; x++) {
      var seamY = seam[x];
      var targetY = 0;
      for (var y = 0; y < height; y++) {
        if (y === seamY) continue;
        lum[targetY * width + x] = lum[y * width + x];
        if (bias) bias[targetY * width + x] = bias[y * width + x];
        targetY++;
      }
    }
    return lum;
  }

  function insertSeamVLum(lum, width, height, seam, data, bias) {
    var nextWidth = width + 1;
    for (var y = height - 1; y >= 0; y--) {
      var seamX = seam[y];
      var source = y * width;
      var target = y * nextWidth;
      var through = seamX + 1;
      if (through < width) {
        lum.set(lum.subarray(source + through, source + width), target + through + 1);
        if (bias) bias.set(bias.subarray(source + through, source + width), target + through + 1);
      }
      var leftX = seamX > 0 ? seamX - 1 : 0;
      var rightX = seamX < width - 1 ? seamX + 1 : width - 1;
      var ls = (source + leftX) * 4, rs = (source + rightX) * 4;
      var r = (data[ls] + data[rs]) >> 1, g = (data[ls + 1] + data[rs + 1]) >> 1, b = (data[ls + 2] + data[rs + 2]) >> 1;
      lum[target + through] = lumOf(r, g, b);
      lum.set(lum.subarray(source, source + through), target);
      if (bias) {
        bias[target + through] = (bias[source + leftX] + bias[source + rightX]) >> 1;
        bias.set(bias.subarray(source, source + through), target);
      }
    }
    return lum;
  }

  function insertSeamHLum(lum, width, height, seam, data, bias) {
    for (var x = 0; x < width; x++) {
      var seamY = seam[x];
      for (var y = height - 1; y >= seamY; y--) {
        lum[(y + 1) * width + x] = lum[y * width + x];
        if (bias) bias[(y + 1) * width + x] = bias[y * width + x];
      }
      var aboveY = seamY > 0 ? seamY - 1 : 0;
      var belowY = seamY < height - 1 ? seamY : height - 1;
      var as = (aboveY * width + x) * 4, bs = (belowY * width + x) * 4;
      var r = (data[as] + data[bs]) >> 1, g = (data[as + 1] + data[bs + 1]) >> 1, b = (data[as + 2] + data[bs + 2]) >> 1;
      lum[seamY * width + x] = lumOf(r, g, b);
      if (bias) bias[seamY * width + x] = (bias[aboveY * width + x] + bias[belowY * width + x]) >> 1;
    }
    return lum;
  }

  function jsApplyToSizeRef(data, width, height, targetWidth, targetHeight, energyBias) {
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
    var bias = null;
    if (energyBias && energyBias.length >= n) {
      var bRes = ensureI32(workBias, workBiasCapacity, maxW * maxH);
      workBias = bRes[0]; workBiasCapacity = bRes[1];
      bias = workBias;
      bias.set(energyBias.subarray(0, n));
    }

    while (currentWidth > targetWidth) {
      var seamR = findSeamV(lum, currentWidth, currentHeight, bias);
      data = removeSeamV(data, currentWidth, currentHeight, seamR);
      lum = removeSeamVLum(lum, currentWidth, currentHeight, seamR, bias);
      currentWidth--;
    }
    while (currentWidth < targetWidth) {
      var seamI = findSeamV(lum, currentWidth, currentHeight, bias);
      lum = insertSeamVLum(lum, currentWidth, currentHeight, seamI, data, bias);
      data = insertSeamV(data, currentWidth, currentHeight, seamI);
      currentWidth++;
    }
    while (currentHeight > targetHeight) {
      var seamRh = findSeamH(lum, currentWidth, currentHeight, bias);
      data = removeSeamH(data, currentWidth, currentHeight, seamRh);
      lum = removeSeamHLum(lum, currentWidth, currentHeight, seamRh, bias);
      currentHeight--;
    }
    while (currentHeight < targetHeight) {
      var seamIh = findSeamH(lum, currentWidth, currentHeight, bias);
      lum = insertSeamHLum(lum, currentWidth, currentHeight, seamIh, data, bias);
      data = insertSeamH(data, currentWidth, currentHeight, seamIh);
      currentHeight++;
    }
    return { pixels: data, w: currentWidth, h: currentHeight };
  }

  // ======================= FAST JS PIPELINE =======================
  function lumOf32(c) {
    return ((Math.imul(c & 0x00FF00FF, 0x004D001D) >>> 16) + 150 * ((c >>> 8) & 255)) >> 8;
  }
  function avg32(a, b) {
    return ((a & b) + (((a ^ b) >>> 1) & 0x7F7F7F7F)) | 0xFF000000;
  }

  function dpSeam(lum, ls, width, height, bias, bs) {
    var cRes = ensureI32(costPool, costCapacity, width * height);
    costPool = cRes[0]; costCapacity = cRes[1];
    var cost = costPool;
    var sRes = ensureI32(seamPool, seamCapacity, Math.max(width, height));
    seamPool = sRes[0]; seamCapacity = sRes[1];
    var seam = seamPool;
    if (width === 1) { for (var q = 0; q < height; q++) seam[q] = 0; return seam; }
    var lastX = width - 1;
    var hasBias = !!bias;

    if (hasBias) {
      for (var xb = 0; xb < width; xb++) cost[xb] = lum[xb] + bias[xb];
    } else {
      for (var x = 0; x < width; x++) cost[x] = lum[x];
    }

    for (var y = 1, row = width, prev = 0, lrow = ls, lprev = 0, brow = bs;
         y < height;
         y++, row += width, prev += width, lrow += ls, lprev += ls, brow += bs) {
      var l = lum[lrow], c = lum[lrow + 1];
      var cl = cost[prev], cm = cost[prev + 1];
      var best = cl, t = cm + abs32(lum[lprev] - c);
      if (t < best) best = t;
      cost[row] = best + abs32(c - l) + (hasBias ? bias[brow] : 0);

      if (hasBias) {
        for (var ib = 1; ib < lastX; ib++) {
          var rb = lum[lrow + ib + 1];
          var ub = lum[lprev + ib];
          var crb = cost[prev + ib + 1];
          var a1b = ub - l, a2b = ub - rb, a3b = rb - l;
          var m1b = cl + ((a1b ^ (a1b >> 31)) - (a1b >> 31));
          var m2b = crb + ((a2b ^ (a2b >> 31)) - (a2b >> 31));
          var dfb = m1b - cm; m1b = cm + (dfb & (dfb >> 31));
          dfb = m2b - m1b; m2b = m1b + (dfb & (dfb >> 31));
          cost[row + ib] = m2b + ((a3b ^ (a3b >> 31)) - (a3b >> 31)) + bias[brow + ib];
          l = c; c = rb; cl = cm; cm = crb;
        }
      } else {
        for (var i = 1; i < lastX; i++) {
          var r = lum[lrow + i + 1];
          var u = lum[lprev + i];
          var cr = cost[prev + i + 1];
          var a1 = u - l, a2 = u - r, a3 = r - l;
          var m1 = cl + ((a1 ^ (a1 >> 31)) - (a1 >> 31));
          var m2 = cr + ((a2 ^ (a2 >> 31)) - (a2 >> 31));
          var df = m1 - cm; m1 = cm + (df & (df >> 31));
          df = m2 - m1; m2 = m1 + (df & (df >> 31));
          cost[row + i] = m2 + ((a3 ^ (a3 >> 31)) - (a3 >> 31));
          l = c; c = r; cl = cm; cm = cr;
        }
      }

      best = cm; t = cl + abs32(lum[lprev + lastX] - l); if (t < best) best = t;
      cost[row + lastX] = best + abs32(c - l) + (hasBias ? bias[brow + lastX] : 0);
    }

    var bottom = (height - 1) * width;
    var minX = 0, minCost = cost[bottom];
    for (var x3 = 1; x3 < width; x3++) {
      var cv = cost[bottom + x3];
      if (cv < minCost) { minCost = cv; minX = x3; }
    }
    seam[height - 1] = minX;
    for (var y2 = height - 2; y2 >= 0; y2--) {
      var nx = seam[y2 + 1], rs = y2 * width + nx;
      var bx = nx, bc = cost[rs];
      if (nx > 0) { var lc = cost[rs - 1]; if (lc < bc) { bc = lc; bx = nx - 1; } }
      if (nx < lastX && cost[rs + 1] < bc) bx = nx + 1;
      seam[y2] = bx;
    }
    return seam;
  }

  function transposeU32(src, ss, dst, ds, sw, sh) {
    for (var y0 = 0; y0 < sh; y0 += 32) {
      var y1 = Math.min(sh, y0 + 32);
      for (var x0 = 0; x0 < sw; x0 += 32) {
        var x1 = Math.min(sw, x0 + 32);
        for (var x = x0; x < x1; x++) {
          var d = x * ds;
          for (var y = y0; y < y1; y++) dst[d + y] = src[y * ss + x];
        }
      }
    }
  }
  function transposeU8(src, ss, dst, ds, sw, sh) {
    for (var y0 = 0; y0 < sh; y0 += 32) {
      var y1 = Math.min(sh, y0 + 32);
      for (var x0 = 0; x0 < sw; x0 += 32) {
        var x1 = Math.min(sw, x0 + 32);
        for (var x = x0; x < x1; x++) {
          var d = x * ds;
          for (var y = y0; y < y1; y++) dst[d + y] = src[y * ss + x];
        }
      }
    }
  }
  function transposeI32(src, ss, dst, ds, sw, sh) {
    for (var y0 = 0; y0 < sh; y0 += 32) {
      var y1 = Math.min(sh, y0 + 32);
      for (var x0 = 0; x0 < sw; x0 += 32) {
        var x1 = Math.min(sw, x0 + 32);
        for (var x = x0; x < x1; x++) {
          var d = x * ds;
          for (var y = y0; y < y1; y++) dst[d + y] = src[y * ss + x];
        }
      }
    }
  }

  function shiftTail(a, from, to, end) {
    if (end - from > 48) a.copyWithin(to, from, end);
    else if (to < from) { for (; from < end; from++, to++) a[to] = a[from]; }
    else { for (var f = end - 1, t = to + (end - from) - 1; f >= from; f--, t--) a[t] = a[f]; }
  }

  function removeInPlace(px, lum, bias, stride, w, h, seam) {
    for (var y = 0, row = 0; y < h; y++, row += stride) {
      var s = seam[y] + row, end = row + w;
      shiftTail(px, s + 1, s, end);
      shiftTail(lum, s + 1, s, end);
      if (bias) shiftTail(bias, s + 1, s, end);
    }
  }

  function insertInPlace(px, lum, bias, stride, w, h, seam, before) {
    for (var y = 0, row = 0; y < h; y++, row += stride) {
      var s = seam[y], end = row + w, c, at, ia, ib;
      if (before) {
        ia = row + (s > 0 ? s - 1 : 0);
        ib = row + s;
        c = avg32(px[ia], px[ib]);
        shiftTail(px, row + s, row + s + 1, end);
        shiftTail(lum, row + s, row + s + 1, end);
        if (bias) shiftTail(bias, row + s, row + s + 1, end);
        at = row + s;
      } else {
        ia = row + (s > 0 ? s - 1 : 0);
        ib = row + (s < w - 1 ? s + 1 : w - 1);
        c = avg32(px[ia], px[ib]);
        shiftTail(px, row + s + 1, row + s + 2, end);
        shiftTail(lum, row + s + 1, row + s + 2, end);
        if (bias) shiftTail(bias, row + s + 1, row + s + 2, end);
        at = row + s + 1;
      }
      px[at] = c;
      lum[at] = lumOf32(c);
      if (bias) bias[at] = (bias[ia] + bias[ib]) >> 1;
    }
  }

  function fastApplyToSize(data, width, height, tw, th, energyBias) {
    if (tw === width && th === height) return { pixels: data, w: width, h: height };
    var W = Math.max(width, tw), H = Math.max(height, th);
    var cap = W * H;
    var hasBias = !!(energyBias && energyBias.length >= width * height);
    ensureFast(cap, hasBias);
    var pxA = fpxA, pxB = fpxB, lumA = flumA, lumB = flumB;
    var biasA = hasBias ? fbiasA : null;
    var biasB = hasBias ? fbiasB : null;
    var bytesA = new Uint8Array(pxA.buffer, 0, cap * 4);

    var n0 = width * height * 4;
    if (width === W) bytesA.set(data.length === n0 ? data : data.subarray(0, n0));
    else for (var yy = 0; yy < height; yy++) bytesA.set(data.subarray(yy * width * 4, (yy + 1) * width * 4), yy * W * 4);
    for (var ry = 0, ro = 0, rb = 0; ry < height; ry++, ro += W, rb += width) {
      for (var rx = 0; rx < width; rx++) {
        lumA[ro + rx] = lumOf32(pxA[ro + rx]);
        if (hasBias) biasA[ro + rx] = energyBias[rb + rx] | 0;
      }
    }

    var cw = width, ch = height, seam;
    while (cw > tw) { seam = dpSeam(lumA, W, cw, ch, biasA, W); removeInPlace(pxA, lumA, biasA, W, cw, ch, seam); cw--; }
    while (cw < tw) { seam = dpSeam(lumA, W, cw, ch, biasA, W); insertInPlace(pxA, lumA, biasA, W, cw, ch, seam, false); cw++; }

    var out = new Uint8ClampedArray(cw * th * 4);
    var out32 = new Uint32Array(out.buffer);
    if (th === height) {
      for (var oy = 0; oy < ch; oy++) {
        var so = oy * W;
        if (cw === W && oy === 0) { out32.set(pxA.subarray(0, cw * ch)); break; }
        out32.set(pxA.subarray(so, so + cw), oy * cw);
      }
      return { pixels: out, w: cw, h: ch };
    }

    transposeU32(pxA, W, pxB, H, cw, ch);
    transposeU8(lumA, W, lumB, H, cw, ch);
    if (hasBias) transposeI32(biasA, W, biasB, H, cw, ch);
    while (ch > th) { seam = dpSeam(lumB, H, ch, cw, biasB, H); removeInPlace(pxB, lumB, biasB, H, ch, cw, seam); ch--; }
    while (ch < th) { seam = dpSeam(lumB, H, ch, cw, biasB, H); insertInPlace(pxB, lumB, biasB, H, ch, cw, seam, true); ch++; }
    transposeU32(pxB, H, out32, cw, ch, cw);
    return { pixels: out, w: cw, h: ch };
  }

  function jsApplyToSize(data, width, height, targetWidth, targetHeight, energyBias) {
    return fastApplyToSize(data, width, height, targetWidth, targetHeight, energyBias);
  }

  // ---- WebAssembly engine ----------------------------------------------------
  var WASM_SIMD_B64 = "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";
  var WASM_SCALAR_B64 = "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";

  var wasm = null;
  var wasmDisabled = false;
  var lastWasmError = null;
  var WASM_BASE = 65536;

  function engineName() { return (wasm && !wasmDisabled) ? wasm.name : 'js'; }

  function b64ToBytes(b64) {
    var bin = atob(b64);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function wasmCandidates() {
    var list = [];
    var simd = b64ToBytes(WASM_SIMD_B64);
    var scalar = b64ToBytes(WASM_SCALAR_B64);
    if (WebAssembly.validate(simd)) list.push({ name: 'wasm-simd', bytes: simd });
    if (WebAssembly.validate(scalar)) list.push({ name: 'wasm', bytes: scalar });
    return list;
  }

  function makeInstance(name, module) {
    var inst = new WebAssembly.Instance(module, {});
    return { x: inst.exports, mem: inst.exports.memory, name: name, module: module };
  }

  (function initSync() {
    if (typeof WebAssembly === 'undefined' || !WASM_SIMD_B64) return;
    try {
      var c = wasmCandidates();
      for (var i = 0; i < c.length && !wasm; i++) {
        try { wasm = makeInstance(c[i].name, new WebAssembly.Module(c[i].bytes)); } catch (e) { lastWasmError = e; }
      }
    } catch (e) { lastWasmError = e; }
  }());

  function initAsync() {
    if (wasm) return Promise.resolve(engineName());
    if (typeof WebAssembly === 'undefined' || typeof Promise === 'undefined' || !WASM_SIMD_B64) return Promise.resolve('js');
    var c;
    try { c = wasmCandidates(); } catch (e) { lastWasmError = e; return Promise.resolve('js'); }
    var chain = Promise.resolve(null);
    c.forEach(function (cand) {
      chain = chain.then(function (found) {
        if (found) return found;
        return WebAssembly.compile(cand.bytes).then(function (m) { return makeInstance(cand.name, m); },
          function (e) { lastWasmError = e; return null; });
      });
    });
    return chain.then(function (found) {
      if (found && !wasm) { wasm = found; cachedCaps = null; }
      return engineName();
    });
  }

  var readyPromise = initAsync();

  function align16(n) { return Math.ceil(n / 16) * 16; }

  function wasmApplyToSize(eng, data, width, height, targetWidth, targetHeight) {
    var x = eng.x, mem = eng.mem;
    var kvr = Math.max(0, width - targetWidth), kvi = Math.max(0, targetWidth - width);
    var khr = Math.max(0, height - targetHeight), khi = Math.max(0, targetHeight - height);
    var hasH = targetHeight !== height;
    var maxW = Math.max(width, targetWidth), maxH = Math.max(height, targetHeight);
    var cap = maxW * maxH, maxLen = Math.max(maxW, maxH);
    var needOther = kvr > 0 || khr > 0 || hasH;
    var tableInts = Math.max(kvr * height, khr * targetWidth);

    var off = WASM_BASE;
    var pA = off; off += align16(cap * 4);
    var pB = off; if (needOther) off += align16(cap * 4);
    var pL1 = off; off += align16(cap);
    var pL2 = off; if (hasH) off += align16(cap);
    var pCost = off; off += align16(cap * 4);
    var pSeam = off; off += align16(maxLen * 4);
    var pTable = off; off += align16(tableInts * 4);
    var pScr = off; off += align16((maxLen + 1) * 4 + maxLen);

    if (off > 0x7fffffff) throw new RangeError('frame too large for the wasm path');
    var have = mem.buffer.byteLength;
    if (off > have) mem.grow(Math.ceil((off - have) / 65536));

    var n0 = width * height * 4;
    new Uint8ClampedArray(mem.buffer, pA, n0).set(data.length === n0 ? data : data.subarray(0, n0));

    var rgbaCur = pA, rgbaOth = pB, lumCur = pL1, lumOth = pL2, t;
    var cw = width, ch = height;
    x.lumFromRgba(rgbaCur, lumCur, cw * ch);

    if (kvr > 0) {
      x.removePhase(lumCur, pCost, pSeam, pTable, cw, ch, kvr);
      x.replayRemove(rgbaCur, rgbaOth, pTable, pScr, cw, ch, kvr);
      t = rgbaCur; rgbaCur = rgbaOth; rgbaOth = t;
      cw -= kvr;
    } else if (kvi > 0) {
      x.insertPhase(lumCur, rgbaCur, pCost, pSeam, cw, ch, kvi, 0);
      cw += kvi;
    }

    if (hasH) {
      x.transposeU8(lumCur, lumOth, cw, ch);
      t = lumCur; lumCur = lumOth; lumOth = t;
      x.transposeU32(rgbaCur, rgbaOth, cw, ch);
      t = rgbaCur; rgbaCur = rgbaOth; rgbaOth = t;
      if (khr > 0) {
        x.removePhase(lumCur, pCost, pSeam, pTable, ch, cw, khr);
        x.replayRemove(rgbaCur, rgbaOth, pTable, pScr, ch, cw, khr);
        t = rgbaCur; rgbaCur = rgbaOth; rgbaOth = t;
        ch -= khr;
      } else {
        x.insertPhase(lumCur, rgbaCur, pCost, pSeam, ch, cw, khi, 1);
        ch += khi;
      }
      x.transposeU32(rgbaCur, rgbaOth, ch, cw);
      t = rgbaCur; rgbaCur = rgbaOth; rgbaOth = t;
    }

    var n1 = cw * ch * 4;
    var out = new Uint8ClampedArray(n1);
    out.set(new Uint8ClampedArray(mem.buffer, rgbaCur, n1));
    return { pixels: out, w: cw, h: ch };
  }

  function expandDistinctHorizontal(data, width, height, targetWidth, energyBias) {
    var K = targetWidth - width;
    var N = width * height;
    var curLum = new Uint8Array(N);
    var curBias = energyBias && energyBias.length >= N ? new Int32Array(energyBias.subarray(0, N)) : null;
    for (var i = 0, j = 0; i < N; i++, j += 4) {
      curLum[i] = (data[j] * 77 + data[j + 1] * 150 + data[j + 2] * 29) >> 8;
    }
    var mapX = new Int32Array(N);
    var seamCount = new Uint8Array(N);
    for (var y = 0; y < height; y++) {
      var row = y * width;
      for (var x = 0; x < width; x++) mapX[row + x] = x;
    }
    var curW = width;
    for (var s = 0; s < K; s++) {
      var seam = findSeamV(curLum, curW, height, curBias);
      for (var y2 = 0; y2 < height; y2++) {
        var cx = seam[y2];
        seamCount[y2 * width + mapX[y2 * width + cx]]++;
        var rL = y2 * curW;
        var rM = y2 * width;
        for (var x2 = cx; x2 < curW - 1; x2++) {
          curLum[rL + x2] = curLum[rL + x2 + 1];
          mapX[rM + x2] = mapX[rM + x2 + 1];
          if (curBias) curBias[rL + x2] = curBias[rL + x2 + 1];
        }
      }
      curW--;
    }
    var outW = width + K;
    var out = new Uint8ClampedArray(outW * height * 4);
    var srcBytes = data;
    if ((data.byteOffset & 3) !== 0) {
      var resAl = ensureU8(srAlignedIn, srAlignedInCap, N * 4);
      srAlignedIn = resAl[0]; srAlignedInCap = resAl[1];
      srAlignedIn.set(data.subarray(0, N * 4));
      srcBytes = srAlignedIn;
    }
    var in32 = new Uint32Array(srcBytes.buffer, srcBytes.byteOffset, N);
    var out32 = new Uint32Array(out.buffer);
    for (var y3 = 0; y3 < height; y3++) {
      var outX = 0;
      var inRow = y3 * width;
      var outRow = y3 * outW;
      for (var x3 = 0; x3 < width; x3++) {
        var p = in32[inRow + x3];
        out32[outRow + outX++] = p;
        var count = seamCount[inRow + x3];
        if (count > 0) {
          var pNext = in32[inRow + Math.min(width - 1, x3 + 1)];
          var avg = avg32(p, pNext);
          for (var c = 0; c < count; c++) out32[outRow + outX++] = avg;
        }
      }
    }
    return { pixels: out, w: outW, h: height };
  }

  // ---- Sharp & Bilinear Resampling ----
  function resampleBilinear(data, srcW, srcH, dstW, dstH) {
    if (srcW === dstW && srcH === dstH) return data;
    var out = new Uint8ClampedArray(dstW * dstH * 4);
    var scaleX = srcW / dstW, scaleY = srcH / dstH;
    var maxSrcX = srcW - 1, maxSrcY = srcH - 1;
    for (var y = 0; y < dstH; y++) {
      var sy = (y + 0.5) * scaleY - 0.5;
      if (sy < 0) sy = 0; else if (sy > maxSrcY) sy = maxSrcY;
      var y0 = Math.floor(sy), y1 = y0 < maxSrcY ? y0 + 1 : y0, fy = sy - y0;
      var row0 = y0 * srcW, row1 = y1 * srcW;
      for (var x = 0; x < dstW; x++) {
        var sx = (x + 0.5) * scaleX - 0.5;
        if (sx < 0) sx = 0; else if (sx > maxSrcX) sx = maxSrcX;
        var x0 = Math.floor(sx), x1 = x0 < maxSrcX ? x0 + 1 : x0, fx = sx - x0;
        var i00 = (row0 + x0) * 4, i10 = (row0 + x1) * 4, i01 = (row1 + x0) * 4, i11 = (row1 + x1) * 4;
        var o = (y * dstW + x) * 4;
        for (var c = 0; c < 4; c++) {
          var top = data[i00 + c] + (data[i10 + c] - data[i00 + c]) * fx;
          var bot = data[i01 + c] + (data[i11 + c] - data[i01 + c]) * fx;
          out[o + c] = top + (bot - top) * fy;
        }
      }
    }
    return out;
  }

  function sampleCatmullRomPixel(src, srcW, srcH, sx, sy, out, oIdx) {
    if (sx < 0) sx = 0; else if (sx > srcW - 1) sx = srcW - 1;
    if (sy < 0) sy = 0; else if (sy > srcH - 1) sy = srcH - 1;
    var ix = Math.floor(sx), iy = Math.floor(sy);
    var fx = sx - ix, fy = sy - iy;
    var maxX = srcW - 1, maxY = srcH - 1;

    var x0 = ix > 0 ? ix - 1 : 0;
    var x1 = ix;
    var x2 = ix < maxX ? ix + 1 : maxX;
    var x3 = ix + 2 <= maxX ? ix + 2 : maxX;

    var y0 = iy > 0 ? iy - 1 : 0;
    var y1 = iy;
    var y2 = iy < maxY ? iy + 1 : maxY;
    var y3 = iy + 2 <= maxY ? iy + 2 : maxY;

    var fx2 = fx * fx, fx3 = fx2 * fx;
    var wx0 = -0.5 * fx3 + fx2 - 0.5 * fx;
    var wx1 = 1.5 * fx3 - 2.5 * fx2 + 1.0;
    var wx2 = -1.5 * fx3 + 2.0 * fx2 + 0.5 * fx;
    var wx3 = 0.5 * fx3 - 0.5 * fx2;

    var fy2 = fy * fy, fy3 = fy2 * fy;
    var wy0 = -0.5 * fy3 + fy2 - 0.5 * fy;
    var wy1 = 1.5 * fy3 - 2.5 * fy2 + 1.0;
    var wy2 = -1.5 * fy3 + 2.0 * fy2 + 0.5 * fy;
    var wy3 = 0.5 * fy3 - 0.5 * fy2;

    var i00 = (y0 * srcW + x0) << 2, i01 = (y0 * srcW + x1) << 2, i02 = (y0 * srcW + x2) << 2, i03 = (y0 * srcW + x3) << 2;
    var i10 = (y1 * srcW + x0) << 2, i11 = (y1 * srcW + x1) << 2, i12 = (y1 * srcW + x2) << 2, i13 = (y1 * srcW + x3) << 2;
    var i20 = (y2 * srcW + x0) << 2, i21 = (y2 * srcW + x1) << 2, i22 = (y2 * srcW + x2) << 2, i23 = (y2 * srcW + x3) << 2;
    var i30 = (y3 * srcW + x0) << 2, i31 = (y3 * srcW + x1) << 2, i32 = (y3 * srcW + x2) << 2, i33 = (y3 * srcW + x3) << 2;

    for (var c = 0; c < 3; c++) {
      var r0 = src[i00 + c] * wx0 + src[i01 + c] * wx1 + src[i02 + c] * wx2 + src[i03 + c] * wx3;
      var r1 = src[i10 + c] * wx0 + src[i11 + c] * wx1 + src[i12 + c] * wx2 + src[i13 + c] * wx3;
      var r2 = src[i20 + c] * wx0 + src[i21 + c] * wx1 + src[i22 + c] * wx2 + src[i23 + c] * wx3;
      var r3 = src[i30 + c] * wx0 + src[i31 + c] * wx1 + src[i32 + c] * wx2 + src[i33 + c] * wx3;
      out[oIdx + c] = r0 * wy0 + r1 * wy1 + r2 * wy2 + r3 * wy3;
    }
    out[oIdx + 3] = 255;
  }

  function sampleHermiteSharpPixel(src, srcW, srcH, sx, sy, out, oIdx) {
    if (sx < 0) sx = 0; else if (sx > srcW - 1) sx = srcW - 1;
    if (sy < 0) sy = 0; else if (sy > srcH - 1) sy = srcH - 1;
    var ix = Math.floor(sx), iy = Math.floor(sy);
    var fx = sx - ix, fy = sy - iy;
    // Smooth Hermite S-curve tightens edge transitions vs plain linear
    var hx = fx * fx * (3 - 2 * fx);
    var hy = fy * fy * (3 - 2 * fy);
    var tx = fx * 0.35 + hx * 0.65;
    var ty = fy * 0.35 + hy * 0.65;
    var x1 = ix < srcW - 1 ? ix + 1 : ix;
    var y1 = iy < srcH - 1 ? iy + 1 : iy;
    var i00 = (iy * srcW + ix) << 2, i10 = (iy * srcW + x1) << 2;
    var i01 = (y1 * srcW + ix) << 2, i11 = (y1 * srcW + x1) << 2;
    for (var c = 0; c < 3; c++) {
      var top = src[i00 + c] + (src[i10 + c] - src[i00 + c]) * tx;
      var bot = src[i01 + c] + (src[i11 + c] - src[i01 + c]) * tx;
      out[oIdx + c] = top + (bot - top) * ty;
    }
    out[oIdx + 3] = 255;
  }

  // ---- Hybrid Retargeting: Bijective Conformal Mesh (Cotangent Laplacian + PCG + det > 0) ----
  function solvePCG(V, edges, nEdges, edgeK, fixed, fixedVals, rhs, u, maxIter) {
    var invDiag = new Float64Array(V);
    var diag = new Float64Array(V);
    var rhsAdj = new Float64Array(V);
    var r = new Float64Array(V);
    var z = new Float64Array(V);
    var p = new Float64Array(V);
    var Ap = new Float64Array(V);
    var i, e;

    for (i = 0; i < V; i++) rhsAdj[i] = fixed[i] ? 0 : rhs[i];

    for (e = 0; e < nEdges; e++) {
      var a = edges[e << 1], b = edges[(e << 1) + 1];
      var k = edgeK[e];
      if (!fixed[a]) diag[a] += k;
      if (!fixed[b]) diag[b] += k;
      if (!fixed[a] && fixed[b]) rhsAdj[a] += k * fixedVals[b];
      if (!fixed[b] && fixed[a]) rhsAdj[b] += k * fixedVals[a];
    }

    for (i = 0; i < V; i++) {
      invDiag[i] = (!fixed[i] && diag[i] > 1e-12) ? (1 / diag[i]) : 0;
      if (fixed[i]) u[i] = fixedVals[i];
    }

    // Ap = L_free * u_free
    for (e = 0; e < nEdges; e++) {
      var ea = edges[e << 1], eb = edges[(e << 1) + 1], ek = edgeK[e];
      var va = fixed[ea] ? 0 : u[ea], vb = fixed[eb] ? 0 : u[eb];
      var diff = ek * (va - vb);
      if (!fixed[ea]) Ap[ea] += diff;
      if (!fixed[eb]) Ap[eb] -= diff;
    }

    var rzOld = 0, r0Norm = 0;
    for (i = 0; i < V; i++) {
      if (fixed[i]) continue;
      r[i] = rhsAdj[i] - Ap[i];
      z[i] = invDiag[i] * r[i];
      p[i] = z[i];
      rzOld += r[i] * z[i];
      r0Norm += r[i] * r[i];
    }
    if (r0Norm < 1e-14) return;
    var tol = Math.max(1e-12, rzOld * 1e-8);

    for (var iter = 0; iter < maxIter; iter++) {
      Ap.fill(0);
      for (e = 0; e < nEdges; e++) {
        var pa = edges[e << 1], pb = edges[(e << 1) + 1], pk = edgeK[e];
        var d = pk * (p[pa] - p[pb]);
        if (!fixed[pa]) Ap[pa] += d;
        if (!fixed[pb]) Ap[pb] -= d;
      }
      var pAp = 0;
      for (i = 0; i < V; i++) if (!fixed[i]) pAp += p[i] * Ap[i];
      if (pAp <= 1e-18) break;
      var alpha = rzOld / pAp;
      var rzNew = 0;
      for (i = 0; i < V; i++) {
        if (fixed[i]) continue;
        u[i] += alpha * p[i];
        r[i] -= alpha * Ap[i];
        z[i] = invDiag[i] * r[i];
        rzNew += r[i] * z[i];
      }
      if (rzNew <= tol) break;
      var beta = rzNew / rzOld;
      for (i = 0; i < V; i++) {
        if (!fixed[i]) p[i] = z[i] + beta * p[i];
      }
      rzOld = rzNew;
    }
  }

  function minTriDet(tris, nTris, ux, uy) {
    var minD = Infinity;
    for (var t = 0; t < nTris; t++) {
      var o = t * 3;
      var a = tris[o], b = tris[o + 1], c = tris[o + 2];
      var det = (ux[b] - ux[a]) * (uy[c] - uy[a]) - (uy[b] - uy[a]) * (ux[c] - ux[a]);
      if (det < minD) minD = det;
    }
    return minD;
  }

  function conformalRetarget(data, srcW, srcH, dstW, dstH, saliency64, opts) {
    opts = opts || {};
    var caps = detectCapabilities();
    var tier = typeof opts.tier === 'number' ? opts.tier : caps.tier;
    var cfg = buildTierConfig(tier);

    var Gx = Math.max(5, opts.gridX || cfg.meshGridX);
    var Gy = Math.max(5, opts.gridY || cfg.meshGridY);
    var V = Gx * Gy;
    var cellsX = Gx - 1, cellsY = Gy - 1;
    var nTris = cellsX * cellsY * 2;

    var rx = new Float64Array(V), ry = new Float64Array(V);
    var ux = new Float64Array(V), uy = new Float64Array(V);
    var uxSafe = new Float64Array(V), uySafe = new Float64Array(V);
    var fixedX = new Uint8Array(V), fixedY = new Uint8Array(V);
    var fixedValX = new Float64Array(V), fixedValY = new Float64Array(V);

    var dx = srcW / cellsX, dy = srcH / cellsY;
    var sxLin = dstW / srcW, syLin = dstH / srcH;

    var ix, iy, v;
    var salWeightScale = typeof opts.saliencyWeight === 'number' ? opts.saliencyWeight : 36.0;
    var salGrid = saliency64 || spectralResidual64(getLum(data, srcW, srcH), srcW, srcH);

    // Panozzo (2012) Axis-Aligned 1D initialization: prevents vertical stretching of people in 16:9->9:16
    (function initAxisAlignedMesh() {
      var minW = Math.max(1e-6, (dstW * 0.28) / cellsX);
      var minH = Math.max(1e-6, (dstH * 0.28) / cellsY);
      var cols = new Float64Array(cellsX), rows = new Float64Array(cellsY);
      var colW = new Float64Array(cellsX), rowH = new Float64Array(cellsY);
      for (var ci = 0; ci < cellsX; ci++) {
        var cSum = 0, cx64 = Math.min(63, Math.floor(((ci + 0.5) / cellsX) * 64));
        for (var rj = 0; rj < 64; rj++) cSum += salGrid[rj * 64 + cx64];
        cols[ci] = cSum / 64;
      }
      for (var rj2 = 0; rj2 < cellsY; rj2++) {
        var rSum = 0, cy64 = Math.min(63, Math.floor(((rj2 + 0.5) / cellsY) * 64));
        for (var ci2 = 0; ci2 < 64; ci2++) rSum += salGrid[cy64 * 64 + ci2];
        rows[rj2] = rSum / 64;
      }
      function distribute1D(weights, out, total, minVal, towardHigh) {
        var n = weights.length, lo = Infinity, hi = -Infinity, i;
        for (i = 0; i < n; i++) { if (weights[i] < lo) lo = weights[i]; if (weights[i] > hi) hi = weights[i]; }
        var featSum = 0;
        for (i = 0; i < n; i++) {
          var f = Math.max(0, towardHigh ? (weights[i] - lo) : (hi - weights[i]));
          out[i] = f;
          featSum += f;
        }
        var rem = total - n * minVal;
        if (featSum <= 1e-12 || rem <= 0) {
          for (i = 0; i < n; i++) out[i] = total / n;
          return;
        }
        for (i = 0; i < n; i++) out[i] = minVal + rem * (out[i] / featSum);
      }
      if (sxLin < syLin) {
        distribute1D(cols, colW, dstW, minW, true);
        distribute1D(rows, rowH, dstH, minH, false);
      } else if (sxLin > syLin) {
        distribute1D(cols, colW, dstW, minW, false);
        distribute1D(rows, rowH, dstH, minH, true);
      } else {
        for (var ui = 0; ui < cellsX; ui++) colW[ui] = dstW / cellsX;
        for (var uj = 0; uj < cellsY; uj++) rowH[uj] = dstH / cellsY;
      }
      var xEdges = new Float64Array(Gx), yEdges = new Float64Array(Gy);
      for (var xi = 0; xi < cellsX; xi++) xEdges[xi + 1] = xEdges[xi] + colW[xi];
      for (var yi = 0; yi < cellsY; yi++) yEdges[yi + 1] = yEdges[yi] + rowH[yi];
      xEdges[Gx - 1] = dstW; yEdges[Gy - 1] = dstH;
      for (iy = 0; iy < Gy; iy++) {
        for (ix = 0; ix < Gx; ix++) {
          v = iy * Gx + ix;
          rx[v] = ix * dx;
          ry[v] = iy * dy;
          ux[v] = xEdges[ix];
          uy[v] = yEdges[iy];
          uxSafe[v] = ux[v];
          uySafe[v] = uy[v];
          if (ix === 0 || ix === cellsX) { fixedX[v] = 1; fixedValX[v] = ix === 0 ? 0 : dstW; }
          if (iy === 0 || iy === cellsY) { fixedY[v] = 1; fixedValY[v] = iy === 0 ? 0 : dstH; }
        }
      }
    }());

    var tris = new Int32Array(nTris * 3);
    var triWeights = new Float64Array(nTris);
    var triSal = new Float64Array(nTris);
    var tIdx = 0;

    for (iy = 0; iy < cellsY; iy++) {
      for (ix = 0; ix < cellsX; ix++) {
        var v00 = iy * Gx + ix, v10 = v00 + 1, v01 = v00 + Gx, v11 = v01 + 1;
        var a1, b1, c1, a2, b2, c2;
        if (((ix + iy) & 1) === 0) {
          a1 = v00; b1 = v10; c1 = v11;
          a2 = v00; b2 = v11; c2 = v01;
        } else {
          a1 = v00; b1 = v10; c1 = v01;
          a2 = v10; b2 = v11; c2 = v01;
        }
        var pairs = [[a1, b1, c1], [a2, b2, c2]];
        for (var p = 0; p < 2; p++) {
          var ta = pairs[p][0], tb = pairs[p][1], tc = pairs[p][2];
          tris[tIdx * 3] = ta; tris[tIdx * 3 + 1] = tb; tris[tIdx * 3 + 2] = tc;
          var cx = ((rx[ta] + rx[tb] + rx[tc]) / 3) * (63 / Math.max(1, srcW));
          var cy = ((ry[ta] + ry[tb] + ry[tc]) / 3) * (63 / Math.max(1, srcH));
          var sVal = sampleBilinear64(salGrid, cx, cy);
          // Also check max near triangle corners to protect sharp face borders
          var sA = sampleBilinear64(salGrid, rx[ta] * (63 / srcW), ry[ta] * (63 / srcH));
          var sB = sampleBilinear64(salGrid, rx[tb] * (63 / srcW), ry[tb] * (63 / srcH));
          var sC = sampleBilinear64(salGrid, rx[tc] * (63 / srcW), ry[tc] * (63 / srcH));
          var sMax = Math.max(sVal, 0.7 * Math.max(sA, Math.max(sB, sC)));
          if (sMax > 1) sMax = 1;
          triSal[tIdx] = sMax;
          triWeights[tIdx] = 1.0 + salWeightScale * sMax * sMax;
          tIdx++;
        }
      }
    }

    // Build unique edge list & cotangent Laplacian stiffness weights
    var edgeMap = Object.create(null);
    var edgePairs = [];
    var edgeStiff = [];
    var triEdgeIds = new Int32Array(nTris * 3);
    var triEdgeCot = new Float64Array(nTris * 3);

    function registerEdge(p, q, cotW) {
      var lo = p < q ? p : q, hi = p < q ? q : p;
      var key = lo * V + hi;
      var id = edgeMap[key];
      if (id === undefined) {
        id = edgePairs.length >> 1;
        edgeMap[key] = id;
        edgePairs.push(lo, hi);
        edgeStiff.push(cotW);
      } else {
        edgeStiff[id] += cotW;
      }
      return id;
    }

    for (var t = 0; t < nTris; t++) {
      var o = t * 3;
      var va = tris[o], vb = tris[o + 1], vc = tris[o + 2];
      var wt = triWeights[t];
      var verts = [va, vb, vc];
      for (var k = 0; k < 3; k++) {
        var p0 = verts[k], p1 = verts[(k + 1) % 3], opp = verts[(k + 2) % 3];
        var e1x = rx[p0] - rx[opp], e1y = ry[p0] - ry[opp];
        var e2x = rx[p1] - rx[opp], e2y = ry[p1] - ry[opp];
        var cross = Math.abs(e1x * e2y - e1y * e2x);
        var cot = cross > 1e-9 ? (e1x * e2x + e1y * e2y) / cross : 1.0;
        if (cot < 0.04) cot = 0.04;
        var wEdge = wt * cot;
        triEdgeIds[o + k] = registerEdge(p0, p1, wEdge);
        triEdgeCot[o + k] = wEdge;
      }
    }

    var nEdges = edgePairs.length >> 1;
    var edges = new Int32Array(edgePairs);
    var edgeK = new Float64Array(edgeStiff);
    var rhsX = new Float64Array(V), rhsY = new Float64Array(V);

    var expectedDet = (dstW * dstH) / (cellsX * cellsY);
    var minSafeDet = 0.08 * expectedDet;
    var sMin = Math.min(sxLin, syLin) * 0.45;
    var sMax = Math.max(sxLin, syLin) * 1.45;
    var sIsoTarget = Math.min(sMax, Math.max(sMin, Math.sqrt(sxLin * syLin)));

    // Precompute neighbor lists for barrier relaxation if needed
    var adj = null;
    function getAdj() {
      if (adj) return adj;
      adj = new Array(V);
      for (var vi = 0; vi < V; vi++) adj[vi] = [];
      for (var ei = 0; ei < nEdges; ei++) {
        var ea = edges[ei << 1], eb = edges[(ei << 1) + 1];
        adj[ea].push(eb); adj[eb].push(ea);
      }
      return adj;
    }

    var outerIters = opts.outerIters || cfg.meshOuterIters;
    var pcgIters = opts.pcgIters || cfg.meshPcgIters;

    for (var outer = 0; outer < outerIters; outer++) {
      rhsX.fill(0);
      rhsY.fill(0);

      // Local Step: fit conformal similarity S_t = [[s, -r], [r, s]] per triangle
      for (t = 0; t < nTris; t++) {
        var to = t * 3;
        var ta0 = tris[to], tb0 = tris[to + 1], tc0 = tris[to + 2];
        var r1x = rx[tb0] - rx[ta0], r1y = ry[tb0] - ry[ta0];
        var r2x = rx[tc0] - rx[ta0], r2y = ry[tc0] - ry[ta0];
        var detR = r1x * r2y - r1y * r2x;
        var invDetR = 1 / detR;

        var d1x = ux[tb0] - ux[ta0], d1y = uy[tb0] - uy[ta0];
        var d2x = ux[tc0] - ux[ta0], d2y = uy[tc0] - uy[ta0];

        // F = [d1, d2] * [r1, r2]^-1
        var inv00 = r2y * invDetR, inv01 = -r1y * invDetR;
        var inv10 = -r2x * invDetR, inv11 = r1x * invDetR;
        var f00 = d1x * inv00 + d2x * inv10;
        var f01 = d1x * inv01 + d2x * inv11;
        var f10 = d1y * inv00 + d2y * inv10;
        var f11 = d1y * inv01 + d2y * inv11;

        var sal = triSal[t];
        // Axis-aligned Scale-and-Stretch: salient subjects stay 1:1 (sIsoTarget), background absorbs aspect flip
        var sxBg = Math.max(sMin, Math.min(sMax, f00));
        var syBg = Math.max(sMin, Math.min(sMax, f11));
        var tRigid = Math.min(1, sal * 1.15);
        var s00 = sxBg * (1 - tRigid) + sIsoTarget * tRigid;
        var s11 = syBg * (1 - tRigid) + sIsoTarget * tRigid;
        var s01 = 0, s10 = 0;
        var tVerts = [ta0, tb0, tc0];
        for (var ek = 0; ek < 3; ek++) {
          var pA = tVerts[ek], pB = tVerts[(ek + 1) % 3];
          var wE = triEdgeCot[to + ek];
          var ex = rx[pA] - rx[pB], ey = ry[pA] - ry[pB];
          var tx = s00 * ex + s01 * ey;
          var ty = s10 * ex + s11 * ey;
          rhsX[pA] += wE * tx; rhsX[pB] -= wE * tx;
          rhsY[pA] += wE * ty; rhsY[pB] -= wE * ty;
        }
      }

      // Global Step: Weighted Cotangent Laplacian PCG
      solvePCG(V, edges, nEdges, edgeK, fixedX, fixedValX, rhsX, ux, pcgIters);
      solvePCG(V, edges, nEdges, edgeK, fixedY, fixedValY, rhsY, uy, pcgIters);

      // Clamp sliding border vertices strictly inside frame bounds
      for (v = 0; v < V; v++) {
        if (!fixedX[v]) ux[v] = Math.max(0.01 * dstW, Math.min(0.99 * dstW, ux[v]));
        if (!fixedY[v]) uy[v] = Math.max(0.01 * dstH, Math.min(0.99 * dstH, uy[v]));
      }

      // Bijection Correction (det > 0 strictly enforced via backtracking + barrier relaxation)
      var dMin = minTriDet(tris, nTris, ux, uy);
      if (dMin < minSafeDet) {
        var step = 0.5;
        var uxTry = new Float64Array(V), uyTry = new Float64Array(V);
        var accepted = false;
        for (var ls = 0; ls < 8; ls++) {
          for (v = 0; v < V; v++) {
            uxTry[v] = uxSafe[v] + step * (ux[v] - uxSafe[v]);
            uyTry[v] = uySafe[v] + step * (uy[v] - uySafe[v]);
          }
          if (minTriDet(tris, nTris, uxTry, uyTry) >= minSafeDet) {
            ux.set(uxTry); uy.set(uyTry);
            accepted = true;
            break;
          }
          step *= 0.5;
        }
        if (!accepted) {
          ux.set(uxSafe); uy.set(uySafe);
        }
        // Barrier smoothing on tight triangles
        if (minTriDet(tris, nTris, ux, uy) < minSafeDet * 1.5) {
          var neighbors = getAdj();
          for (var pass = 0; pass < 3; pass++) {
            for (t = 0; t < nTris; t++) {
              var to2 = t * 3;
              var ta1 = tris[to2], tb1 = tris[to2 + 1], tc1 = tris[to2 + 2];
              var dt = (ux[tb1] - ux[ta1]) * (uy[tc1] - uy[ta1]) - (uy[tb1] - uy[ta1]) * (ux[tc1] - ux[ta1]);
              if (dt >= minSafeDet * 1.5) continue;
              var triVs = [ta1, tb1, tc1];
              for (var vi = 0; vi < 3; vi++) {
                var vv = triVs[vi];
                if (fixedX[vv] && fixedY[vv]) continue;
                var nbs = neighbors[vv];
                var mx = 0, my = 0;
                for (var ni = 0; ni < nbs.length; ni++) { mx += ux[nbs[ni]]; my += uy[nbs[ni]]; }
                mx /= nbs.length; my /= nbs.length;
                var oldX = ux[vv], oldY = uy[vv];
                if (!fixedX[vv]) ux[vv] = oldX * 0.75 + mx * 0.25;
                if (!fixedY[vv]) uy[vv] = oldY * 0.75 + my * 0.25;
                if (minTriDet(tris, nTris, ux, uy) < dMin) {
                  ux[vv] = oldX; uy[vv] = oldY;
                }
              }
            }
          }
        }
      }

      if (minTriDet(tris, nTris, ux, uy) > 0) {
        uxSafe.set(ux); uySafe.set(uy);
      } else {
        ux.set(uxSafe); uy.set(uySafe);
      }
    }

    if (opts.prevMesh && opts.prevMesh.ux && opts.prevMesh.ux.length === V) {
      var pUx = opts.prevMesh.ux, pUy = opts.prevMesh.uy;
      for (v = 0; v < V; v++) {
        if (!fixedX[v]) uxSafe[v] = pUx[v] * 0.6 + uxSafe[v] * 0.4;
        if (!fixedY[v]) uySafe[v] = pUy[v] * 0.6 + uySafe[v] * 0.4;
      }
      if (minTriDet(tris, nTris, uxSafe, uySafe) <= 0) {
        uxSafe.set(ux); uySafe.set(uy);
      }
    }

    // Scanline barycentric rasterization + sharp Catmull-Rom / Hermite resampling
    var out = new Uint8ClampedArray(dstW * dstH * 4);
    var covered = new Uint8Array(dstW * dstH);
    var useCatmull = cfg.resampleMode === 'catmull-rom';

    for (t = 0; t < nTris; t++) {
      var o3 = t * 3;
      var iA = tris[o3], iB = tris[o3 + 1], iC = tris[o3 + 2];
      var ax = uxSafe[iA], ay = uySafe[iA];
      var bx = uxSafe[iB], by = uySafe[iB];
      var cx2 = uxSafe[iC], cy2 = uySafe[iC];
      var area2 = (bx - ax) * (cy2 - ay) - (by - ay) * (cx2 - ax);
      if (area2 <= 1e-9) continue;
      var invArea2 = 1 / area2;

      var rAx = rx[iA], rAy = ry[iA];
      var rBx = rx[iB], rBy = ry[iB];
      var rCx = rx[iC], rCy = ry[iC];

      var minX = Math.max(0, Math.floor(Math.min(ax, Math.min(bx, cx2))));
      var maxX = Math.min(dstW - 1, Math.ceil(Math.max(ax, Math.max(bx, cx2))));
      var minY = Math.max(0, Math.floor(Math.min(ay, Math.min(by, cy2))));
      var maxY = Math.min(dstH - 1, Math.ceil(Math.max(ay, Math.max(by, cy2))));

      for (var py = minY; py <= maxY; py++) {
        var cyP = py + 0.5;
        var rowD = py * dstW;
        for (var px = minX; px <= maxX; px++) {
          if (covered[rowD + px]) continue;
          var cxP = px + 0.5;
          var w0 = ((bx - cxP) * (cy2 - cyP) - (by - cyP) * (cx2 - cxP)) * invArea2;
          var w1 = ((cx2 - cxP) * (ay - cyP) - (cy2 - cyP) * (ax - cxP)) * invArea2;
          var w2 = 1 - w0 - w1;
          if (w0 >= -1e-4 && w1 >= -1e-4 && w2 >= -1e-4) {
            if (w0 < 0) w0 = 0;
            if (w1 < 0) w1 = 0;
            if (w2 < 0) w2 = 0;
            var wSum = w0 + w1 + w2;
            var nw0 = w0 / wSum, nw1 = w1 / wSum, nw2 = w2 / wSum;
            var sx = nw0 * rAx + nw1 * rBx + nw2 * rCx - 0.5;
            var sy = nw0 * rAy + nw1 * rBy + nw2 * rCy - 0.5;
            var oIdx = (rowD + px) << 2;
            if (useCatmull) sampleCatmullRomPixel(data, srcW, srcH, sx, sy, out, oIdx);
            else sampleHermiteSharpPixel(data, srcW, srcH, sx, sy, out, oIdx);
            covered[rowD + px] = 1;
          }
        }
      }
    }

    // Guarantee 100% coverage for any rare subpixel crack
    for (var pyF = 0; pyF < dstH; pyF++) {
      var rF = pyF * dstW;
      for (var pxF = 0; pxF < dstW; pxF++) {
        if (!covered[rF + pxF]) {
          var sxF = (pxF + 0.5) * (srcW / dstW) - 0.5;
          var syF = (pyF + 0.5) * (srcH / dstH) - 0.5;
          var oF = (rF + pxF) << 2;
          if (useCatmull) sampleCatmullRomPixel(data, srcW, srcH, sxF, syF, out, oF);
          else sampleHermiteSharpPixel(data, srcW, srcH, sxF, syF, out, oF);
        }
      }
    }

    return { pixels: out, w: dstW, h: dstH, minDet: minTriDet(tris, nTris, uxSafe, uySafe), triangles: nTris, mesh: { ux: uxSafe, uy: uySafe } };
  }

  function planHybridCarveSize(width, height, targetWidth, targetHeight, saliency64) {
    // Determine safe seam-carving budget based on column/row saliency density
    var lowEnergyCols = 0, lowEnergyRows = 0;
    for (var x = 0; x < SR_N; x++) {
      var colMax = 0;
      for (var y = 0; y < SR_N; y++) {
        var v = saliency64[y * SR_N + x];
        if (v > colMax) colMax = v;
      }
      if (colMax < 0.42) lowEnergyCols++;
    }
    for (var y2 = 0; y2 < SR_N; y2++) {
      var rowMax = 0;
      for (var x2 = 0; x2 < SR_N; x2++) {
        var v2 = saliency64[y2 * SR_N + x2];
        if (v2 > rowMax) rowMax = v2;
      }
      if (rowMax < 0.42) lowEnergyRows++;
    }

    if (targetWidth < width) {
      var pureW = Math.max(1, Math.min(width, Math.round(height * targetWidth / targetHeight)));
      var deltaW = width - pureW;
      var colSlack = lowEnergyCols / SR_N;
      var fracW = Math.max(0.20, Math.min(0.54, 0.24 + colSlack * 0.45));
      var midW = Math.max(pureW, Math.round(width - deltaW * fracW));
      midW = Math.max(Math.min(width, Math.max(24, Math.round(targetWidth * 0.55))), midW);
      return { midW: midW, midH: height };
    } else {
      var pureH = Math.max(1, Math.min(height, Math.round(width * targetHeight / targetWidth)));
      var deltaH = height - pureH;
      var rowSlack = lowEnergyRows / SR_N;
      var fracH = Math.max(0.20, Math.min(0.54, 0.24 + rowSlack * 0.45));
      var midH = Math.max(pureH, Math.round(height - deltaH * fracH));
      midH = Math.max(Math.min(height, Math.max(24, Math.round(targetHeight * 0.55))), midH);
      return { midW: width, midH: midH };
    }
  }

  function applyToSize(data, width, height, targetWidth, targetHeight, opts) {
    if (targetWidth === width && targetHeight === height) return { pixels: data, w: width, h: height };
    opts = opts || {};

    var rawMode = opts.raw === true || width < 24 || height < 24 || targetWidth < 24 || targetHeight < 24;
    var energyBias = opts.energyBias || null;
    var saliency64 = opts.saliency64 || null;

    if (!rawMode && opts.perceptual !== false && !energyBias) {
      var caps = detectCapabilities();
      if (buildTierConfig(typeof opts.tier === 'number' ? opts.tier : caps.tier).enableSaliency) {
        var lum = getLum(data, width, height);
        var eb = computeEnergyBias(data, width, height, lum, opts);
        energyBias = eb.bias;
        saliency64 = eb.saliency64;
      }
    }

    if (targetWidth > width && targetHeight === height) {
      return expandDistinctHorizontal(data, width, height, targetWidth, energyBias);
    }

    // Aspect-ratio flip (e.g. 16:9 -> 9:16 without crop): pure bijective conformal mesh (zero seam cuts)
    if ((targetWidth - width) * (targetHeight - height) < 0) {
      if (!rawMode && opts.hybrid !== false) {
        var sal = saliency64 || spectralResidual64(getLum(data, width, height), width, height);
        var warped = conformalRetarget(data, width, height, targetWidth, targetHeight, sal, opts);
        return { pixels: warped.pixels, w: warped.w, h: warped.h, mesh: warped.mesh };
      }
      var carvedFallback;
      if (targetWidth < width) {
        var carvedW = Math.max(1, Math.min(width, Math.round(height * targetWidth / targetHeight)));
        carvedFallback = applyToSize(data, width, height, carvedW, height, { raw: rawMode, energyBias: energyBias, perceptual: opts.perceptual });
      } else {
        var carvedH = Math.max(1, Math.min(height, Math.round(width * targetHeight / targetWidth)));
        carvedFallback = applyToSize(data, width, height, width, carvedH, { raw: rawMode, energyBias: energyBias, perceptual: opts.perceptual });
      }
      return { pixels: resampleBilinear(carvedFallback.pixels, carvedFallback.w, carvedFallback.h, targetWidth, targetHeight), w: targetWidth, h: targetHeight };
    }

    if (!energyBias && wasm && !wasmDisabled && width >= 1 && height >= 1 && targetWidth >= 1 && targetHeight >= 1) {
      try {
        return wasmApplyToSize(wasm, data, width, height, targetWidth, targetHeight);
      } catch (e) {
        lastWasmError = e;
      }
    }
    return jsApplyToSize(data, width, height, targetWidth, targetHeight, energyBias);
  }

  // ---- Nonlinear Audiovisual Coupling (Van der Pol + Damped Spring + Kuramoto) ----
  function AudioVisualDynamics(opts) {
    opts = opts || {};
    this.omegaX = opts.omegaX || 9.5;
    this.omegaY = opts.omegaY || 11.2;
    this.zetaX = opts.zetaX || 0.36;
    this.zetaY = opts.zetaY || 0.40;
    this.muX = opts.muX || 2.1;
    this.muY = opts.muY || 1.8;
    this.kuramotoK = opts.kuramotoK || 6.5;
    this.baseBeatOmega = opts.baseBeatOmega || (2 * Math.PI * 2.0); // ~120 BPM base
    this.reset();
  }

  AudioVisualDynamics.prototype.reset = function () {
    this.x = 0; this.vx = 0;
    this.y = 0; this.vy = 0;
    this.thetaA = 0;
    this.thetaV = 0;
    this.prevFlux = 0;
    this.envSub = 0;
    this.envMids = 0;
    this.envCentroid = 0.5;
    return this;
  };

  AudioVisualDynamics.prototype.step = function (bandInput, dt) {
    dt = (typeof dt === 'number' && dt > 0 && dt < 0.25) ? dt : (1 / 30);
    var sub, mids, flux, centroid, rms;
    if (typeof bandInput === 'number') {
      var a = Math.max(0, Math.min(1, isFinite(bandInput) ? bandInput : 0));
      sub = a; mids = a; flux = a * 0.5; centroid = 0.5; rms = a;
    } else if (bandInput && typeof bandInput === 'object') {
      sub = Math.max(0, Math.min(1, Number(bandInput.sub) || 0));
      mids = Math.max(0, Math.min(1, Number(bandInput.mids) || 0));
      flux = Math.max(0, Math.min(1, Number(bandInput.flux) || 0));
      centroid = Math.max(0, Math.min(1, bandInput.centroid !== undefined ? Number(bandInput.centroid) : 0.5));
      rms = Math.max(0, Math.min(1, bandInput.rms !== undefined ? Number(bandInput.rms) : Math.max(sub, mids)));
    } else {
      sub = 0; mids = 0; flux = 0; centroid = 0.5; rms = 0;
    }

    // Smooth driver envelopes slightly
    this.envSub = this.envSub * 0.35 + sub * 0.65;
    this.envMids = this.envMids * 0.35 + mids * 0.65;
    this.envCentroid = this.envCentroid * 0.7 + centroid * 0.3;

    var fluxDelta = Math.max(0, flux - this.prevFlux);
    this.prevFlux = flux;

    var subActive = this.envSub > 0.04 ? (0.25 + 1.15 * this.envSub) : -0.35;
    var midsActive = this.envMids > 0.04 ? (0.25 + 1.15 * this.envMids) : -0.35;

    // Spectral centroid shifts natural spring stiffness/frequency
    var freqScale = 0.75 + 0.65 * this.envCentroid;
    var wx = this.omegaX * freqScale;
    var wy = this.omegaY * freqScale;

    var driveX = (this.envSub * 1.15 + flux * 0.75 + fluxDelta * 1.4) * (wx * wx * 0.38);
    var driveY = (this.envMids * 1.05 + flux * 0.55 + fluxDelta * 1.0) * (wy * wy * 0.35);

    var subSteps = 4;
    var h = dt / subSteps;
    for (var s = 0; s < subSteps; s++) {
      // Kuramoto oscillator phase locking
      var beatPull = flux > 0.25 ? (flux * 5.0 * Math.sin(0 - this.thetaA)) : 0;
      var dThetaA = this.baseBeatOmega * (0.85 + 0.35 * this.envCentroid) + beatPull;
      var coupling = this.kuramotoK * (0.35 + 0.65 * Math.max(flux, this.envSub));
      var dThetaV = (this.baseBeatOmega * 0.96) + coupling * Math.sin(this.thetaA - this.thetaV);
      this.thetaA += dThetaA * h;
      this.thetaV += dThetaV * h;

      // Van der Pol + damped spring horizontal mode
      var vdpX = this.muX * (subActive - this.x * this.x * 2.2) * this.vx;
      var accX = driveX - (wx * wx) * this.x - (2 * this.zetaX * wx) * this.vx + vdpX;
      this.vx += accX * h;
      this.x += this.vx * h;
      if (this.x > 1.5) { this.x = 1.5; this.vx *= 0.5; }
      else if (this.x < -1.5) { this.x = -1.5; this.vx *= 0.5; }

      // Van der Pol + damped spring vertical mode
      var vdpY = this.muY * (midsActive - this.y * this.y * 2.2) * this.vy;
      var accY = driveY - (wy * wy) * this.y - (2 * this.zetaY * wy) * this.vy + vdpY;
      this.vy += accY * h;
      this.y += this.vy * h;
      if (this.y > 1.5) { this.y = 1.5; this.vy *= 0.5; }
      else if (this.y < -1.5) { this.y = -1.5; this.vy *= 0.5; }
    }

    // Wrap phases cleanly
    var twoPi = 2 * Math.PI;
    this.thetaA = ((this.thetaA % twoPi) + twoPi) % twoPi;
    this.thetaV = ((this.thetaV % twoPi) + twoPi) % twoPi;

    var coherence = Math.abs(Math.cos(0.5 * (this.thetaA - this.thetaV)));
    var phasePulse = 0.5 + 0.5 * Math.cos(this.thetaV);

    var hGain = Math.max(0, Math.min(1.5, Math.abs(this.x) * 0.55 + this.envSub * 0.45 + phasePulse * flux * 0.35));
    var vGain = Math.max(0, Math.min(1.5, Math.abs(this.y) * 0.55 + this.envMids * 0.45 + (1 - phasePulse) * flux * 0.25));
    var combinedAmp = Math.max(0, Math.min(1.2, 0.5 * (hGain + vGain) * (0.75 + 0.25 * coherence) + rms * 0.2));

    return {
      amplitude: combinedAmp,
      horizontalGain: hGain,
      verticalGain: vGain,
      x: this.x,
      y: this.y,
      vx: this.vx,
      vy: this.vy,
      phaseA: this.thetaA,
      phaseV: this.thetaV,
      coherence: coherence,
      axisBias: this.envSub - this.envMids,
      stiffness: freqScale
    };
  };

  function createAudioVisualDynamics(opts) {
    return new AudioVisualDynamics(opts);
  }

  var defaultDynamics = new AudioVisualDynamics();

  function seamCarve(data, width, height, amplitudeOrVector, strength, seams, axis, inverted, opts) {
    opts = opts || {};
    var isVector = amplitudeOrVector && typeof amplitudeOrVector === 'object';
    var useDyn = isVector || opts.useDynamics === true || !!opts.dynamics;

    var vertical = 0;
    var horizontal = 0;

    if (useDyn) {
      var dyn = opts.dynamics || defaultDynamics;
      var st = dyn.step(amplitudeOrVector, opts.dt);
      var effAmp = st.amplitude;
      var silenceDyn = effAmp < 0.008 && (!isVector || ((amplitudeOrVector.rms || 0) < 0.008 && (amplitudeOrVector.sub || 0) < 0.008));
      if (!silenceDyn && !inverted) {
        var boostH = 1 + st.horizontalGain * 42 * strength;
        var boostV = 1 + st.verticalGain * 42 * strength;
        if (axis !== 'y') vertical = Math.min(Math.round(seams * boostH), width >> 1);
        if (axis !== 'x') horizontal = Math.min(Math.round(seams * boostV * 0.5), height >> 1);
      } else if (inverted) {
        var inv = Math.max(0, 1 - effAmp);
        var invF = inv * inv;
        if (axis !== 'y') vertical = Math.min(Math.round(seams * invF * strength * (1.5 + 0.5 * st.horizontalGain)), (width * 0.48) | 0);
        if (axis !== 'x') horizontal = Math.min(Math.round(seams * invF * strength * (0.75 + 0.3 * st.verticalGain)), (height * 0.48) | 0);
      }
    } else {
      var amplitude = Number(amplitudeOrVector) || 0;
      var boost = 1 + amplitude * 50 * strength;
      var silence = amplitude < 0.008;
      if (!silence && !inverted) {
        if (axis !== 'y') vertical = Math.min(Math.round(seams * boost), width >> 1);
        if (axis !== 'x') horizontal = Math.min(Math.round(seams * boost * 0.5), height >> 1);
      } else if (inverted) {
        var inverse = 1 - amplitude;
        var inverseFactor = inverse * inverse;
        if (axis !== 'y') vertical = Math.min(Math.round(seams * inverseFactor * strength * 1.8), (width * 0.48) | 0);
        if (axis !== 'x') horizontal = Math.min(Math.round(seams * inverseFactor * strength * 0.9), (height * 0.48) | 0);
      }
    }

    var applyOpts = opts;
    if (!isVector && opts.perceptual === undefined) {
      applyOpts = { raw: true };
    }
    return applyToSize(data, width, height, width + (inverted ? vertical : -vertical), height + (inverted ? horizontal : -horizontal), applyOpts);
  }

  // ---- WebGPU batch engine (1080p / 4K+ unlocked, with packed energyBias) ----
  var WGSL_SRC = [
    "// Batched forward-energy seam carving, one workgroup per frame (unlocked for 1080p/4K+).",
    "// Integer-only (u32/i32) with optional energyBias packed in `lum` bits 8..31.",
    "// st words: 0 w, 1 h, 2 flags (bit 0 = hasBias), 3 stage, 4 remaining seams,",
    "//           5 parity, 6 targetW, 7 targetH, 8 w0, 9 h0",
    "",
    "struct Params { cap: u32, maxLen: u32, maxSteps: u32, nFrames: u32 };",
    "",
    "@group(0) @binding(0) var<uniform> P: Params;",
    "@group(0) @binding(1) var<storage, read_write> st: array<u32>;",
    "@group(0) @binding(2) var<storage, read_write> rgba: array<u32>;",
    "@group(0) @binding(3) var<storage, read_write> lum: array<u32>;",
    "@group(0) @binding(4) var<storage, read_write> cost: array<i32>;",
    "@group(0) @binding(5) var<storage, read_write> seam: array<u32>;",
    "",
    "const WG: u32 = 256u;",
    "const SHARED_LIMIT: u32 = 1536u;",
    "",
    "var<workgroup> ws: array<u32, 16>;",
    "var<workgroup> dpA: array<i32, 1536>;",
    "var<workgroup> dpB: array<i32, 1536>;",
    "var<workgroup> redC: array<i32, 256>;",
    "var<workgroup> redI: array<u32, 256>;",
    "",
    "fn lumOf(c: u32) -> u32 {",
    "  let r = c & 255u;",
    "  let g = (c >> 8u) & 255u;",
    "  let b = (c >> 16u) & 255u;",
    "  return (r * 77u + g * 150u + b * 29u) >> 8u;",
    "}",
    "",
    "fn sync() {",
    "  storageBarrier();",
    "  workgroupBarrier();",
    "}",
    "",
    "fn find_seam(L: u32, C: u32, S: u32, w: u32, h: u32, tid: u32) {",
    "  if (w <= SHARED_LIMIT) {",
    "    for (var x = tid; x < w; x += WG) {",
    "      let word = lum[L + x];",
    "      let val = i32(word & 255u) + (bitcast<i32>(word) >> 8u);",
    "      dpA[x] = val;",
    "      cost[C + x] = val;",
    "    }",
    "    if (w == 1u) {",
    "      let val0 = i32(lum[L] & 255u) + (bitcast<i32>(lum[L]) >> 8u);",
    "      for (var y = tid; y < h; y += WG) { cost[C + y] = val0; }",
    "    }",
    "    workgroupBarrier();",
    "    var parity = 0u;",
    "    if (w > 1u) {",
    "      for (var y = 1u; y < h; y++) {",
    "        let row = y * w;",
    "        let prev = row - w;",
    "        for (var x = tid; x < w; x += WG) {",
    "          let idx = row + x;",
    "          let word = lum[L + idx];",
    "          let cur = i32(word & 255u);",
    "          let bias = bitcast<i32>(word) >> 8u;",
    "          let up = i32(lum[L + prev + x] & 255u);",
    "          let upCost = select(dpA[x], dpB[x], parity == 1u);",
    "          var best = upCost;",
    "          if (x == 0u) {",
    "            let right = i32(lum[L + idx + 1u] & 255u);",
    "            let d = abs(right - cur);",
    "            let rc = select(dpA[x + 1u], dpB[x + 1u], parity == 1u) + d + abs(up - right);",
    "            best = upCost + d;",
    "            if (rc < best) { best = rc; }",
    "          } else if (x == w - 1u) {",
    "            let left = i32(lum[L + idx - 1u] & 255u);",
    "            let d = abs(cur - left);",
    "            let lc = select(dpA[x - 1u], dpB[x - 1u], parity == 1u) + d + abs(up - left);",
    "            best = upCost + d;",
    "            if (lc < best) { best = lc; }",
    "          } else {",
    "            let left = i32(lum[L + idx - 1u] & 255u);",
    "            let right = i32(lum[L + idx + 1u] & 255u);",
    "            let d = abs(right - left);",
    "            let lc = select(dpA[x - 1u], dpB[x - 1u], parity == 1u) + d + abs(up - left);",
    "            let rc = select(dpA[x + 1u], dpB[x + 1u], parity == 1u) + d + abs(up - right);",
    "            best = upCost + d;",
    "            if (lc < best) { best = lc; }",
    "            if (rc < best) { best = rc; }",
    "          }",
    "          best = best + bias;",
    "          if (parity == 0u) { dpB[x] = best; } else { dpA[x] = best; }",
    "          cost[C + idx] = best;",
    "        }",
    "        workgroupBarrier();",
    "        parity = 1u - parity;",
    "      }",
    "    }",
    "    sync();",
    "  } else {",
    "    for (var x = tid; x < w; x += WG) {",
    "      let word = lum[L + x];",
    "      cost[C + x] = i32(word & 255u) + (bitcast<i32>(word) >> 8u);",
    "    }",
    "    sync();",
    "    let lastX = w - 1u;",
    "    for (var y = 1u; y < h; y++) {",
    "      let row = y * w;",
    "      let prev = row - w;",
    "      for (var x = tid; x < w; x += WG) {",
    "        let idx = row + x;",
    "        let word = lum[L + idx];",
    "        let cur = i32(word & 255u);",
    "        let bias = bitcast<i32>(word) >> 8u;",
    "        let up = i32(lum[L + prev + x] & 255u);",
    "        let cu = cost[C + prev + x];",
    "        var best: i32;",
    "        if (x == 0u) {",
    "          let right = i32(lum[L + idx + 1u] & 255u);",
    "          let d = abs(right - cur);",
    "          best = min(cu + d, cost[C + prev + 1u] + d + abs(up - right));",
    "        } else if (x == lastX) {",
    "          let left = i32(lum[L + idx - 1u] & 255u);",
    "          let d = abs(cur - left);",
    "          best = min(cu + d, cost[C + prev + x - 1u] + d + abs(up - left));",
    "        } else {",
    "          let left = i32(lum[L + idx - 1u] & 255u);",
    "          let right = i32(lum[L + idx + 1u] & 255u);",
    "          let d = abs(right - left);",
    "          let lc = cost[C + prev + x - 1u] + d + abs(up - left);",
    "          let rc = cost[C + prev + x + 1u] + d + abs(up - right);",
    "          best = min(cu + d, min(lc, rc));",
    "        }",
    "        cost[C + idx] = best + bias;",
    "      }",
    "      sync();",
    "    }",
    "  }",
    "",
    "  let bottom = C + (h - 1u) * w;",
    "  var bc = 2147483647;",
    "  var bi = 0u;",
    "  for (var x = tid; x < w; x += WG) {",
    "    let c = cost[bottom + x];",
    "    if (c < bc) { bc = c; bi = x; }",
    "  }",
    "  redC[tid] = bc;",
    "  redI[tid] = bi;",
    "  workgroupBarrier();",
    "  for (var s = 128u; s > 0u; s = s >> 1u) {",
    "    if (tid < s) {",
    "      let oc = redC[tid + s];",
    "      let oi = redI[tid + s];",
    "      if (oc < redC[tid] || (oc == redC[tid] && oi < redI[tid])) {",
    "        redC[tid] = oc;",
    "        redI[tid] = oi;",
    "      }",
    "    }",
    "    workgroupBarrier();",
    "  }",
    "",
    "  if (tid == 0u) {",
    "    let lastX = w - 1u;",
    "    var x = redI[0];",
    "    seam[S + h - 1u] = x;",
    "    var y = h - 1u;",
    "    loop {",
    "      if (y == 0u) { break; }",
    "      y = y - 1u;",
    "      let rs = C + y * w;",
    "      var bx = x;",
    "      var bcost = cost[rs + x];",
    "      if (x > 0u) {",
    "        let c = cost[rs + x - 1u];",
    "        if (c < bcost) { bcost = c; bx = x - 1u; }",
    "      }",
    "      if (x < lastX) {",
    "        let c = cost[rs + x + 1u];",
    "        if (c < bcost) { bx = x + 1u; }",
    "      }",
    "      seam[S + y] = bx;",
    "      x = bx;",
    "    }",
    "  }",
    "  sync();",
    "}",
    "",
    "fn remove_pass(RS: u32, RD: u32, LS: u32, LD: u32, S: u32, w: u32, h: u32, tid: u32) {",
    "  let nw = w - 1u;",
    "  let n = nw * h;",
    "  for (var i = tid; i < n; i += WG) {",
    "    let y = i / nw;",
    "    let x = i - y * nw;",
    "    let sx = select(x, x + 1u, x >= seam[S + y]);",
    "    rgba[RD + i] = rgba[RS + y * w + sx];",
    "    lum[LD + i] = lum[LS + y * w + sx];",
    "  }",
    "  sync();",
    "}",
    "",
    "fn insert_pass(RS: u32, RD: u32, LS: u32, LD: u32, S: u32, w: u32, h: u32, kind: u32, tid: u32) {",
    "  let nw = w + 1u;",
    "  let n = nw * h;",
    "  for (var i = tid; i < n; i += WG) {",
    "    let y = i / nw;",
    "    let x = i - y * nw;",
    "    let s = seam[S + y];",
    "    let through = select(s, s + 1u, kind == 0u);",
    "    if (x < through) {",
    "      rgba[RD + i] = rgba[RS + y * w + x];",
    "      lum[LD + i] = lum[LS + y * w + x];",
    "    } else if (x == through) {",
    "      let ia = select(0u, s - 1u, s > 0u);",
    "      var ib = w - 1u;",
    "      if (s < w - 1u) { ib = select(s, s + 1u, kind == 0u); }",
    "      let pa = rgba[RS + y * w + ia];",
    "      let pb = rgba[RS + y * w + ib];",
    "      let r = ((pa & 255u) + (pb & 255u)) >> 1u;",
    "      let g = (((pa >> 8u) & 255u) + ((pb >> 8u) & 255u)) >> 1u;",
    "      let b = (((pa >> 16u) & 255u) + ((pb >> 16u) & 255u)) >> 1u;",
    "      let c = r | (g << 8u) | (b << 16u) | (255u << 24u);",
    "      rgba[RD + i] = c;",
    "      let wa = lum[LS + y * w + ia];",
    "      let wb = lum[LS + y * w + ib];",
    "      let bavg = ((bitcast<i32>(wa) >> 8u) + (bitcast<i32>(wb) >> 8u)) >> 1u;",
    "      lum[LD + i] = lumOf(c) | (bitcast<u32>(bavg) << 8u);",
    "    } else {",
    "      rgba[RD + i] = rgba[RS + y * w + x - 1u];",
    "      lum[LD + i] = lum[LS + y * w + x - 1u];",
    "    }",
    "  }",
    "  sync();",
    "}",
    "",
    "fn transpose_pass(RS: u32, RD: u32, LS: u32, LD: u32, w: u32, h: u32, tid: u32) {",
    "  let n = w * h;",
    "  for (var i = tid; i < n; i += WG) {",
    "    let y = i / w;",
    "    let x = i - y * w;",
    "    rgba[RD + x * h + y] = rgba[RS + i];",
    "    lum[LD + x * h + y] = lum[LS + i];",
    "  }",
    "  sync();",
    "}",
    "",
    "@compute @workgroup_size(256)",
    "fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_index) tid: u32) {",
    "  let f = wid.x;",
    "  let cap = P.cap;",
    "  let sb = f * 16u;",
    "  if (tid == 0u) { for (var i = 0u; i < 16u; i++) { ws[i] = st[sb + i]; } }",
    "  workgroupBarrier();",
    "  var w = workgroupUniformLoad(&ws[0]);",
    "  var h = workgroupUniformLoad(&ws[1]);",
    "  let flags = workgroupUniformLoad(&ws[2]);",
    "  var stage = workgroupUniformLoad(&ws[3]);",
    "  var cnt = workgroupUniformLoad(&ws[4]);",
    "  var pr = workgroupUniformLoad(&ws[5]);",
    "  let tw = workgroupUniformLoad(&ws[6]);",
    "  let th = workgroupUniformLoad(&ws[7]);",
    "  let w0 = workgroupUniformLoad(&ws[8]);",
    "  let h0 = workgroupUniformLoad(&ws[9]);",
    "",
    "  let rb = f * 3u * cap;",
    "  let lb = f * 2u * cap;",
    "  let cb = f * cap;",
    "  let sdb = f * P.maxLen;",
    "",
    "  var budget = P.maxSteps;",
    "  loop {",
    "    if (stage >= 6u || budget == 0u) { break; }",
    "    budget = budget - 1u;",
    "    let RS = rb + pr * cap;",
    "    let RD = rb + (1u - pr) * cap;",
    "    let LS = lb + pr * cap;",
    "    let LD = lb + (1u - pr) * cap;",
    "",
    "    if (stage == 0u) {",
    "      let n = w * h;",
    "      if ((flags & 1u) != 0u) {",
    "        for (var i = tid; i < n; i += WG) { lum[LS + i] = lumOf(rgba[RS + i]) | (lum[LS + i] & 0xFFFFFF00u); }",
    "      } else {",
    "        for (var i = tid; i < n; i += WG) { lum[LS + i] = lumOf(rgba[RS + i]); }",
    "      }",
    "      sync();",
    "      stage = 1u;",
    "      cnt = select(tw - w0, w0 - tw, w0 > tw);",
    "    } else if (stage == 1u || stage == 3u) {",
    "      if (cnt == 0u) {",
    "        stage = stage + 1u;",
    "      } else {",
    "        find_seam(LS, cb, sdb, w, h, tid);",
    "        let removing = select(th < h0, tw < w0, stage == 1u);",
    "        if (removing) {",
    "          remove_pass(RS, RD, LS, LD, sdb, w, h, tid);",
    "          w = w - 1u;",
    "        } else {",
    "          insert_pass(RS, RD, LS, LD, sdb, w, h, select(1u, 0u, stage == 1u), tid);",
    "          w = w + 1u;",
    "        }",
    "        pr = 1u - pr;",
    "        cnt = cnt - 1u;",
    "      }",
    "    } else if (stage == 2u) {",
    "      if (th == h0) {",
    "        stage = 5u;",
    "      } else {",
    "        transpose_pass(RS, RD, LS, LD, w, h, tid);",
    "        let t = w; w = h; h = t;",
    "        pr = 1u - pr;",
    "        stage = 3u;",
    "        cnt = select(th - h0, h0 - th, h0 > th);",
    "      }",
    "    } else if (stage == 4u) {",
    "      transpose_pass(RS, RD, LS, LD, w, h, tid);",
    "      let t = w; w = h; h = t;",
    "      pr = 1u - pr;",
    "      stage = 5u;",
    "    } else {",
    "      let n = w * h;",
    "      for (var i = tid; i < n; i += WG) { rgba[rb + 2u * cap + i] = rgba[RS + i]; }",
    "      sync();",
    "      stage = 6u;",
    "    }",
    "  }",
    "  if (tid == 0u) {",
    "    st[sb + 0u] = w; st[sb + 1u] = h;",
    "    st[sb + 3u] = stage; st[sb + 4u] = cnt; st[sb + 5u] = pr;",
    "  }",
    "}"
  ].join("\n");

  var GPU_STATE_WORDS = 16;
  var gpu = null;
  var gpuInitPromise = null;
  var gpuDisabled = false;
  var gpuFailures = 0;
  var lastGpuError = null;
  var gpuPolicy = { enabled: true, minFrames: 4, minPixels: 150000, minSeams: 4 };

  function gpuEngineName() { return (gpu && !gpuDisabled) ? 'webgpu' : null; }

  function gpuFail(err) {
    lastGpuError = err;
    gpuFailures++;
    if (gpuFailures >= 2) gpuDisabled = true;
  }

  function initGpu() {
    if (gpuInitPromise) return gpuInitPromise;
    gpuInitPromise = new Promise(function (resolve) {
      var nav = (typeof navigator !== 'undefined') ? navigator : null;
      if (!nav || !nav.gpu || typeof Promise === 'undefined' || !WGSL_SRC) {
        lastGpuError = new Error('WebGPU not available');
        webgpuVerifiedFlag = false;
        cachedCaps = null;
        resolve(false);
        return;
      }
      nav.gpu.requestAdapter().then(function (adapter) {
        if (!adapter) throw new Error('no WebGPU adapter');
        var req = {
          maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
          maxBufferSize: adapter.limits.maxBufferSize
        };
        if (adapter.limits.maxComputeWorkgroupStorageSize >= 16384) req.maxComputeWorkgroupStorageSize = 16384;
        return adapter.requestDevice({ requiredLimits: req }).catch(function () { return adapter.requestDevice(); });
      }).then(function (device) {
        var minNeeded = { maxComputeInvocationsPerWorkgroup: 256, maxComputeWorkgroupSizeX: 256, maxStorageBuffersPerShaderStage: 5, maxComputeWorkgroupStorageSize: 16384 };
        for (var k in minNeeded) if (device.limits[k] < minNeeded[k]) throw new Error('WebGPU limit too low: ' + k);
        device.lost.then(function (info) { lastGpuError = new Error('GPU device lost: ' + (info && info.message)); gpuDisabled = true; gpu = null; webgpuVerifiedFlag = false; cachedCaps = null; });
        device.pushErrorScope('validation');
        var module = device.createShaderModule({ code: WGSL_SRC });
        var pipeline = device.createComputePipeline({ layout: 'auto', compute: { module: module, entryPoint: 'main' } });
        return device.popErrorScope().then(function (err) {
          if (err) throw new Error('WGSL/pipeline error: ' + err.message);
          var params = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
          gpu = { device: device, pipeline: pipeline, params: params, maxBinding: device.limits.maxStorageBufferBindingSize, bufs: null };
          return gpuSelfTest();
        });
      }).then(function (ok) {
        if (!ok) { gpuDisabled = true; lastGpuError = lastGpuError || new Error('GPU self-test failed'); }
        webgpuVerifiedFlag = !!ok && !gpuDisabled;
        cachedCaps = null;
        resolve(webgpuVerifiedFlag);
      }, function (e) {
        lastGpuError = e;
        gpuDisabled = true;
        webgpuVerifiedFlag = false;
        cachedCaps = null;
        resolve(false);
      });
    });
    return gpuInitPromise;
  }

  function ensureGpuBuffers(n, cap, maxLen) {
    var d = gpu.device;
    var need = { rgba: n * 3 * cap * 4, lum: n * 2 * cap * 4, cost: n * cap * 4, seam: n * maxLen * 4, st: n * GPU_STATE_WORDS * 4 };
    var b = gpu.bufs;
    if (b && b.rgbaSize >= need.rgba && b.lumSize >= need.lum && b.costSize >= need.cost && b.seamSize >= need.seam && b.stSize >= need.st) return b;
    if (b) { b.rgba.destroy(); b.lum.destroy(); b.cost.destroy(); b.seam.destroy(); b.st.destroy(); }
    var U = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;
    b = {
      rgbaSize: need.rgba, lumSize: need.lum, costSize: need.cost, seamSize: need.seam, stSize: need.st,
      rgba: d.createBuffer({ size: need.rgba, usage: U }),
      lum: d.createBuffer({ size: need.lum, usage: U }),
      cost: d.createBuffer({ size: need.cost, usage: U }),
      seam: d.createBuffer({ size: need.seam, usage: U }),
      st: d.createBuffer({ size: need.st, usage: U })
    };
    b.bindGroup = d.createBindGroup({
      layout: gpu.pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: gpu.params } },
        { binding: 1, resource: { buffer: b.st } },
        { binding: 2, resource: { buffer: b.rgba } },
        { binding: 3, resource: { buffer: b.lum } },
        { binding: 4, resource: { buffer: b.cost } },
        { binding: 5, resource: { buffer: b.seam } }
      ]
    });
    gpu.bufs = b;
    return b;
  }

  function gpuRun(items, stepsPerDispatch, syncEvery) {
    if (!gpu || !gpu.device) return Promise.reject(new Error('GPU device unavailable'));
    var dev = gpu.device, n = items.length, i, it;
    var cap = 0, maxLen = 0, maxIter = 0, outBytes = 0;
    for (i = 0; i < n; i++) {
      it = items[i];
      var mw = Math.max(it.w, it.tw), mh = Math.max(it.h, it.th);
      cap = Math.max(cap, mw * mh);
      maxLen = Math.max(maxLen, mw, mh);
      maxIter = Math.max(maxIter, Math.abs(it.tw - it.w) + Math.abs(it.th - it.h) + 7);
      outBytes += it.tw * it.th * 4;
    }
    if (n * 3 * cap * 4 > gpu.maxBinding) {
      return Promise.reject(new Error('GPU buffer exceeds maxStorageBufferBindingSize'));
    }
    var effectiveSteps = stepsPerDispatch;
    if (cap > 2000000) effectiveSteps = Math.max(1, Math.min(stepsPerDispatch, 2));
    else if (cap > 900000) effectiveSteps = Math.max(1, Math.min(stepsPerDispatch, 4));

    var scopes = 0;
    function popScopes() {
      var p = Promise.resolve(null);
      while (scopes > 0) { scopes--; p = p.then(function () { return dev.popErrorScope(); }); }
      return p;
    }
    var staging = null;
    var packedBiasScratch = null;
    try {
      dev.pushErrorScope('validation'); scopes++;
      dev.pushErrorScope('out-of-memory'); scopes++;
      var b = ensureGpuBuffers(n, cap, maxLen);
      var st = new Uint32Array(n * GPU_STATE_WORDS);
      for (i = 0; i < n; i++) {
        it = items[i];
        var o = i * GPU_STATE_WORDS;
        var hasBias = !!(it.energyBias && it.energyBias.length >= it.w * it.h);
        st[o] = it.w; st[o + 1] = it.h; st[o + 2] = hasBias ? 1 : 0;
        st[o + 6] = it.tw; st[o + 7] = it.th; st[o + 8] = it.w; st[o + 9] = it.h;
        dev.queue.writeBuffer(b.rgba, i * 3 * cap * 4, it.data, 0, it.w * it.h * 4);
        if (hasBias) {
          var len = it.w * it.h;
          if (!packedBiasScratch || packedBiasScratch.length < len) packedBiasScratch = new Uint32Array(len);
          var eb = it.energyBias;
          for (var bi = 0; bi < len; bi++) packedBiasScratch[bi] = (eb[bi] | 0) << 8;
          dev.queue.writeBuffer(b.lum, i * 2 * cap * 4, packedBiasScratch, 0, len);
        }
      }
      dev.queue.writeBuffer(b.st, 0, st);
      dev.queue.writeBuffer(gpu.params, 0, new Uint32Array([cap, maxLen, effectiveSteps, n]));
    } catch (e) {
      return popScopes().then(function () { throw e; }, function () { throw e; });
    }

    var dispatches = Math.ceil(maxIter / effectiveSteps), done = 0;
    function submitSome() {
      var k = Math.min(syncEvery, dispatches - done);
      for (var j = 0; j < k; j++) {
        var enc = dev.createCommandEncoder();
        var pass = enc.beginComputePass();
        pass.setPipeline(gpu.pipeline);
        pass.setBindGroup(0, gpu.bufs.bindGroup);
        pass.dispatchWorkgroups(n);
        pass.end();
        dev.queue.submit([enc.finish()]);
      }
      done += k;
      return dev.queue.onSubmittedWorkDone().then(function () { if (done < dispatches) return submitSome(); });
    }

    var offs = [];
    return submitSome().then(function () {
      staging = dev.createBuffer({ size: outBytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      var enc = dev.createCommandEncoder(), off = 0;
      for (var q = 0; q < n; q++) {
        var len = items[q].tw * items[q].th * 4;
        enc.copyBufferToBuffer(gpu.bufs.rgba, (q * 3 + 2) * cap * 4, staging, off, len);
        offs.push(off); off += len;
      }
      dev.queue.submit([enc.finish()]);
      return staging.mapAsync(GPUMapMode.READ);
    }).then(function () {
      var mapped = staging.getMappedRange(), out = [];
      for (var q = 0; q < n; q++) {
        var t = items[q];
        out.push({ pixels: new Uint8ClampedArray(mapped.slice(offs[q], offs[q] + t.tw * t.th * 4)), w: t.tw, h: t.th });
      }
      staging.unmap(); staging.destroy(); staging = null;
      var errs = [];
      var p = Promise.resolve();
      var count = scopes; scopes = 0;
      for (var s = 0; s < count; s++) p = p.then(function () { return dev.popErrorScope(); }).then(function (e) { if (e) errs.push(e); });
      return p.then(function () {
        if (errs.length) throw new Error('WebGPU error: ' + errs[0].message);
        return out;
      });
    }).catch(function (e) {
      if (staging) { try { staging.destroy(); } catch (x) { } }
      return popScopes().then(function () { throw e; }, function () { throw e; });
    });
  }

  function gpuSelfTest() {
    var rnd = 12345;
    function r() { rnd = (Math.imul(rnd, 1664525) + 1013904223) >>> 0; return rnd >>> 8; }
    function frame(w, h, tie) {
      var d = new Uint8ClampedArray(w * h * 4);
      for (var i = 0; i < d.length; i++) d[i] = tie ? ((r() & 3) === 0 ? 255 : 0) : (r() & 255);
      return d;
    }
    var cases = [
      [17, 9, 11, 9, 0],
      [13, 11, 16, 15, 0],
      [9, 14, 9, 8, 1],
      [20, 20, 12, 25, 0],
      [1, 6, 4, 3, 1],
      [8, 1, 3, 4, 0],
      [1600, 2, 1598, 2, 0] // verifies >1536 global storage DP path (1080p/4K+)
    ];
    var items = cases.map(function (c) { return { data: frame(c[0], c[1], c[4]), w: c[0], h: c[1], tw: c[2], th: c[3] }; });
    return gpuRun(items, 8, 4).then(function (res) {
      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        var ref = jsApplyToSize(new Uint8ClampedArray(it.data), it.w, it.h, it.tw, it.th);
        var g = res[i];
        if (g.w !== ref.w || g.h !== ref.h || g.pixels.length !== ref.pixels.length) {
          lastGpuError = new Error('GPU self-test shape mismatch case ' + i);
          return false;
        }
        for (var k = 0; k < g.pixels.length; k++) {
          if (g.pixels[k] !== ref.pixels[k]) {
            lastGpuError = new Error('GPU self-test pixel mismatch case ' + i + ' at byte ' + k);
            return false;
          }
        }
      }
      return true;
    }, function (e) { lastGpuError = e; return false; });
  }

  function validItem(it) {
    return it && it.data && it.width >= 1 && it.height >= 1 && it.targetWidth >= 1 && it.targetHeight >= 1 &&
      it.width === (it.width | 0) && it.height === (it.height | 0) &&
      it.targetWidth === (it.targetWidth | 0) && it.targetHeight === (it.targetHeight | 0);
  }

  function applyToSizeBatch(items, opts) {
    opts = opts || {};
    var caps = detectCapabilities();
    var cfg = caps.tierConfig;
    var engine = opts.engine || 'auto';
    var total = items.length, results = new Array(total), finished = 0;
    var stats = { gpu: 0, cpu: 0 };
    var batchTemporalCtx = opts.perceptual || opts.temporal ? (opts.temporalCtx || createTemporalContext()) : null;

    function progress() { if (opts.onProgress) opts.onProgress(finished, total); }

    // Prepare items: compute optional perceptual/temporal bias and plan hybrid Stage 1
    var prepared = new Array(total);
    for (var idx = 0; idx < total; idx++) {
      var rawIt = items[idx];
      if (!validItem(rawIt)) {
        prepared[idx] = null;
        continue;
      }
      var isFlip = (rawIt.targetWidth - rawIt.width) * (rawIt.targetHeight - rawIt.height) < 0;
      var useHybrid = isFlip && opts.hybrid !== false && rawIt.width >= 24 && rawIt.height >= 24;
      var bias = rawIt.energyBias || null;
      var sal64 = rawIt.saliency64 || null;
      if (!bias && (opts.perceptual === true || (useHybrid && opts.perceptual !== false))) {
        var lum = getLum(rawIt.data, rawIt.width, rawIt.height);
        var eb = computeEnergyBias(rawIt.data, rawIt.width, rawIt.height, lum, {
          temporalCtx: batchTemporalCtx || defaultTemporalCtx,
          temporal: opts.temporal !== false,
          frameIndex: idx
        });
        bias = new Int32Array(eb.bias.subarray(0, rawIt.width * rawIt.height));
        sal64 = new Float32Array(eb.saliency64);
      }
      if (useHybrid) {
        var salForPlan = sal64 || spectralResidual64(getLum(rawIt.data, rawIt.width, rawIt.height), rawIt.width, rawIt.height);
        var mid = planHybridCarveSize(rawIt.width, rawIt.height, rawIt.targetWidth, rawIt.targetHeight, salForPlan);
        prepared[idx] = {
          orig: rawIt,
          w: rawIt.width, h: rawIt.height,
          tw: mid.midW, th: mid.midH,
          finalW: rawIt.targetWidth, finalH: rawIt.targetHeight,
          hybrid: true,
          energyBias: bias,
          saliency64: salForPlan
        };
      } else {
        prepared[idx] = {
          orig: rawIt,
          w: rawIt.width, h: rawIt.height,
          tw: rawIt.targetWidth, th: rawIt.targetHeight,
          finalW: rawIt.targetWidth, finalH: rawIt.targetHeight,
          hybrid: false,
          energyBias: bias,
          saliency64: sal64
        };
      }
    }

    function cpuOne(i) {
      var it = items[i], prep = prepared[i];
      if (prep && prep.hybrid) {
        results[i] = applyToSize(it.data, it.width, it.height, it.targetWidth, it.targetHeight, {
          energyBias: prep.energyBias,
          saliency64: prep.saliency64,
          perceptual: opts.perceptual,
          hybrid: true
        });
      } else {
        results[i] = applyToSize(it.data, it.width, it.height, it.targetWidth, it.targetHeight, {
          raw: opts.perceptual !== true,
          energyBias: prep ? prep.energyBias : null,
          perceptual: opts.perceptual
        });
      }
      stats.cpu++; finished++;
    }

    var cand = [], rest = [], pixels = 0, seams = 0;
    items.forEach(function (it, i) {
      var prep = prepared[i];
      if (it && it.targetWidth === it.width && it.targetHeight === it.height) {
        results[i] = { pixels: it.data, w: it.width, h: it.height };
        finished++;
      } else if (prep && (prep.tw - prep.w) * (prep.th - prep.h) >= 0) {
        if (prep.tw === prep.w && prep.th === prep.h && prep.hybrid) {
          rest.push(i);
        } else {
          cand.push(i);
          pixels += prep.w * prep.h;
          seams += Math.abs(prep.tw - prep.w) + Math.abs(prep.th - prep.h);
        }
      } else {
        rest.push(i);
      }
    });

    var wantGpu = engine === 'gpu' ||
      (engine === 'auto' && gpuPolicy.enabled && !gpuDisabled && cand.length >= gpuPolicy.minFrames &&
        pixels / Math.max(1, cand.length) >= gpuPolicy.minPixels && seams / Math.max(1, cand.length) >= gpuPolicy.minSeams);

    function finish() {
      var kinds = (stats.gpu ? 1 : 0) + (stats.cpu ? 1 : 0);
      results.engines = stats;
      results.engine = kinds === 2 ? 'mixed' : (stats.gpu ? 'webgpu' : 'cpu');
      return results;
    }
    function cpuAll(list) { list.forEach(cpuOne); progress(); }

    if (!wantGpu || engine === 'cpu') { cpuAll(cand.concat(rest)); return Promise.resolve(finish()); }
    rest.forEach(cpuOne);

    return initGpu().then(function (ok) {
      if (!ok || gpuDisabled) { cpuAll(cand); return finish(); }
      var defaultBudget = caps.tier === 2 ? (512 * 1024 * 1024) : (256 * 1024 * 1024);
      var budget = opts.memoryBudget || defaultBudget;
      var maxBatch = opts.maxBatch || cfg.gpuMaxBatch;
      var steps = Math.max(1, opts.stepsPerDispatch || cfg.gpuStepsPerDispatch);
      var syncEvery = Math.max(1, opts.syncEvery || 4);

      var groups = {}, chunks = [];
      cand.forEach(function (i) {
        var prep = prepared[i];
        var k = prep.w + 'x' + prep.h + '->' + (prep.tw >= prep.w ? 'g' : 's');
        (groups[k] = groups[k] || []).push(i);
      });
      Object.keys(groups).forEach(function (k) {
        var list = groups[k], pos = 0;
        while (pos < list.length) {
          var take = 0, cap = 0, maxLen = 0;
          while (pos + take < list.length && take < maxBatch) {
            var prep = prepared[list[pos + take]];
            var mw = Math.max(prep.w, prep.tw), mh = Math.max(prep.h, prep.th);
            var c2 = Math.max(cap, mw * mh), l2 = Math.max(maxLen, mw, mh);
            var n2 = take + 1;
            if (n2 * (24 * c2 + 4 * l2 + 64) > budget || n2 * 12 * c2 > gpu.maxBinding) break;
            cap = c2; maxLen = l2; take = n2;
          }
          if (take === 0) { cpuOne(list[pos]); pos++; continue; }
          chunks.push(list.slice(pos, pos + take));
          pos += take;
        }
      });

      var chain = Promise.resolve();
      chunks.forEach(function (idxs) {
        chain = chain.then(function () {
          if (gpuDisabled) { idxs.forEach(cpuOne); progress(); return; }
          var batch = idxs.map(function (i) {
            var prep = prepared[i];
            return { data: prep.orig.data, w: prep.w, h: prep.h, tw: prep.tw, th: prep.th, energyBias: prep.energyBias };
          });
          return gpuRun(batch, steps, syncEvery).then(function (res) {
            gpuFailures = 0;
            idxs.forEach(function (i, j) {
              var prep = prepared[i];
              if (prep.hybrid) {
                var midFrame = res[j];
                var postSal = spectralResidual64(getLum(midFrame.pixels, midFrame.w, midFrame.h), midFrame.w, midFrame.h);
                var warped = conformalRetarget(midFrame.pixels, midFrame.w, midFrame.h, prep.finalW, prep.finalH, postSal, opts);
                results[i] = { pixels: warped.pixels, w: warped.w, h: warped.h };
              } else {
                results[i] = res[j];
              }
              stats.gpu++; finished++;
            });
            progress();
          }, function (e) {
            gpuFail(e);
            idxs.forEach(cpuOne); progress();
          });
        });
      });
      return chain.then(finish);
    });
  }

  function calibrateGpu(width, height, seamsPerAxis, frames) {
    frames = frames || 8; seamsPerAxis = seamsPerAxis || 40;
    var items = [], i;
    for (i = 0; i < frames; i++) {
      var d = new Uint8ClampedArray(width * height * 4);
      for (var k = 0; k < d.length; k++) d[k] = (Math.imul(k + i * 7919, 2654435761) >>> 13) & 255;
      items.push({ data: d, width: width, height: height, targetWidth: width - seamsPerAxis, targetHeight: height - (seamsPerAxis >> 1) });
    }
    var now = (typeof performance !== 'undefined' && performance.now) ? function () { return performance.now(); } : Date.now;
    return initGpu().then(function (ok) {
      if (!ok) return { useGpu: false, reason: String(lastGpuError && lastGpuError.message || 'gpu unavailable') };
      var t0 = now(), cpu = items.map(function (it) { return applyToSize(new Uint8ClampedArray(it.data), it.width, it.height, it.targetWidth, it.targetHeight, { raw: true }); });
      var cpuMs = now() - t0;
      return applyToSizeBatch(items.slice(0, 1), { engine: 'gpu', perceptual: false }).then(function () {
        var t1 = now();
        return applyToSizeBatch(items, { engine: 'gpu', perceptual: false }).then(function (res) {
          var gpuMs = now() - t1, same = res.engine === 'webgpu';
          for (var q = 0; q < frames && same; q++) {
            if (res[q].w !== cpu[q].w || res[q].h !== cpu[q].h) { same = false; break; }
            for (var p = 0; p < res[q].pixels.length; p++) if (res[q].pixels[p] !== cpu[q].pixels[p]) { same = false; break; }
          }
          var speedup = cpuMs / gpuMs;
          if (!same) gpuDisabled = true;
          gpuPolicy.enabled = same && speedup >= 1.2;
          return { cpuMs: cpuMs, gpuMs: gpuMs, speedup: speedup, identical: same, useGpu: gpuPolicy.enabled, frames: frames };
        });
      });
    });
  }

  root.LRSeamCarving = {
    version: '2.0.0',
    detectCapabilities: detectCapabilities,
    detectCapabilitiesAsync: detectCapabilitiesAsync,
    getTier: getTier,
    setTier: setTier,
    spectralResidual64: spectralResidual64,
    computeEnergyBias: computeEnergyBias,
    createTemporalContext: createTemporalContext,
    resetTemporalContext: resetTemporalContext,
    conformalRetarget: conformalRetarget,
    AudioVisualDynamics: AudioVisualDynamics,
    createAudioVisualDynamics: createAudioVisualDynamics,
    getLum: getLum,
    findSeamV: findSeamV,
    findSeamH: findSeamH,
    removeSeamV: removeSeamV,
    removeSeamH: removeSeamH,
    insertSeamV: insertSeamV,
    insertSeamH: insertSeamH,
    applyToSize: applyToSize,
    seamCarve: seamCarve,
    applyToSizeBatch: applyToSizeBatch,
    initGpu: initGpu,
    calibrateGpu: calibrateGpu,
    shapeAudioEnvelope: shapeAudioEnvelope,
    gpuPolicy: gpuPolicy,
    jsApplyToSize: jsApplyToSize,
    jsApplyToSizeRef: jsApplyToSizeRef,
    ready: readyPromise,
    setEngine: function (name) { wasmDisabled = (name === 'js'); return engineName(); },
    resetWasm: function () { if (wasm) wasm = makeInstance(wasm.name, wasm.module); }
  };
  Object.defineProperty(root.LRSeamCarving, 'engine', { get: engineName, enumerable: true });
  Object.defineProperty(root.LRSeamCarving, 'gpuEngine', { get: gpuEngineName, enumerable: true });
  Object.defineProperty(root.LRSeamCarving, 'lastGpuError', { get: function () { return lastGpuError; }, enumerable: true });
  Object.defineProperty(root.LRSeamCarving, 'lastWasmError', { get: function () { return lastWasmError; }, enumerable: true });
}(typeof self !== 'undefined' ? self : window));
