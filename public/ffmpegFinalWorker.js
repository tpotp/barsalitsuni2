/* Motor FFmpeg de Barsalitsuni ejecutado íntegramente en un Web Worker.

   El core single-thread de ffmpeg.wasm 0.11 ejecuta FS y comandos de forma
   sincrónica. Si eso ocurre en el hilo principal, un video largo a 60 FPS
   provoca el aviso de "La página no responde". Aquí el motor, la copia del
   archivo, los comandos y las lecturas ocurren fuera del hilo principal. */

// ffmpeg.min.js lee document.baseURI al inicializarse aunque se ejecute en un
// worker. El motor real usa importScripts, así que basta ese stub mínimo.
self.document = { baseURI: self.location.href };
importScripts('ffmpeg.min.js');

let ff = null;
let coreConfig = null;
let writeState = null;
let resolveReady, rejectReady;
const readyPromise = new Promise((resolve, reject) => {
  resolveReady = resolve;
  rejectReady = reject;
});

function createEngine() {
  const { createFFmpeg } = self.FFmpeg;
  return createFFmpeg({
    log: false,
    corePath: coreConfig.corePath,
    mainName: coreConfig.mainName
  });
}

async function loadEngine() {
  if (ff) {
    try { ff.exit(); } catch (error) {}
  }
  ff = createEngine();
  await ff.load();
}

function snapshotFiles(keepNames) {
  const kept = new Set(Array.isArray(keepNames) ? keepNames : []);
  const snapshot = [];
  let names = [];
  try { names = ff.FS('readdir', '/'); } catch (error) { return snapshot; }
  for (const name of names) {
    if (!name || name === '.' || name === '..') continue;
    if (kept.size && !kept.has(name)) continue;
    try {
      const data = ff.FS('readFile', name);
      if (data && data.byteLength) snapshot.push({ name, data: new Uint8Array(data) });
    } catch (error) {}
  }
  return snapshot;
}

async function resetEngine(keepNames) {
  const snapshot = snapshotFiles(keepNames);
  await loadEngine();
  for (const item of snapshot) {
    try { ff.FS('writeFile', item.name, item.data); } catch (error) {}
  }
}

self.onmessage = async (event) => {
  const msg = event.data || {};
  const id = msg.id;
  try {
    if (msg.type === 'init') {
      coreConfig = { corePath: msg.corePath, mainName: msg.mainName };
      await loadEngine();
      resolveReady();
      self.postMessage({ type: 'ready', id, ok: true });
      return;
    }

    await readyPromise;
    if (!ff) throw new Error('El motor FFmpeg no está disponible.');

    if (msg.type === 'reset') {
      await resetEngine(msg.keepNames || []);
      self.postMessage({ type: 'reset-ok', id, ok: true });
      return;
    }

    if (msg.type === 'beginWrite') {
      try { ff.FS('unlink', msg.name); } catch (error) {}
      writeState = {
        fd: ff.FS('open', msg.name, 'w'),
        name: msg.name,
        size: msg.size,
        position: 0
      };
      self.postMessage({ type: 'begin-write-ok', id, ok: true });
      return;
    }

    if (msg.type === 'writeChunk') {
      if (!writeState) throw new Error('No hay una escritura activa.');
      const view = new Uint8Array(msg.buffer);
      ff.FS('write', writeState.fd, view, 0, view.byteLength, writeState.position);
      writeState.position += view.byteLength;
      self.postMessage({ type: 'write-chunk-ok', id, ok: true });
      return;
    }

    if (msg.type === 'endWrite') {
      if (!writeState) throw new Error('No hay una escritura activa.');
      ff.FS('close', writeState.fd);
      const stat = ff.FS('stat', writeState.name);
      const expected = writeState.size;
      const written = stat && stat.size;
      writeState = null;
      if (written !== expected) {
        throw new Error(`El archivo quedó incompleto: ${written} de ${expected} bytes.`);
      }
      self.postMessage({ type: 'end-write-ok', id, ok: true });
      return;
    }

    if (msg.type === 'writeFile') {
      ff.FS('writeFile', msg.name, new Uint8Array(msg.buffer));
      self.postMessage({ type: 'file-ok', id, ok: true, name: msg.name });
      return;
    }

    if (msg.type === 'readFile') {
      const out = new Uint8Array(ff.FS('readFile', msg.name));
      self.postMessage({ type: 'file-data', id, ok: true, buffer: out.buffer }, [out.buffer]);
      return;
    }

    if (msg.type === 'readdir') {
      const names = ff.FS('readdir', msg.path || '/').slice();
      self.postMessage({ type: 'dir-list', id, ok: true, names });
      return;
    }

    if (msg.type === 'stat') {
      const info = ff.FS('stat', msg.name);
      self.postMessage({ type: 'stat', id, ok: true, size: info ? info.size : 0 });
      return;
    }

    if (msg.type === 'unlink') {
      try { ff.FS('unlink', msg.name); } catch (error) {}
      self.postMessage({ type: 'unlink-ok', id, ok: true });
      return;
    }

    if (msg.type === 'run') {
      await ff.run(...msg.args);
      if (msg.outputName) {
        const out = new Uint8Array(ff.FS('readFile', msg.outputName));
        self.postMessage({ type: 'done', id, ok: true, buffer: out.buffer }, [out.buffer]);
      } else {
        self.postMessage({ type: 'run-ok', id, ok: true });
      }
      return;
    }

    if (msg.type === 'close') {
      self.close();
    }
  } catch (error) {
    if (id === undefined || id === null) return;
    self.postMessage({
      type: 'error',
      id,
      ok: false,
      error: String((error && error.message) || error)
    });
  }
};
