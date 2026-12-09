/*
 * LRExportPool -- adaptive frame pool for the FINAL EXPORT (never the live preview).
 *
 *   var pool = LRExportPool.create({
 *     total:      number of frames,
 *     getTask:    function (i) -> {pixels:ArrayBuffer,width,height,targetW,targetH}  (or a Promise of it)
 *                 Must be re-callable for the same i (used to re-queue frames if the GPU lane dies).
 *     onResult:   function (i, {pixels:Uint8ClampedArray, w, h})  (may return a Promise)
 *     onError:    function (message)
 *     consumed:   optional function () -> how many frames the caller has already finished with
 *                 (in-order cursor). Without it, the pool counts onResult's returned promise.
 *     onStatus:   optional function (text)   e.g. "CPU x4 + GPU"
 *   });
 *   pool.done   -> Promise, resolves when every frame was delivered and consumed
 *   pool.stop() -> terminate everything (idempotent)
 *
 * How it adapts (no per-device tables, it measures on the real export):
 *   1. CPU lanes always run: one frame at a time per worker, shared queue, so the fastest
 *      worker simply does more frames.
 *   2. A GPU lane is considered on any device with navigator.gpu and enough frames.
 *      Mobile uses smaller batches; it is probed in the background (self-test inside gpuWorker.js).
 *   3. Measure CPU-only throughput, then CPU+GPU throughput, in "seam-pixels per second"
 *      (so quiet frames and loud frames weigh what they cost). GPU stays only if it adds >= 10 %.
 *   4. While it is on, a watchdog re-checks every ~15 s; if throughput collapses (thermal
 *      throttling) it tries one window without the GPU and keeps whichever was faster.
 *   5. CPU and GPU outputs are bit-identical, so mixing them can never show a seam in the video.
 * Any GPU failure/hang only drops the GPU lane; the frames are re-queued on the CPU lanes.
 */
