/**
 * AUDIO PROCESSOR v2.0.0 - ADAPTIVE LIQUID PITCH SHIFTER & MULTIBAND ANALYZER
 *
 * v2 Upgrades:
 *  1. Real Stereo-Linked RMS Envelope Follower (fast attack, smooth release) replacing
 *     instantaneous `Math.abs(inputData[i])` to eliminate metallic audio-rate FM distortion.
 *  2. Tier 0 / Low-Latency Path: Click-free Dual-Tap Granular Synthesis with constant-sum
 *     Hann windowing (wA + wB == 1) and 4-point Cubic Hermite interpolation.
 *  3. Tier 1/2 Spectral Pro Pipeline (Stereo L/R phase-preserving):
 *     - Streaming HPSS (Harmonic-Percussive Source Separation) so transients stay sharp.
 *     - Complex Phase Vocoder (Signalsmith/RTPGHI-style peak-locked complex phase
 *       prediction) + inter-channel L/R IPD/ILD stereo preservation.
 *     - Formant preservation via iterative True Envelope cepstral liftering.
 *  4. Multiband Video Audio Extractor (`analyzeAudioForVideo`): returns per-frame
 *     normalized `{ sub, mids, flux, centroid, rms }`.
 *  5. Fast `bufferToWav` with linear `Int16Array` indexing and TPDF dithering.
 */
