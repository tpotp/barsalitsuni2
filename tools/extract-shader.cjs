const fs = require('fs');
const src = fs.readFileSync('public/seamCarvingCore.js', 'utf8');
const start = src.indexOf('var WGSL_SRC = "');
if (start < 0) throw new Error('WGSL_SRC not found');
let i = start + 'var WGSL_SRC = "'.length;
let out = '';
while (i < src.length) {
  const ch = src[i];
  if (ch === '\\') { out += src[i + 1]; i += 2; continue; }
  if (ch === '"') break;
  out += ch;
  i++;
}
fs.writeFileSync('tools/seam.wgsl', out);
console.log('wrote', out.length, 'chars');
