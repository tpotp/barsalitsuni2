// Compile assembly/index.ts (SIMD + scalar) and embed the binaries as base64
// into seam-carving-core.js. Usage: node build.js   (requires `npm i assemblyscript`)
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = __dirname;
const asc = path.join(root, 'node_modules', '.bin', 'asc');
const common = ['--runtime', 'stub', '--noAssert', '--use', 'abort=', '--optimizeLevel', '3', '--shrinkLevel', '1', '--enable', 'bulk-memory'];

fs.mkdirSync(path.join(root, 'build'), { recursive: true });
execFileSync(asc, ['assembly/index.ts', '-o', 'build/seam.simd.wasm', '--enable', 'simd', ...common], { cwd: root, stdio: 'inherit' });
execFileSync(asc, ['assembly/index.ts', '-o', 'build/seam.scalar.wasm', '--disable', 'simd', ...common], { cwd: root, stdio: 'inherit' });

const simd = fs.readFileSync(path.join(root, 'build/seam.simd.wasm')).toString('base64');
const scalar = fs.readFileSync(path.join(root, 'build/seam.scalar.wasm')).toString('base64');

const file = path.join(root, 'seam-carving-core.js');
let src = fs.readFileSync(file, 'utf8');
const rep = (marker, b64) => {
  const re = new RegExp('(var [A-Z_0-9]+ = ")[^"]*(";\\s*// @@' + marker + ')');
  if (!re.test(src)) throw new Error('marker not found: ' + marker);
  src = src.replace(re, (_, a, b) => a + b64 + b);
};
rep('wasm-simd', simd);
rep('wasm-scalar', scalar);
fs.writeFileSync(file, src);
console.log('embedded: simd', simd.length, 'b64 chars, scalar', scalar.length, 'b64 chars');
