const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const CORE = path.join(ROOT, 'public', 'seamCarvingCore.js');
const src = fs.readFileSync(CORE, 'utf8');

function grab(name) {
  const key = 'var ' + name + ' = "';
  const i = src.indexOf(key);
  if (i < 0) throw new Error(name + ' not found');
  let p = i + key.length, out = '';
  while (p < src.length) {
    const ch = src[p];
    if (ch === '\\') { out += src[p + 1]; p += 2; continue; }
    if (ch === '"') break;
    out += ch; p++;
  }
  return out;
}

const simd = Buffer.from(grab('WASM_SIMD_B64'), 'base64');
const scalar = Buffer.from(grab('WASM_SCALAR_B64'), 'base64');
fs.writeFileSync(path.join(__dirname, 'seam-simd.wasm'), simd);
fs.writeFileSync(path.join(__dirname, 'seam-scalar.wasm'), scalar);
console.log('simd bytes', simd.length, 'scalar bytes', scalar.length);
