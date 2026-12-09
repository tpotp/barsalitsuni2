/*
 * GPU lane worker for the final export.
 *
 * Same message shape as videoWorker.js, but takes a whole batch:
 *   in : { cmd:'probe' }
 *        { cmd:'batch', items:[{ pixels:ArrayBuffer, width, height, targetW, targetH, index }] }
 *   out: { cmd:'probe', ok, error }
 *        { processedPixels, finalW, finalH, index }        (one per frame)
 *        { cmd:'batch-done', engines:{gpu,cpu}, ms }       (after the frames)
 *
 * It never decides anything: exportPool.js decides whether this lane is used.
 * If seamCarvingCore.js has no WebGPU engine (older core, no navigator.gpu,
 * self-test failed) the probe answers ok:false and the pool stays CPU-only.
 */
importScripts('seamCarvingCore.js?v=20261130c');

var core = self.LRSeamCarving;

function post(msg, transfer) { self.postMessage(msg, transfer || []); }

self.onmessage = function (event) {
  var msg = event.data || {};

  if (msg.cmd === 'probe') {
    if (!core || typeof core.initGpu !== 'function' || typeof core.applyToSizeBatch !== 'function') {
      post({ cmd: 'probe', ok: false, error: 'core sin motor WebGPU' });
      return;
    }
    core.initGpu().then(function (ok) {
      var err = core.lastGpuError;
      post({ cmd: 'probe', ok: !!ok, error: ok ? null : String((err && err.message) || 'gpu no disponible') });
    }, function (e) {
      post({ cmd: 'probe', ok: false, error: String((e && e.message) || e) });
    });
    return;
  }

  if (msg.cmd === 'batch') {
    var items = msg.items || [];
    var t0 = (self.performance && performance.now) ? performance.now() : Date.now();
    var batch = items.map(function (it) {
      return {
        data: new Uint8ClampedArray(it.pixels),
        width: it.width | 0, height: it.height | 0,
        targetWidth: it.targetW | 0, targetHeight: it.targetH | 0
      };
    });

    core.applyToSizeBatch(batch, { engine: 'gpu', maxBatch: batch.length || 1 }).then(function (results) {
      for (var i = 0; i < items.length; i++) {
        var r = results[i];
        var need = r.w * r.h * 4;
        var buf = (r.pixels.byteOffset === 0 && r.pixels.buffer.byteLength === need)
          ? r.pixels.buffer
          : r.pixels.slice(0, need).buffer;
        post({ processedPixels: buf, finalW: r.w, finalH: r.h, index: items[i].index }, [buf]);
      }
      var now = (self.performance && performance.now) ? performance.now() : Date.now();
      post({ cmd: 'batch-done', engines: results.engines || { gpu: 0, cpu: items.length }, ms: now - t0 });
    }, function (e) {
      // Never throw: exportPool treats this as "GPU lane failed" and re-queues the frames.
      post({ cmd: 'batch-error', error: String((e && e.message) || e) });
    });
  }
};

post({ cmd: 'ready' });