(function (root) {
  'use strict';

  var MOBILE_RE = /Android|iPhone|iPad|Mobile/i;
  var CFG = {
    gpuBatch: 8,            // frames per GPU batch
    minFramesForGpu: 60,    // shorter exports are not worth the probe
    minWindowMs: 2500,      // measuring window, CPU-only and CPU+GPU
    maxWindowMs: 12000,     // give up waiting for enough data and decide with what we have
    minWindowFrames: 6,     // frames with real work needed in a window
    gain: 1.10,             // GPU must add at least 10 %
    watchMs: 15000,         // watchdog window while the GPU is on
    throttleRatio: 0.70,    // below 70 % of the best rate -> trial without GPU
    trialCooldownMs: 60000,
    gpuBatchTimeoutMs: 45000
  };

  function now() { return (root.performance && performance.now) ? performance.now() : Date.now(); }

  function detectCaps() {
    var nav = root.navigator || {};
    var cores = nav.hardwareConcurrency || 2;
    var mem = nav.deviceMemory || 8;
    var coarse = false;
    try { coarse = !!(root.matchMedia && root.matchMedia('(pointer: coarse)').matches); } catch (e) {}
    var mobile = MOBILE_RE.test(nav.userAgent || '') || ((nav.maxTouchPoints || 0) > 1 && coarse);
    /* Use every logical core except one reserved for the page/encoder. There
       is no fixed mobile cap: low-memory phones are reduced below, while
       stronger phones can finish faster instead of being limited by ours. */
    var cpuWorkers = Math.max(1, cores - 1);
    if (mem <= 2) cpuWorkers = 1; else if (mem <= 4) cpuWorkers = Math.min(cpuWorkers, 2);
    return { cores: cores, mem: mem, mobile: mobile, cpuWorkers: cpuWorkers, gpuApi: !!nav.gpu };
  }

  // Cost of a frame in seam-pixels: how many seams it removes/inserts times its area.
  function workOf(t) {
    return (Math.abs(t.targetW - t.width) + Math.abs(t.targetH - t.height)) * t.width * t.height;
  }

  function create(opts) {
    var total = opts.total | 0;
    var cpuUrl = opts.workerUrl || 'videoWorker.js?v=20261130c';
    var gpuUrl = opts.gpuWorkerUrl || 'gpuWorker.js?v=20261130c';
    var caps = detectCaps();
    if (opts.cpuWorkers) caps.cpuWorkers = Math.max(1, opts.cpuWorkers | 0);
    // Mobile WebGPU needs smaller batches to stay below the driver's watchdog.
    var gpuBatch = caps.mobile ? 2 : CFG.gpuBatch;
    var gpuBatchTimeoutMs = caps.mobile ? 25000 : CFG.gpuBatchTimeoutMs;
    var gpuMode = opts.gpu || 'auto';   // 'auto' | 'off' | 'force'

    var stopped = false, failed = false;
    var next = 0, completed = 0, consumedByPromise = 0, pendingConsume = 0;
    var ready = [], preparing = 0;   // frames already prepared on the main thread, waiting for a free lane
    var retryQ = [], doneFlag = new Uint8Array(total), work = new Float64Array(total);
    var frameBytes = 0, retryTimer = null;
    var stats = { cpuFrames: 0, gpuFrames: 0, rateCpu: 0, rateBoth: 0, verdict: 'cpu-only' };

    var resolveDone, rejectDone;
    var done = new Promise(function (res, rej) { resolveDone = res; rejectDone = rej; });
    done.catch(function () {});   // callers may not await it

    function status(text) { try { if (opts.onStatus) opts.onStatus(text); } catch (e) {} }
    function fail(message) {
      if (stopped || failed) return;
      failed = true; stop();
      try { if (opts.onError) opts.onError(message); } catch (e) {}
      rejectDone(new Error(message));
    }

    /* ---------------- lanes ---------------- */
    var cpuLanes = [];
    var gpu = { worker: null, state: 'idle', enabled: false, busy: false, tasks: [], timer: null };
    // gpu.state: 'idle' (not wanted) | 'pending' (probing) | 'ready' | 'failed'

    var wantGpu = gpuMode !== 'off' && caps.gpuApi && total >= (gpuMode === 'force' ? 2 : CFG.minFramesForGpu) &&
      (gpuMode === 'force' || caps.mem >= 2) && typeof root.Worker === 'function';

    function startCpuLane() {
      var lane = { worker: new root.Worker(cpuUrl), busy: false, parked: false, task: -1 };
      lane.worker.onmessage = function (e) {
        var d = e.data;
        if (!d || typeof d.index !== 'number' || !d.processedPixels) return;
        lane.busy = false; lane.task = -1;
        finishTask(d.index, d, 'cpu');
        pump();
      };
      lane.worker.onerror = function () { fail('Un worker de render falló'); };
      cpuLanes.push(lane);
    }

    function startGpuProbe() {
      try { gpu.worker = new root.Worker(gpuUrl); } catch (e) { gpu.state = 'failed'; return; }
      gpu.state = 'pending';
      gpu.worker.onmessage = function (e) {
        var d = e.data || {};
        if (d.cmd === 'probe') {
          if (d.ok) { gpu.state = 'ready'; pump(); } else gpuFail('probe: ' + d.error, true);
        } else if (d.cmd === 'batch-done') {
          clearTimeout(gpu.timer); gpu.busy = false; gpu.tasks = [];
          if (!d.engines || !d.engines.gpu) { gpuFail('el lote cayó a CPU dentro del worker GPU', false); return; }
          if (phase === 'B-wait') { phase = 'B'; win = newWin(now()); }
          pump();
        } else if (d.cmd === 'batch-error') {
          gpuFail('lote GPU falló: ' + d.error, false);
        } else if (typeof d.index === 'number' && d.processedPixels) {
          finishTask(d.index, d, 'gpu');
        }
      };
      gpu.worker.onerror = function () { gpuFail('el worker GPU falló', false); };
      gpu.worker.postMessage({ cmd: 'probe' });
    }

    function gpuFail(reason, silentIfNeverUsed) {
      if (stopped) return;
      if (typeof console !== 'undefined' && !silentIfNeverUsed) console.warn('[LRExportPool] GPU desactivada:', reason);
      clearTimeout(gpu.timer);
      var lost = gpu.tasks.filter(function (t) { return !doneFlag[t]; });
      gpu.tasks = []; gpu.busy = false; gpu.enabled = false; gpu.state = 'failed';
      if (gpu.worker) { gpu.worker.onmessage = null; gpu.worker.onerror = null; gpu.worker.terminate(); gpu.worker = null; }
      lost.forEach(function (t) { retryQ.push(t); });
      unpark();
      if (phase === 'A' || phase === 'B-wait' || phase === 'B' || phase === 'watch' || phase === 'trial') phase = 'steady';
      stats.verdict = 'gpu-failed';
      status('CPU x' + activeCpu());
      pump();
    }

    function activeCpu() { return cpuLanes.filter(function (l) { return !l.parked; }).length; }
    function park() {
      if (cpuLanes.length >= 3) cpuLanes[cpuLanes.length - 1].parked = true;   // the GPU feeder takes a core
    }
    function unpark() { cpuLanes.forEach(function (l) { l.parked = false; }); }

    function enableGpu() { gpu.enabled = true; park(); status('CPU x' + activeCpu() + ' + GPU'); }
    function disableGpu() { gpu.enabled = false; unpark(); status('CPU x' + activeCpu()); }

    /* ---------------- scheduling ---------------- */
    function consumedNow() { return opts.consumed ? (opts.consumed() | 0) : consumedByPromise; }
    function maxAhead() {
      var bytes = frameBytes || (1280 * 720 * 4);
      var w = Math.floor((192 * 1048576) / bytes);
      return Math.max(24, Math.min(64, w));
    }
    function backlogFull() { return (completed - consumedNow()) >= maxAhead(); }
    // Re-queued frames are exactly what the in-order consumer is waiting for, so
    // back-pressure must never hold them back (it would deadlock the export).
    function canDispatch() { return retryQ.length > 0 || !backlogFull(); }
    function remaining() { return (total - next) + retryQ.length; }
    function take() { return retryQ.length ? retryQ.shift() : next++; }

    function prepare(task) {
      return Promise.resolve(opts.getTask(task)).then(function (m) {
        work[task] = workOf(m);
        if (!frameBytes) frameBytes = m.width * m.height * 4;
        return { pixels: m.pixels, width: m.width, height: m.height, targetW: m.targetW, targetH: m.targetH, index: task };
      });
    }

    function hasWork() { return ready.length > 0 || (remaining() > 0 && canDispatch()); }

    // Keep one prepared frame per active lane waiting in `ready`, so a lane that finishes never
    // idles while the main thread decodes the next frame (the lane starts it instantly).
    function prefetch() {
      // No llenar el hilo principal con decodificaciones anticipadas: con 16
      // núcleos esto preparaba 15 frames seguidos y Chrome creía que la página
      // no respondía. Dos frames en cola bastan para mantener los workers ocupados.
      var target = Math.min(2, Math.max(1, activeCpu()));
      while (!stopped && ready.length + preparing < target && remaining() > 0 && canDispatch()) {
        preparing++;
        prepare(take()).then(function (msg) {
          preparing--;
          if (stopped) return;
          ready.push(msg);
          pump();
        }).catch(function (e) { fail((e && e.message) || 'No se pudo preparar un frame'); });
      }
    }

    function pump() {
      if (stopped) return;
      if ((remaining() > 0 || ready.length > 0) && !canDispatch()) {
        if (!retryTimer) retryTimer = setTimeout(function () { retryTimer = null; pump(); }, 40);
        return;
      }
      for (var i = 0; i < cpuLanes.length && hasWork(); i++) {
        var lane = cpuLanes[i];
        if (lane.busy || lane.parked) continue;
        dispatchCpu(lane);
      }
      // The GPU never takes the tail of the video: single CPU frames finish faster there,
      // and every CPU core is handed back for the last frames.
      if (remaining() < gpuBatch * 2) {
        if (gpu.enabled) {
          unpark();
          if (phase === 'B-wait' && !gpu.busy) { disableGpu(); phase = 'steady'; win = null; stats.verdict = 'tail-too-short'; }
        }
        for (var j = 0; j < cpuLanes.length && hasWork(); j++) {
          if (!cpuLanes[j].busy) dispatchCpu(cpuLanes[j]);
        }
      } else if (gpu.enabled && gpu.state === 'ready' && !gpu.busy) dispatchGpu();
      prefetch();
    }

    function dispatchCpu(lane) {
      lane.busy = true;
      if (ready.length) {                       // hot path: already prepared, post right away
        var msg0 = ready.shift();
        lane.task = msg0.index;
        lane.worker.postMessage(msg0, [msg0.pixels]);
        return;
      }
      var task = take();                        // cold path (first frames / retries)
      lane.task = task;
      prepare(task).then(function (msg) {
        if (stopped) return;
        lane.worker.postMessage(msg, [msg.pixels]);
      }).catch(function (e) { fail((e && e.message) || 'No se pudo preparar un frame'); });
    }

    function dispatchGpu() {
      var tasks = [];
      for (var i = 0; i < gpuBatch && remaining() > 0; i++) tasks.push(take());
      gpu.busy = true; gpu.tasks = tasks;
      Promise.all(tasks.map(prepare)).then(function (msgs) {
        if (stopped || !gpu.worker || gpu.tasks !== tasks) return;
        gpu.worker.postMessage({ cmd: 'batch', items: msgs }, msgs.map(function (m) { return m.pixels; }));
        clearTimeout(gpu.timer);
        gpu.timer = setTimeout(function () { gpuFail('lote GPU sin respuesta', false); }, gpuBatchTimeoutMs);
      }).catch(function (e) { fail((e && e.message) || 'No se pudo preparar un frame'); });
    }

    function finishTask(index, data, kind) {
      if (stopped || doneFlag[index]) return;
      doneFlag[index] = 1; completed++;
      if (kind === 'gpu') stats.gpuFrames++; else stats.cpuFrames++;
      noteWork(work[index], now());
      var res = { pixels: new Uint8ClampedArray(data.processedPixels), w: data.finalW, h: data.finalH };
      var ret;
      try { ret = opts.onResult(index, res); } catch (e) { fail((e && e.message) || 'Falló el procesado de un frame'); return; }
      if (ret && typeof ret.then === 'function') {
        pendingConsume++;
        ret.then(function () { pendingConsume--; consumedByPromise++; checkDone(); pump(); },
                 function (e) { fail((e && e.message) || 'Falló el procesado de un frame'); });
      } else { consumedByPromise++; checkDone(); }
    }
    function checkDone() { if (!stopped && completed === total && pendingConsume === 0) resolveDone(stats); }

    /* ---------------- measuring / adapting ---------------- */
    // phase: 'steady' (nothing to decide) | 'warm' | 'A' (CPU-only window) | 'B-wait' | 'B' | 'watch' | 'trial'
    var phase = wantGpu ? 'warm' : 'steady';
    var warmLeft = 2;   // reset to cpuWorkers once the lanes exist
    var win = null, best = 0, prevRate = 0, lastTrialAt = -1e9;

    function newWin(t) { return { start: t, work: 0, frames: 0 }; }
    function winReady(t, minMs) {
      var el = t - win.start;
      return (el >= minMs && win.frames >= CFG.minWindowFrames) || (el >= CFG.maxWindowMs && win.frames >= 2);
    }
    function winRate(t) { return win.work / Math.max(1, t - win.start) * 1000; }

    function noteWork(w, t) {
      if (phase === 'steady' || !wantGpu) return;
      if (phase === 'warm') {               // first completions pay WASM start-up, ignore them
        if (--warmLeft <= 0) { phase = 'A'; win = newWin(t); }
        return;
      }
      if (win && w > 0) { win.work += w; win.frames++; }
      if (!win) return;

      if (phase === 'A') {
        if (gpu.state === 'failed') { phase = 'steady'; return; }
        if (gpu.state !== 'ready') return;   // probe still running: keep widening the CPU-only window
        if (!winReady(t, CFG.minWindowMs)) return;
        stats.rateCpu = winRate(t);
        if (gpuMode === 'force') { enableGpu(); phase = 'steady'; stats.verdict = 'gpu-forced'; pump(); return; }
        phase = 'B-wait'; enableGpu(); pump();
      } else if (phase === 'B') {
        if (!winReady(t, CFG.minWindowMs)) return;
        stats.rateBoth = winRate(t);
        if (stats.rateBoth >= stats.rateCpu * CFG.gain) {
          stats.verdict = 'cpu+gpu'; best = stats.rateBoth; phase = 'watch'; win = newWin(t);
          status('CPU x' + activeCpu() + ' + GPU (x' + (stats.rateBoth / Math.max(1, stats.rateCpu)).toFixed(2) + ')');
        } else {
          stats.verdict = 'gpu-not-worth-it'; disableGpu(); phase = 'steady'; win = null;
        }
        pump();
      } else if (phase === 'watch') {
        if (el(t) < CFG.watchMs || win.frames < CFG.minWindowFrames) return;
        var r = winRate(t);
        if (r > best) best = r;
        if (r < best * CFG.throttleRatio && t - lastTrialAt > CFG.trialCooldownMs) {
          prevRate = r; lastTrialAt = t; phase = 'trial'; disableGpu(); win = newWin(t); pump();
        } else win = newWin(t);
      } else if (phase === 'trial') {
        if (el(t) < CFG.watchMs || win.frames < CFG.minWindowFrames) return;
        var r2 = winRate(t);
        if (r2 > prevRate * 1.05) { stats.verdict = 'gpu-dropped-throttle'; phase = 'steady'; win = null; }
        else { enableGpu(); best = prevRate; phase = 'watch'; win = newWin(t); }
        pump();
      }
    }
    function el(t) { return t - win.start; }

    /* ---------------- lifecycle ---------------- */
    function stop() {
      if (stopped) return;
      stopped = true;
      clearTimeout(retryTimer); clearTimeout(gpu.timer);
      cpuLanes.forEach(function (l) { l.worker.onmessage = null; l.worker.onerror = null; l.worker.terminate(); });
      if (gpu.worker) { gpu.worker.onmessage = null; gpu.worker.onerror = null; gpu.worker.terminate(); gpu.worker = null; }
    }

    for (var i = 0; i < caps.cpuWorkers; i++) startCpuLane();
    warmLeft = caps.cpuWorkers;
    status('CPU x' + caps.cpuWorkers);
    if (wantGpu) startGpuProbe();
    if (total === 0) resolveDone(stats);
    pump();

    return {
      done: done,
      stop: stop,
      stats: function () { return stats; },
      caps: caps,
      // Compatibility with code that terminates a list of workers (stopExportWorkers).
      handle: { terminate: stop, set onmessage(v) {}, set onerror(v) {} }
    };
  }

  root.LRExportPool = { create: create, detectCaps: detectCaps, config: CFG };
}(typeof self !== 'undefined' ? self : window));