(function (root) {
  'use strict';

  // ---- Adaptive Device Tier Detection ----
  function detectAudioTier() {
    if (root && root.LRSeamCarving && typeof root.LRSeamCarving.detectCapabilities === 'function') {
      return root.LRSeamCarving.detectCapabilities().tier;
    }
    var nav = (typeof navigator !== 'undefined') ? navigator : null;
    var cores = (nav && typeof nav.hardwareConcurrency === 'number' && nav.hardwareConcurrency > 0) ? nav.hardwareConcurrency : 4;
    var mem = (nav && typeof nav.deviceMemory === 'number' && nav.deviceMemory > 0) ? nav.deviceMemory : null;
    var ua = (nav && typeof nav.userAgent === 'string') ? nav.userAgent : '';
    var isMobile = /Android|iPhone|iPad|iPod|Mobile|Tablet/i.test(ua);
    if ((isMobile && (cores <= 4 || (mem !== null && mem <= 3))) || cores <= 2) return 0;
    if (!isMobile && cores >= 8 && (mem === null || mem >= 8)) return 2;
    return 1;
  }

  // ---- Safe AudioBuffer Output Factory (Main Thread & Web Worker Compatible) ----
  function createOutputAudioBuffer(numChannels, length, sampleRate, ctx) {
    if (ctx && typeof ctx.createBuffer === 'function') {
      return ctx.createBuffer(numChannels, length, sampleRate);
    }
    if (typeof AudioBuffer !== 'undefined') {
      try {
        return new AudioBuffer({ numberOfChannels: numChannels, length: length, sampleRate: sampleRate });
      } catch (e) { /* fall through */ }
    }
    if (typeof OfflineAudioContext !== 'undefined') {
      try {
        var offline = new OfflineAudioContext(numChannels, Math.max(1, length), sampleRate);
        return offline.createBuffer(numChannels, length, sampleRate);
      } catch (e2) { /* fall through */ }
    }
    var chans = new Array(numChannels);
    for (var c = 0; c < numChannels; c++) chans[c] = new Float32Array(length);
    return {
      numberOfChannels: numChannels,
      length: length,
      sampleRate: sampleRate,
      duration: length / sampleRate,
      getChannelData: function (ch) { return chans[ch]; },
      copyFromChannel: function (dest, ch, startInChannel) {
        var s = startInChannel || 0;
        dest.set(chans[ch].subarray(s, s + dest.length));
      },
      copyToChannel: function (src, ch, startInChannel) {
        chans[ch].set(src, startInChannel || 0);
      }
    };
  }

  // ---- Cached Radix-2 Cooley-Tukey FFT ----
  var fftPlanCache = Object.create(null);

  function getFftPlan(size) {
    if (fftPlanCache[size]) return fftPlanCache[size];
    var bits = Math.round(Math.log(size) / Math.LN2);
    var bitRev = new Uint32Array(size);
    for (var i = 0; i < size; i++) {
      var x = i, rev = 0;
      for (var b = 0; b < bits; b++) {
        rev = (rev << 1) | (x & 1);
        x >>>= 1;
      }
      bitRev[i] = rev;
    }
    var half = size >> 1;
    var cosT = new Float64Array(half);
    var sinT = new Float64Array(half);
    for (var k = 0; k < half; k++) {
      var a = (2 * Math.PI * k) / size;
      cosT[k] = Math.cos(a);
      sinT[k] = Math.sin(a);
    }
    var plan = { size: size, bitRev: bitRev, cosT: cosT, sinT: sinT };
    fftPlanCache[size] = plan;
    return plan;
  }

  function fftTransform(re, im, size, inverse) {
    var plan = getFftPlan(size);
    var bitRev = plan.bitRev, cosT = plan.cosT, sinT = plan.sinT;
    var i, j, tmp;
    for (i = 0; i < size; i++) {
      j = bitRev[i];
      if (i < j) {
        tmp = re[i]; re[i] = re[j]; re[j] = tmp;
        tmp = im[i]; im[i] = im[j]; im[j] = tmp;
      }
    }
    var dir = inverse ? 1 : -1;
    for (var len = 2; len <= size; len <<= 1) {
      var half = len >> 1;
      var step = size / len;
      for (var start = 0; start < size; start += len) {
        for (var k = 0; k < half; k++) {
          var tIdx = k * step;
          var wr = cosT[tIdx];
          var wi = dir * sinT[tIdx];
          var a = start + k;
          var b = a + half;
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
      var invN = 1 / size;
      for (i = 0; i < size; i++) { re[i] *= invN; im[i] *= invN; }
    }
  }

  // ---- 1. Real Stereo-Linked RMS Envelope Follower ----
  function computeRmsEnvelope(channels, numChannels, length, sampleRate, attackMs, releaseMs) {
    var env = new Float32Array(length);
    var atkSec = Math.max(0.0005, (attackMs || 6.0) * 0.001);
    var relSec = Math.max(0.005, (releaseMs || 85.0) * 0.001);
    var alphaAtk = 1.0 - Math.exp(-1.0 / (sampleRate * atkSec));
    var alphaRel = 1.0 - Math.exp(-1.0 / (sampleRate * relSec));
    var invCh = 1.0 / Math.max(1, numChannels);
    var envSq = 0.0;

    for (var i = 0; i < length; i++) {
      var sq = 0.0;
      for (var c = 0; c < numChannels; c++) {
        var s = channels[c][i];
        sq += s * s;
      }
      sq *= invCh;
      var alpha = sq > envSq ? alphaAtk : alphaRel;
      envSq += alpha * (sq - envSq);
      env[i] = Math.sqrt(envSq);
    }
    return env;
  }

  function clampPitch(p) {
    if (!isFinite(p)) return 1.0;
    return p < 0.25 ? 0.25 : (p > 3.0 ? 3.0 : p);
  }

  // ---- 2. Tier 0: Click-Free Dual-Tap Granular Synthesis + Hann Window + 4-pt Cubic Hermite ----
  function hermite4(buf, mask, pos) {
    var i0 = Math.floor(pos);
    var t = pos - i0;
    var ym1 = buf[(i0 - 1) & mask];
    var y0 = buf[i0 & mask];
    var y1 = buf[(i0 + 1) & mask];
    var y2 = buf[(i0 + 2) & mask];
    var c0 = y0;
    var c1 = 0.5 * (y1 - ym1);
    var c2 = ym1 - 2.5 * y0 + 2.0 * y1 - 0.5 * y2;
    var c3 = 0.5 * (y2 - ym1) + 1.5 * (y0 - y1);
    return ((c3 * t + c2) * t + c1) * t + c0;
  }

  function processGranularDualTap(inChannels, outChannels, numChannels, length, sampleRate, env, strength, grainMs) {
    var W = Math.max(64, Math.round(sampleRate * ((grainMs || 46) * 0.001)));
    var bufSize = 1;
    while (bufSize < W * 4) bufSize <<= 1;
    var mask = bufSize - 1;
    var baseDelay = 4.0;
    var twoPi = 2.0 * Math.PI;

    var delayBufs = new Array(numChannels);
    for (var c = 0; c < numChannels; c++) delayBufs[c] = new Float32Array(bufSize);

    var writePos = 0;
    var phase = 0.0;

    for (var i = 0; i < length; i++) {
      var pitch = clampPitch(1.0 + env[i] * strength);
      var dPhase = (1.0 - pitch) / W;

      var phaseB = phase + 0.5;
      if (phaseB >= 1.0) phaseB -= 1.0;

      var delayA = baseDelay + phase * W;
      var delayB = baseDelay + phaseB * W;

      // Constant-sum Hann windows: wA + wB === 1.0 identically, and 0 at wrap discontinuity
      var wA = 0.5 * (1.0 - Math.cos(twoPi * phase));
      var wB = 1.0 - wA;

      var rPosA = writePos - delayA;
      var rPosB = writePos - delayB;

      for (var ch = 0; ch < numChannels; ch++) {
        var dBuf = delayBufs[ch];
        dBuf[writePos & mask] = inChannels[ch][i];
        var sA = hermite4(dBuf, mask, rPosA);
        var sB = hermite4(dBuf, mask, rPosB);
        outChannels[ch][i] = wA * sA + wB * sB;
      }

      writePos++;
      phase += dPhase;
      phase -= Math.floor(phase);
    }
  }

  // ---- 3. Tier 1/2: Streaming HPSS + Complex Phase Vocoder + True Envelope Formant Preservation ----
  function medianOfScratch(arr, len) {
    // Fast insertion sort for small odd median windows (len <= 17)
    for (var i = 1; i < len; i++) {
      var v = arr[i];
      var j = i - 1;
      while (j >= 0 && arr[j] > v) { arr[j + 1] = arr[j]; j--; }
      arr[j + 1] = v;
    }
    return arr[len >> 1];
  }

  function computeTrueEnvelope(logMag, bins, cepN, cepOrder, iters, reBuf, imBuf, envOut) {
    var halfCep = cepN >> 1;
    var scale = (bins - 1) / halfCep;
    var k, n;

    // Max-pool downsample spectrum into cepstral envelope grid [0..halfCep]
    for (k = 0; k <= halfCep; k++) {
      var b0 = Math.floor(k * scale);
      var b1 = Math.min(bins - 1, Math.max(b0, Math.floor((k + 1) * scale)));
      var m = logMag[b0];
      for (var b = b0 + 1; b <= b1; b++) if (logMag[b] > m) m = logMag[b];
      envOut[k] = m;
    }

    // Initialize symmetric real spectrum
    for (k = 0; k <= halfCep; k++) reBuf[k] = envOut[k];
    for (k = 1; k < halfCep; k++) reBuf[cepN - k] = envOut[k];
    imBuf.fill(0);

    var taperStart = Math.max(2, Math.floor(cepOrder * 0.65));

    for (var it = 0; it <= iters; it++) {
      fftTransform(reBuf, imBuf, cepN, true); // real cepstrum

      // Lifter symmetric low quefrencies with raised-cosine taper
      for (n = cepOrder; n <= cepN - cepOrder; n++) reBuf[n] = 0;
      for (n = taperStart; n < cepOrder; n++) {
        var w = 0.5 * (1.0 + Math.cos(Math.PI * (n - taperStart) / Math.max(1, cepOrder - taperStart)));
        reBuf[n] *= w;
        reBuf[cepN - n] *= w;
      }
      imBuf.fill(0);

      fftTransform(reBuf, imBuf, cepN, false); // smoothed log envelope

      if (it < iters) {
        for (k = 0; k <= halfCep; k++) {
          var v = Math.max(envOut[k], reBuf[k]);
          reBuf[k] = v;
          if (k > 0 && k < halfCep) reBuf[cepN - k] = v;
        }
        imBuf.fill(0);
      }
    }

    for (k = 0; k <= halfCep; k++) envOut[k] = reBuf[k];
  }

  function processSpectralPro(inChannels, outChannels, numChannels, length, sampleRate, env, strength, tier, opts) {
    var fftSize = opts.fftSize || (tier >= 2 ? 2048 : 1024);
    var hopSize = opts.hopSize || (fftSize >> 2);
    var bins = (fftSize >> 1) + 1;
    var hpssLenH = tier >= 2 ? 15 : 9;
    var hpssLenP = tier >= 2 ? 15 : 9;
    var halfH = hpssLenH >> 1;
    var halfP = hpssLenP >> 1;
    var cepN = 512;
    var halfCep = cepN >> 1;
    var cepOrder = Math.max(10, Math.min(36, Math.round(sampleRate / 2800)));
    var teIters = tier >= 2 ? 4 : 2;
    var preserveFormants = opts.formantPreserve !== false;
    var useHpss = opts.hpss !== false;

    // Periodic Hann window
    var win = new Float64Array(fftSize);
    for (var n = 0; n < fftSize; n++) {
      win[n] = 0.5 * (1.0 - Math.cos((2.0 * Math.PI * n) / fftSize));
    }

    // Padding so all samples have full 4x STFT overlap coverage
    var padPre = fftSize - hopSize;
    var numFrames = Math.ceil((length + padPre) / hopSize) + 1;
    var outAccum = new Array(numChannels);
    for (var c = 0; c < numChannels; c++) outAccum[c] = new Float64Array(length + fftSize * 2);
    var colaNorm = new Float64Array(length + fftSize * 2);

    // Streaming HPSS ring buffer of STFT frames
    var ringMag = new Array(hpssLenH);
    var ringReC = new Array(hpssLenH);
    var ringImC = new Array(hpssLenH);
    var ringAlphaLRe = numChannels >= 2 ? new Array(hpssLenH) : null;
    var ringAlphaLIm = numChannels >= 2 ? new Array(hpssLenH) : null;
    var ringAlphaRRe = numChannels >= 2 ? new Array(hpssLenH) : null;
    var ringAlphaRIm = numChannels >= 2 ? new Array(hpssLenH) : null;
    var ringPitch = new Float64Array(hpssLenH);

    for (var r = 0; r < hpssLenH; r++) {
      ringMag[r] = new Float32Array(bins);
      ringReC[r] = new Float32Array(bins);
      ringImC[r] = new Float32Array(bins);
      ringPitch[r] = 1.0;
      if (numChannels >= 2) {
        ringAlphaLRe[r] = new Float32Array(bins);
        ringAlphaLIm[r] = new Float32Array(bins);
        ringAlphaRRe[r] = new Float32Array(bins);
        ringAlphaRIm[r] = new Float32Array(bins);
      }
    }

    // Extra channels > 2 processed independently or via L/R fallback
    var extraChannels = numChannels > 2;
    if (extraChannels) {
      // Process extra surround/aux channels with clean Dual-Tap Granular while L/R get full Spectral Pro
      var extraIn = inChannels.slice(2), extraOut = outChannels.slice(2);
      processGranularDualTap(extraIn, extraOut, numChannels - 2, length, sampleRate, env, strength, 46);
    }
    var specChans = Math.min(2, numChannels);

    // Working buffers for FFT, Phase Vocoder & True Envelope
    var fftReL = new Float64Array(fftSize), fftImL = new Float64Array(fftSize);
    var fftReR = new Float64Array(fftSize), fftImR = new Float64Array(fftSize);
    var prevAnRe = new Float64Array(bins), prevAnIm = new Float64Array(bins);
    var instFreq = new Float64Array(bins);
    var magH = new Float64Array(bins), magP = new Float64Array(bins);
    var logMagH = new Float64Array(bins);
    var isPeak = new Uint8Array(bins);
    var nearestPeak = new Int32Array(bins);
    var synthPeakPhaseRe = new Float64Array(bins), synthPeakPhaseIm = new Float64Array(bins);
    var prevSynthRe = new Float64Array(bins), prevSynthIm = new Float64Array(bins);
    var prevSynthMag = new Float64Array(bins);
    for (var b0 = 0; b0 < bins; b0++) { synthPeakPhaseRe[b0] = 1.0; prevSynthRe[b0] = 1.0; }

    var outReC = new Float64Array(bins), outImC = new Float64Array(bins);
    var medScratch = new Float64Array(Math.max(hpssLenH, hpssLenP));
    var cepRe = new Float64Array(cepN), cepIm = new Float64Array(cepN), trueEnv = new Float64Array(halfCep + 1);
    var prevTotalP = 0;

    var omegaStep = (2.0 * Math.PI) / fftSize;
    var twoPi = 2.0 * Math.PI;
    var totalSteps = numFrames + halfH;

    for (var step = 0; step < totalSteps; step++) {
      // 1) Analyze incoming frame `step` into ring buffer slot
      if (step < numFrames) {
        var slot = step % hpssLenH;
        var frameStart = step * hopSize - padPre;
        var centerIdx = Math.max(0, Math.min(length - 1, frameStart + (fftSize >> 1)));
        ringPitch[slot] = clampPitch(1.0 + env[centerIdx] * strength);

        for (var i = 0; i < fftSize; i++) {
          var sIdx = frameStart + i;
          var wv = win[i];
          if (sIdx >= 0 && sIdx < length) {
            fftReL[i] = inChannels[0][sIdx] * wv;
            if (specChans === 2) fftReR[i] = inChannels[1][sIdx] * wv;
          } else {
            fftReL[i] = 0;
            if (specChans === 2) fftReR[i] = 0;
          }
          fftImL[i] = 0;
          if (specChans === 2) fftImR[i] = 0;
        }
        fftTransform(fftReL, fftImL, fftSize, false);
        if (specChans === 2) fftTransform(fftReR, fftImR, fftSize, false);

        var rMag = ringMag[slot], rRe = ringReC[slot], rIm = ringImC[slot];
        if (specChans === 1) {
          for (var k = 0; k < bins; k++) {
            var sign = (k & 1) ? -1.0 : 1.0; // centered window zero-phase convention
            var re = fftReL[k] * sign, im = fftImL[k] * sign;
            rRe[k] = re; rIm[k] = im;
            rMag[k] = Math.sqrt(re * re + im * im);
          }
        } else {
          var aLRe = ringAlphaLRe[slot], aLIm = ringAlphaLIm[slot];
          var aRRe = ringAlphaRRe[slot], aRIm = ringAlphaRIm[slot];
          for (var ks = 0; ks < bins; ks++) {
            var sgn = (ks & 1) ? -1.0 : 1.0;
            var reL = fftReL[ks] * sgn, imL = fftImL[ks] * sgn;
            var reR = fftReR[ks] * sgn, imR = fftImR[ks] * sgn;
            var magL = Math.sqrt(reL * reL + imL * imL);
            var magR = Math.sqrt(reR * reR + imR * imR);

            // Carrier = L + R, falling back to dominant channel if anti-phase
            var reC = reL + reR, imC = imL + imR;
            var magC2 = reC * reC + imC * imC;
            if (magC2 < 0.04 * (magL + magR) * (magL + magR)) {
              if (magL >= magR) { reC = reL; imC = imL; }
              else { reC = reR; imC = imR; }
              magC2 = reC * reC + imC * imC;
            }
            rRe[ks] = reC; rIm[ks] = imC;
            rMag[ks] = Math.sqrt(magC2);
            var invC2 = 1.0 / (magC2 + 1e-24);
            // Complex ratios alphaL = X_L / C, alphaR = X_R / C preserve exact IPD & ILD
            aLRe[ks] = (reL * reC + imL * imC) * invC2;
            aLIm[ks] = (imL * reC - reL * imC) * invC2;
            aRRe[ks] = (reR * reC + imR * imC) * invC2;
            aRIm[ks] = (imR * reC - reR * imC) * invC2;
          }
        }
      }

      // 2) Synthesize delayed center frame `outFrameIdx = step - halfH`
      var outFrameIdx = step - halfH;
      if (outFrameIdx < 0 || outFrameIdx >= numFrames) continue;

      var cSlot = outFrameIdx % hpssLenH;
      var curMag = ringMag[cSlot];
      var curRe = ringReC[cSlot];
      var curIm = ringImC[cSlot];
      var pitch = ringPitch[cSlot];

      // HPSS Wiener separation (using valid temporal neighbor frames)
      var totalP = 0;
      if (useHpss) {
        var availLo = Math.max(0, outFrameIdx - halfH);
        var availHi = Math.min(numFrames - 1, outFrameIdx + halfH);
        for (var kH = 0; kH < bins; kH++) {
          var mCount = 0;
          for (var tf = availLo; tf <= availHi; tf++) {
            medScratch[mCount++] = ringMag[tf % hpssLenH][kH];
          }
          var hEst = medianOfScratch(medScratch, mCount);

          var fLo = Math.max(0, kH - halfP), fHi = Math.min(bins - 1, kH + halfP);
          var fCount = 0;
          for (var fb = fLo; fb <= fHi; fb++) medScratch[fCount++] = curMag[fb];
          var pEst = medianOfScratch(medScratch, fCount);

          var h2 = hEst * hEst, p2 = pEst * pEst;
          var maskH = h2 / (h2 + p2 + 1e-24);
          magH[kH] = curMag[kH] * maskH;
          magP[kH] = curMag[kH] * (1.0 - maskH);
          totalP += magP[kH];
        }
      } else {
        for (var kNo = 0; kNo < bins; kNo++) { magH[kNo] = curMag[kNo]; magP[kNo] = 0; }
      }

      var isTransient = totalP > prevTotalP * 1.45 && totalP > 1e-3;
      prevTotalP = prevTotalP * 0.6 + totalP * 0.4;

      // Instantaneous frequency via complex phase difference (horizontal RTPGHI/PV step)
      for (var kf = 0; kf < bins; kf++) {
        var dotR = curRe[kf] * prevAnRe[kf] + curIm[kf] * prevAnIm[kf];
        var dotI = curIm[kf] * prevAnRe[kf] - curRe[kf] * prevAnIm[kf];
        var dPhi = Math.atan2(dotI, dotR);
        var expected = omegaStep * kf * hopSize;
        var dev = dPhi - expected;
        dev = dev - twoPi * Math.round(dev / twoPi);
        instFreq[kf] = expected + dev;
        prevAnRe[kf] = curRe[kf];
        prevAnIm[kf] = curIm[kf];
      }

      // True Envelope cepstral estimation on harmonic spectrum
      if (preserveFormants) {
        for (var kt = 0; kt < bins; kt++) logMagH[kt] = Math.log(magH[kt] + 1e-6);
        computeTrueEnvelope(logMagH, bins, cepN, cepOrder, teIters, cepRe, cepIm, trueEnv);
      }

      // Spectral peak detection & nearest-peak assignment (Identity Phase Locking)
      isPeak.fill(0);
      var lastPeak = 1;
      for (var kp = 1; kp < bins - 1; kp++) {
        if (magH[kp] >= magH[kp - 1] && magH[kp] > magH[kp + 1] && magH[kp] > 1e-9) {
          isPeak[kp] = 1;
          lastPeak = kp;
        }
        nearestPeak[kp] = lastPeak;
      }
      nearestPeak[0] = 0;
      nearestPeak[bins - 1] = lastPeak;
      var nextPeak = lastPeak;
      for (var kBack = bins - 2; kBack >= 1; kBack--) {
        if (isPeak[kBack]) nextPeak = kBack;
        else if (nextPeak - kBack < kBack - nearestPeak[kBack]) nearestPeak[kBack] = nextPeak;
      }

      // Advance shifted peak synthesis phases smoothly across bin sweeps
      var cepScale = halfCep / (bins - 1);
      function queryEnv(binF) {
        var p = binF * cepScale;
        if (p <= 0) return trueEnv[0];
        if (p >= halfCep) return trueEnv[halfCep];
        var i0 = p | 0;
        return trueEnv[i0] + (trueEnv[i0 + 1] - trueEnv[i0]) * (p - i0);
      }

      outReC.fill(0);
      outImC.fill(0);

      for (var kOut = 0; kOut < bins; kOut++) {
        var kInF = kOut / pitch;
        if (kInF >= bins - 1) continue;

        var ki0 = Math.floor(kInF);
        var kFrac = kInF - ki0;
        var mH = magH[ki0] + (magH[ki0 + 1] - magH[ki0]) * kFrac;
        var mP = magP[ki0] + (magP[ki0 + 1] - magP[ki0]) * kFrac;

        // Formant preservation gain
        var fGain = 1.0;
        if (preserveFormants) {
          var diffE = queryEnv(kOut) - queryEnv(kInF);
          if (diffE > 1.35) diffE = 1.35;
          else if (diffE < -1.35) diffE = -1.35;
          fGain = Math.exp(diffE);
        }

        var kiRound = Math.min(bins - 1, Math.round(kInF));
        var pIn = nearestPeak[kiRound];
        var pOut = Math.min(bins - 1, Math.max(0, Math.round(pIn * pitch)));

        // Advance peak phase from strongest neighboring synthesis bin in previous frame
        if (kOut === pOut || outFrameIdx === 0 || isTransient) {
          var bestPrev = pOut;
          var bestMag = prevSynthMag[pOut];
          if (pOut > 0 && prevSynthMag[pOut - 1] > bestMag) { bestMag = prevSynthMag[pOut - 1]; bestPrev = pOut - 1; }
          if (pOut < bins - 1 && prevSynthMag[pOut + 1] > bestMag) { bestPrev = pOut + 1; }

          var dTheta = (instFreq[pIn] * pitch);
          if (isTransient || outFrameIdx === 0) {
            var aMag = curMag[pIn] + 1e-24;
            synthPeakPhaseRe[pOut] = curRe[pIn] / aMag;
            synthPeakPhaseIm[pOut] = curIm[pIn] / aMag;
          } else {
            var cD = Math.cos(dTheta), sD = Math.sin(dTheta);
            var pR = prevSynthRe[bestPrev], pI = prevSynthIm[bestPrev];
            var nR = pR * cD - pI * sD;
            var nI = pR * sD + pI * cD;
            var normP = 1.0 / (Math.sqrt(nR * nR + nI * nI) + 1e-24);
            synthPeakPhaseRe[pOut] = nR * normP;
            synthPeakPhaseIm[pOut] = nI * normP;
          }
        }

        // Complex phase locking relative to peak `pIn`
        var pkRe = curRe[pIn], pkIm = curIm[pIn];
        var curBinRe = curRe[kiRound], curBinIm = curIm[kiRound];
        // Unit phasor of (X[kiRound] * conj(X[pIn]))
        var relRe = curBinRe * pkRe + curBinIm * pkIm;
        var relIm = curBinIm * pkRe - curBinRe * pkIm;
        var relMag = Math.sqrt(relRe * relRe + relIm * relIm);
        var uRelRe = relMag > 1e-24 ? relRe / relMag : 1.0;
        var uRelIm = relMag > 1e-24 ? relIm / relMag : 0.0;

        var spRe = synthPeakPhaseRe[pOut], spIm = synthPeakPhaseIm[pOut];
        var hUnitRe = spRe * uRelRe - spIm * uRelIm;
        var hUnitIm = spRe * uRelIm + spIm * uRelRe;

        var hAmp = mH * fGain;
        var outBinRe = hAmp * hUnitRe;
        var outBinIm = hAmp * hUnitIm;

        // Percussive / transient component: preserve crisp phase without smearing
        if (mP > 1e-12) {
          var pBinMag = curMag[kiRound] + 1e-24;
          var pUnitRe = curBinRe / pBinMag;
          var pUnitIm = curBinIm / pBinMag;
          // Blend percussive energy cleanly with mild formant matching
          var pAmp = mP * Math.sqrt(fGain);
          outBinRe += pAmp * pUnitRe;
          outBinIm += pAmp * pUnitIm;
        }

        outReC[kOut] = outBinRe;
        outImC[kOut] = outBinIm;
      }

      // Save synthesis phases for continuous bin tracking next frame
      for (var ks2 = 0; ks2 < bins; ks2++) {
        var sr = outReC[ks2], si = outImC[ks2];
        var sm = Math.sqrt(sr * sr + si * si);
        prevSynthMag[ks2] = sm;
        if (sm > 1e-24) {
          prevSynthRe[ks2] = sr / sm;
          prevSynthIm[ks2] = si / sm;
        }
      }

      // Reconstruct stereo L/R channels preserving exact IPD/ILD, undo (-1)^k, IFFT & OLA
      var outStart = outFrameIdx * hopSize - padPre;
      if (specChans === 1) {
        for (var k1 = 0; k1 < bins; k1++) {
          var sg1 = (k1 & 1) ? -1.0 : 1.0;
          var re1 = outReC[k1] * sg1, im1 = outImC[k1] * sg1;
          fftReL[k1] = re1; fftImL[k1] = im1;
          if (k1 > 0 && k1 < bins - 1) {
            fftReL[fftSize - k1] = re1;
            fftImL[fftSize - k1] = -im1;
          }
        }
        fftTransform(fftReL, fftImL, fftSize, true);
        var acc0 = outAccum[0];
        for (var n1 = 0; n1 < fftSize; n1++) {
          var oPos1 = outStart + n1;
          if (oPos1 >= 0 && oPos1 < length) {
            var w1 = win[n1];
            acc0[oPos1] += fftReL[n1] * w1;
            colaNorm[oPos1] += w1 * w1;
          }
        }
      } else {
        var alRe = ringAlphaLRe[cSlot], alIm = ringAlphaLIm[cSlot];
        var arRe = ringAlphaRRe[cSlot], arIm = ringAlphaRIm[cSlot];
        for (var k2 = 0; k2 < bins; k2++) {
          var sg2 = (k2 & 1) ? -1.0 : 1.0;
          var kSrc = Math.min(bins - 1, Math.round(k2 / pitch));
          var cR = outReC[k2], cI = outImC[k2];
          var lR = (cR * alRe[kSrc] - cI * alIm[kSrc]) * sg2;
          var lI = (cR * alIm[kSrc] + cI * alRe[kSrc]) * sg2;
          var rR = (cR * arRe[kSrc] - cI * arIm[kSrc]) * sg2;
          var rI = (cR * arIm[kSrc] + cI * arRe[kSrc]) * sg2;

          fftReL[k2] = lR; fftImL[k2] = lI;
          fftReR[k2] = rR; fftImR[k2] = rI;
          if (k2 > 0 && k2 < bins - 1) {
            fftReL[fftSize - k2] = lR; fftImL[fftSize - k2] = -lI;
            fftReR[fftSize - k2] = rR; fftImR[fftSize - k2] = -rI;
          }
        }
        fftTransform(fftReL, fftImL, fftSize, true);
        fftTransform(fftReR, fftImR, fftSize, true);
        var accL = outAccum[0], accR = outAccum[1];
        for (var n2 = 0; n2 < fftSize; n2++) {
          var oPos2 = outStart + n2;
          if (oPos2 >= 0 && oPos2 < length) {
            var w2 = win[n2];
            accL[oPos2] += fftReL[n2] * w2;
            accR[oPos2] += fftReR[n2] * w2;
            colaNorm[oPos2] += w2 * w2;
          }
        }
      }
    }

    // Normalize by COLA window sum and copy to output buffer
    for (var chOut = 0; chOut < specChans; chOut++) {
      var dst = outChannels[chOut];
      var srcAcc = outAccum[chOut];
      for (var sOut = 0; sOut < length; sOut++) {
        var norm = colaNorm[sOut];
        var v = norm > 1e-8 ? (srcAcc[sOut] / norm) : 0.0;
        dst[sOut] = v > 1.0 ? 1.0 : (v < -1.0 ? -1.0 : v);
      }
    }
  }

  // ---- Main Public Pitch Shift API (v1 compatible + v2 options) ----
  async function applyLiquidPitchShift(buffer, ctx, strength, opts) {
    opts = opts || {};
    var str = (typeof strength === 'number' && isFinite(strength)) ? strength : 0.5;
    var numChannels = buffer.numberOfChannels;
    var length = buffer.length;
    var sampleRate = buffer.sampleRate;

    var outputBuffer = createOutputAudioBuffer(numChannels, length, sampleRate, ctx);
    if (length === 0 || numChannels === 0) return outputBuffer;

    var inChannels = new Array(numChannels);
    var outChannels = new Array(numChannels);
    for (var c = 0; c < numChannels; c++) {
      inChannels[c] = buffer.getChannelData(c);
      outChannels[c] = outputBuffer.getChannelData(c);
    }

    if (Math.abs(str) < 1e-6) {
      for (var ch = 0; ch < numChannels; ch++) outChannels[ch].set(inChannels[ch]);
      return outputBuffer;
    }

    // Real Stereo-Linked RMS Envelope Follower
    var env = computeRmsEnvelope(
      inChannels,
      numChannels,
      length,
      sampleRate,
      opts.attackMs || 6.0,
      opts.releaseMs || 85.0
    );

    var tier = typeof opts.tier === 'number' ? opts.tier : detectAudioTier();
    var minSpectralLen = tier >= 2 ? 2048 : 1024;

    if (tier === 0 || opts.mode === 'granular' || opts.lowLatency === true || length < minSpectralLen) {
      processGranularDualTap(inChannels, outChannels, numChannels, length, sampleRate, env, str, opts.grainMs || 46);
    } else {
      processSpectralPro(inChannels, outChannels, numChannels, length, sampleRate, env, str, tier, opts);
    }

    return outputBuffer;
  }

  // ---- 4. Multiband Audio Extractor for Video ----
  function normalizeFeaturePercentile(arr, gamma) {
    var n = arr.length;
    var out = new Float32Array(n);
    if (n === 0) return out;

    var max = 0;
    for (var i = 0; i < n; i++) if (arr[i] > max) max = arr[i];
    if (!(max > 1e-12)) return out;

    if (n <= 3) {
      var invM = 1.0 / max;
      for (var s = 0; s < n; s++) out[s] = Math.pow(Math.max(0, arr[s] * invM), gamma);
      return out;
    }

    var sorted = new Float32Array(arr);
    sorted.sort();
    var floor = sorted[Math.floor((n - 1) * 0.08)];
    var ceil = sorted[Math.floor((n - 1) * 0.94)];
    if (!(ceil > floor + 1e-9)) {
      var inv = 1.0 / max;
      for (var k = 0; k < n; k++) out[k] = arr[k] > 0 ? Math.min(1, Math.pow(arr[k] * inv, gamma)) : 0;
      return out;
    }
    var span = ceil - floor;
    for (var j = 0; j < n; j++) {
      var norm = (arr[j] - floor) / span;
      if (norm <= 0) {
        out[j] = 0;
      } else {
        // Soft-knee above 94th percentile so rare peaks hit 1.0 without squashing normal frames
        var compressed = norm <= 1.0 ? norm : (1.0 + Math.tanh((norm - 1.0) * 1.2) * 0.15);
        var val = Math.pow(Math.min(1.0, compressed / 1.15), gamma);
        out[j] = val > 1.0 ? 1.0 : val;
      }
    }
    return out;
  }

  function analyzeAudioForVideo(bufferOrPcm, sampleRate, totalFrames) {
    var nFrames = Math.max(0, totalFrames | 0);
    if (nFrames === 0 || !bufferOrPcm) return [];

    var sr = sampleRate || (bufferOrPcm.sampleRate) || 48000;
    var mono;
    var totalSamples = 0;

    if (typeof bufferOrPcm.getChannelData === 'function') {
      var nCh = bufferOrPcm.numberOfChannels || 1;
      totalSamples = bufferOrPcm.length | 0;
      if (totalSamples === 0) return new Array(nFrames).fill(null).map(function () { return { sub: 0, mids: 0, flux: 0, centroid: 0, rms: 0 }; });
      if (nCh === 1) {
        mono = bufferOrPcm.getChannelData(0);
      } else {
        mono = new Float32Array(totalSamples);
        var invCh = 1.0 / nCh;
        for (var c = 0; c < nCh; c++) {
          var chData = bufferOrPcm.getChannelData(c);
          for (var i = 0; i < totalSamples; i++) mono[i] += chData[i] * invCh;
        }
      }
    } else if (Array.isArray(bufferOrPcm)) {
      var arrCh = bufferOrPcm.length;
      if (arrCh === 0) return [];
      totalSamples = bufferOrPcm[0].length | 0;
      if (arrCh === 1) {
        mono = bufferOrPcm[0];
      } else {
        mono = new Float32Array(totalSamples);
        var invArr = 1.0 / arrCh;
        for (var ac = 0; ac < arrCh; ac++) {
          var src = bufferOrPcm[ac];
          for (var ai = 0; ai < totalSamples; ai++) mono[ai] += src[ai] * invArr;
        }
      }
    } else {
      mono = bufferOrPcm;
      totalSamples = mono.length | 0;
    }

    var results = new Array(nFrames);
    if (totalSamples === 0) {
      for (var z = 0; z < nFrames; z++) results[z] = { sub: 0, mids: 0, flux: 0, centroid: 0, rms: 0 };
      return results;
    }

    var fftSize = sr >= 32000 ? 2048 : 1024;
    var halfFft = fftSize >> 1;
    var bins = halfFft + 1;
    var binHz = sr / fftSize;

    var win = new Float64Array(fftSize);
    var winSum = 0;
    for (var wi = 0; wi < fftSize; wi++) {
      var wv = 0.5 * (1.0 - Math.cos((2.0 * Math.PI * wi) / fftSize));
      win[wi] = wv;
      winSum += wv;
    }
    var invWinSum = 2.0 / Math.max(1e-9, winSum);

    var subStart = Math.max(1, Math.floor(20 / binHz));
    var subEnd = Math.min(bins - 1, Math.ceil(160 / binHz));
    var midStart = Math.max(1, Math.floor(250 / binHz));
    var midEnd = Math.min(bins - 1, Math.ceil(3500 / binHz));
    var subCount = Math.max(1, subEnd - subStart + 1);
    var midCount = Math.max(1, midEnd - midStart + 1);

    var re = new Float64Array(fftSize);
    var im = new Float64Array(fftSize);
    var prevLogMag = new Float32Array(bins);

    var rawSub = new Float32Array(nFrames);
    var rawMids = new Float32Array(nFrames);
    var rawFlux = new Float32Array(nFrames);
    var rawCentroid = new Float32Array(nFrames);
    var rawRms = new Float32Array(nFrames);

    var logMinHz = Math.log(60);
    var logSpanHz = Math.log(8000) - logMinHz;

    for (var f = 0; f < nFrames; f++) {
      var fStart = Math.floor((f * totalSamples) / nFrames);
      var fEnd = Math.max(fStart + 1, Math.min(totalSamples, Math.floor(((f + 1) * totalSamples) / nFrames)));
      var sqSum = 0;
      for (var s = fStart; s < fEnd; s++) {
        var v = mono[s];
        sqSum += v * v;
      }
      rawRms[f] = Math.sqrt(sqSum / Math.max(1, fEnd - fStart));

      var center = ((fStart + fEnd) >> 1) - halfFft;
      for (var n = 0; n < fftSize; n++) {
        var idx = center + n;
        re[n] = (idx >= 0 && idx < totalSamples) ? mono[idx] * win[n] : 0.0;
        im[n] = 0.0;
      }
      fftTransform(re, im, fftSize, false);

      var subE = 0, midE = 0, fluxSum = 0, cNum = 0, cDen = 0;
      for (var k = 1; k < bins; k++) {
        var mag = Math.sqrt(re[k] * re[k] + im[k] * im[k]) * invWinSum;
        if (k >= subStart && k <= subEnd) subE += mag * mag;
        if (k >= midStart && k <= midEnd) midE += mag * mag;

        var lm = Math.log(1.0 + mag * 120.0);
        if (f > 0) {
          var diff = lm - prevLogMag[k];
          if (diff > 0) fluxSum += diff;
        }
        prevLogMag[k] = lm;

        cNum += (k * binHz) * mag;
        cDen += mag;
      }

      rawSub[f] = Math.sqrt(subE / subCount);
      rawMids[f] = Math.sqrt(midE / midCount);
      rawFlux[f] = fluxSum;

      if (cDen > 1e-8) {
        var cHz = cNum / cDen;
        var normC = (Math.log(Math.max(60, cHz)) - logMinHz) / logSpanHz;
        rawCentroid[f] = normC < 0 ? 0 : (normC > 1 ? 1 : normC);
      } else {
        rawCentroid[f] = 0;
      }
    }

    var nSub = normalizeFeaturePercentile(rawSub, 0.72);
    var nMids = normalizeFeaturePercentile(rawMids, 0.75);
    var nFlux = normalizeFeaturePercentile(rawFlux, 0.85);
    var nRms = normalizeFeaturePercentile(rawRms, 0.70);

    for (var fi = 0; fi < nFrames; fi++) {
      results[fi] = {
        sub: nSub[fi],
        mids: nMids[fi],
        flux: nFlux[fi],
        centroid: rawCentroid[fi],
        rms: nRms[fi]
      };
    }
    return results;
  }

  // ---- 5. Optimized `bufferToWav` with Linear Indexing + TPDF Dithering ----
  var IS_LITTLE_ENDIAN = (function () {
    var b = new ArrayBuffer(2);
    new DataView(b).setInt16(0, 0x0102, true);
    return new Uint8Array(b)[0] === 0x02;
  }());

  function bufferToWav(buffer) {
    var numOfChan = buffer.numberOfChannels;
    var numSamples = buffer.length;
    var sampleRate = buffer.sampleRate;
    var dataBytes = numSamples * numOfChan * 2;
    var totalBytes = 44 + dataBytes;
    var bufferArr = new ArrayBuffer(totalBytes);
    var view = new DataView(bufferArr);
    var pos = 0;

    function setUint16(data) { view.setUint16(pos, data, true); pos += 2; }
    function setUint32(data) { view.setUint32(pos, data, true); pos += 4; }

    // Standard 44-byte RIFF/WAVE header
    setUint32(0x46464952);                  // "RIFF"
    setUint32(totalBytes - 8);              // ChunkSize
    setUint32(0x45564157);                  // "WAVE"
    setUint32(0x20746d66);                  // "fmt "
    setUint32(16);                          // Subchunk1Size (PCM)
    setUint16(1);                           // AudioFormat (1 = PCM)
    setUint16(numOfChan);                   // NumChannels
    setUint32(sampleRate);                  // SampleRate
    setUint32(sampleRate * 2 * numOfChan);  // ByteRate
    setUint16(numOfChan * 2);               // BlockAlign
    setUint16(16);                          // BitsPerSample
    setUint32(0x61746164);                  // "data"
    setUint32(dataBytes);                   // Subchunk2Size

    var channels = new Array(numOfChan);
    for (var c = 0; c < numOfChan; c++) channels[c] = buffer.getChannelData(c);

    // Inline xorshift32 PRNG for zero-overhead TPDF dithering (-1..+1 LSB)
    var rngState = 0x6D2B79F5 | 0;
    var inv2Pow32 = 1.0 / 4294967296.0;

    if (IS_LITTLE_ENDIAN) {
      var pcm16 = new Int16Array(bufferArr, 44, numSamples * numOfChan);
      var outIdx = 0;
      for (var s = 0; s < numSamples; s++) {
        for (var ch = 0; ch < numOfChan; ch++) {
          var sample = channels[ch][s];
          if (sample > 1.0) sample = 1.0;
          else if (sample < -1.0) sample = -1.0;

          rngState ^= rngState << 13;
          rngState ^= rngState >>> 17;
          rngState ^= rngState << 5;
          var r1 = (rngState >>> 0) * inv2Pow32;
          rngState ^= rngState << 13;
          rngState ^= rngState >>> 17;
          rngState ^= rngState << 5;
          var r2 = (rngState >>> 0) * inv2Pow32;

          var dither = r1 - r2;
          var val = sample * 32767.0 + dither;
          var q = val >= 0 ? ((val + 0.5) | 0) : ((val - 0.5) | 0);
          if (q > 32767) q = 32767;
          else if (q < -32768) q = -32768;
          pcm16[outIdx++] = q;
        }
      }
    } else {
      var bytePos = 44;
      for (var sb = 0; sb < numSamples; sb++) {
        for (var chb = 0; chb < numOfChan; chb++) {
          var sampleB = channels[chb][sb];
          if (sampleB > 1.0) sampleB = 1.0;
          else if (sampleB < -1.0) sampleB = -1.0;

          rngState ^= rngState << 13;
          rngState ^= rngState >>> 17;
          rngState ^= rngState << 5;
          var r1b = (rngState >>> 0) * inv2Pow32;
          rngState ^= rngState << 13;
          rngState ^= rngState >>> 17;
          rngState ^= rngState << 5;
          var r2b = (rngState >>> 0) * inv2Pow32;

          var valB = sampleB * 32767.0 + (r1b - r2b);
          var qB = valB >= 0 ? ((valB + 0.5) | 0) : ((valB - 0.5) | 0);
          if (qB > 32767) qB = 32767;
          else if (qB < -32768) qB = -32768;
          view.setInt16(bytePos, qB, true);
          bytePos += 2;
        }
      }
    }

    return new Blob([bufferArr], { type: 'audio/wav' });
  }

  // ---- Exports (Global compatibility + Namespaced Module) ----
  root.applyLiquidPitchShift = applyLiquidPitchShift;
  root.bufferToWav = bufferToWav;
  root.analyzeAudioForVideo = analyzeAudioForVideo;
  root.LRAudioProcessor = {
    version: '2.0.0',
    detectTier: detectAudioTier,
    applyLiquidPitchShift: applyLiquidPitchShift,
    analyzeAudioForVideo: analyzeAudioForVideo,
    bufferToWav: bufferToWav,
    computeRmsEnvelope: computeRmsEnvelope
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = root.LRAudioProcessor;
  }
}(typeof self !== 'undefined' ? self : window));
