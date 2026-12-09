/*
 * Frame worker for the final export.
 *
 * The seam-carving implementation lives only in seamCarvingCore.js. This
 * file deliberately stays small: the pool parallelizes independent frames,
 * while the shared core keeps each frame identical to the realtime preview.
 */
importScripts('seamCarvingCore.js?v=20261208v2');

self.onmessage = function (event) {
  var input = event.data || {};
  var pixels = input.pixels;
  var width = input.width | 0;
  var height = input.height | 0;
  var targetWidth = input.targetW | 0;
  var targetHeight = input.targetH | 0;

  if (!pixels || width < 2 || height < 2 || targetWidth < 2 || targetHeight < 2) {
    throw new Error('Dimensiones inválidas para seam carving');
  }

  var result = self.LRSeamCarving.applyToSize(
    new Uint8ClampedArray(pixels),
    width,
    height,
    targetWidth,
    targetHeight
  );

  self.postMessage({
    processedPixels: result.pixels.buffer,
    finalW: result.w,
    finalH: result.h,
    index: input.index
  }, [result.pixels.buffer]);
};


