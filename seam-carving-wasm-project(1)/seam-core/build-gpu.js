// Embed gpu/seam.wgsl into seam-carving-core.js. Usage: node build-gpu.js
const fs = require('fs'), path = require('path');
const file = path.join(__dirname, 'seam-carving-core.js');
const wgsl = fs.readFileSync(path.join(__dirname, 'gpu', 'seam.wgsl'), 'utf8');
let src = fs.readFileSync(file, 'utf8');
const re = /(var WGSL_SRC = )"(?:[^"\\]|\\.)*"(;\s*\/\/ @@wgsl)/;
if (!re.test(src)) throw new Error('marker not found: @@wgsl');
src = src.replace(re, (_, a, b) => a + JSON.stringify(wgsl) + b);
fs.writeFileSync(file, src);
console.log('embedded wgsl:', wgsl.length, 'chars');
