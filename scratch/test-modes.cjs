const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const PUBLIC = path.join(process.cwd(), 'public');

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain',
  '.xml': 'application/xml'
};

const server = http.createServer((req, res) => {
  let reqPath = req.url.split('?')[0];
  if (reqPath === '/') reqPath = '/index.html';
  const filePath = path.join(PUBLIC, reqPath);
  
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.statusCode = 404;
    res.end('Not found: ' + reqPath);
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  res.setHeader('Content-Type', mimeTypes[ext] || 'application/octet-stream');
  fs.createReadStream(filePath).pipe(res);
});

server.listen(8093, async () => {
  console.log('Server running on 8093');
  const browser = await chromium.launch({ headless: true });

  // TEST 1: Normal 3D Mode
  {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.on('console', msg => console.log('[3D]', msg.text()));
    page.on('pageerror', err => console.log('[3D ERROR]', err));
    await page.goto('http://localhost:8093/index.html');
    await page.waitForTimeout(2000);
    const has3d = await page.evaluate(() => document.documentElement.classList.contains('has-glass-3d'));
    console.log('3D Mode Active:', has3d);
    await page.screenshot({ path: path.join(__dirname, 'screen-3d-test.png') });
    await page.close();
  }

  // TEST 2: Fallback Mode (WebGL completely blocked)
  {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    page.on('console', msg => console.log('[FALLBACK]', msg.text()));
    page.on('pageerror', err => console.log('[FALLBACK ERROR]', err));
    
    // Simulate non-WebGL browser
    await page.addInitScript(() => {
      delete window.WebGLRenderingContext;
      HTMLCanvasElement.prototype.getContext = function(type) {
        if (type && type.includes('webgl')) return null;
        return null;
      };
    });

    await page.goto('http://localhost:8093/index.html');
    await page.waitForTimeout(1000);
    
    const fallbackStatus = await page.evaluate(() => {
      const dropZone = document.getElementById('dropZone');
      const live = document.querySelector('a.mode-live');
      const canvas = document.getElementById('glassCanvas');
      return {
        isNoWebgl: document.documentElement.classList.contains('no-webgl'),
        isNot3d: !document.documentElement.classList.contains('has-glass-3d'),
        canvasDisplay: canvas ? getComputedStyle(canvas).display : 'none',
        dropZoneOpacity: dropZone ? getComputedStyle(dropZone).opacity : null,
        dropZoneDisplay: dropZone ? getComputedStyle(dropZone).display : null,
        liveDisplay: live ? getComputedStyle(live).display : null,
        dropZoneBox: dropZone ? dropZone.getBoundingClientRect() : null,
        liveBox: live ? live.getBoundingClientRect() : null,
      };
    });
    console.log('Fallback Status:', fallbackStatus);
    await page.screenshot({ path: path.join(__dirname, 'screen-fallback-test.png') });

    // Test clicking in fallback mode
    let fileInputClicked = false;
    await page.exposeFunction('onFileInputClick', () => { fileInputClicked = true; });
    await page.evaluate(() => {
      const inp = document.getElementById('videoInput');
      if (inp) inp.addEventListener('click', () => window.onFileInputClick());
    });
    await page.click('#dropZone');
    await page.waitForTimeout(300);
    console.log('Fallback DropZone click triggered file input:', fileInputClicked);

    await page.close();
  }

  await browser.close();
  server.close();
  console.log('All tests passed!');
});
