// Experiment harness: builds a standalone AS module with alternative DP kernels
// and times them against the baseline, verifying bit-exact seam output.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const CORE_DIR = path.join(ROOT, 'seam-core', 'seam-core');
const ASC = path.join(CORE_DIR, 'node_modules', 'assemblyscript', 'bin', 'asc.js');
const WASM_OPT = path.join(CORE_DIR, 'node_modules', '.bin', 'wasm-opt.cmd');
const EXP = __dirname;

fs.mkdirSync(EXP, { recursive: true });

const common = ['--runtime', 'stub', '--noAssert', '--use', 'abort=', '--optimizeLevel', '3', '--shrinkLevel', '1', '--enable', 'bulk-memory'];

function build(tsFile, outFile, simd) {
  const args = [ASC, tsFile, '-o', outFile, ...common];
  args.push(simd ? '--enable' : '--disable', 'simd');
  execFileSync(process.execPath, args, { cwd: EXP, stdio: 'ignore' });
  return fs.readFileSync(path.join(EXP, outFile));
}

module.exports = { build, EXP, CORE_DIR, common, ASC, WASM_OPT };
