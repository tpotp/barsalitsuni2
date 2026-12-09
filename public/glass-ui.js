/* Barsalitsuni · Glass UI v6 (Three.js - Un solo objeto 3D por botón)
 *
 * Cada botón es un OBJETO 3D FÍSICO ÚNICO:
 * - Cara frontal: Lleva impreso el diseño completo (ícono, título, descripción, pastillas, flecha, cinta EN VIVO)
 *   mediante una textura Canvas 2D de alta resolución.
 * - Cuerpo de vidrio: Extrusión 3D (34px de grosor) con bisel pulido y material físico (MeshPhysicalMaterial)
 *   con transmisión, IOR 1.52, y absorción volumétrica coloreada (verde lima / carmesí).
 * - Canvas fija a pantalla completa (sin recortes por divs ni contenedores con overflow).
 * - Todo reacciona al acelerómetro / giroscopio / mouse como un bloque físico integrado:
 *   al ladear el teléfono, la cara frontal y el cuerpo rotan juntos, revelando el canto y el grosor del vidrio.
 */
import * as THREE from './vendor/three/three.module.js';
import { RoomEnvironment } from './vendor/three/RoomEnvironment.js';

(() => {
  'use strict';

  /* ---------- Parámetros ---------- */
  const GLASS_DEPTH = 36;     // Grosor del vidrio en px
  const BEVEL_SIZE  = 2.8;    // Grosor del bisel pulido en px
  const EYE_D       = 1400;   // Distancia ojo -> pantalla (sincronizada con physical-ui.js)
  const PARALLAX    = 2.2;    // Factor de desplazamiento del ojo
  const MAX_EYE     = 700;    // Límite de desplazamiento del ojo en px

  // Colores según la maqueta original
  const TINT_VID    = 0xb8f66d; // Verde lima
  const BODY_VID    = 0x0a140d; // Fondo oscuro para Subir videos
  const TINT_LIVE   = 0xff4458; // Carmesí / coral
  const BODY_LIVE   = 0x1a0d10; // Fondo oscuro para Cámara

  const doc = document;
  const startView = doc.getElementById('view-start');
  if (!startView) return;

  /* ---------- Canvas único de pantalla completa ---------- */
  let canvas = doc.getElementById('glassCanvas');
  if (!canvas) {
    canvas = doc.createElement('canvas');
    canvas.id = 'glassCanvas';
    canvas.setAttribute('aria-hidden', 'true');
    doc.body.appendChild(canvas);
  }

  /* ---------- Fallback para navegadores sin WebGL / 3D ---------- */
  function enableFallback(reason) {
    console.warn('[glass-ui] 3D no disponible, activando menú fallback:', reason);
    doc.documentElement.classList.remove('has-glass-3d', 'has-webgl-support');
    doc.documentElement.classList.add('no-webgl');
    if (canvas && canvas.parentNode) {
      canvas.style.display = 'none';
    }
  }

  function isWebGLSupported() {
    try {
      const testCanvas = doc.createElement('canvas');
      const gl = window.WebGLRenderingContext && (
        testCanvas.getContext('webgl2') ||
        testCanvas.getContext('webgl') ||
        testCanvas.getContext('experimental-webgl')
      );
      return Boolean(gl);
    } catch (_) {
      return false;
    }
  }

  if (!isWebGLSupported()) {
    enableFallback('Navegador sin soporte WebGL');
    return;
  }

  /* ---------- Three.js Renderer ---------- */
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({
      canvas,
      alpha: true,
      antialias: true,
      powerPreference: 'high-performance'
    });
  } catch (err) {
    enableFallback(err);
    return;
  }

  if (!renderer || !renderer.getContext || !renderer.getContext()) {
    enableFallback('No se pudo obtener el contexto WebGL del renderer');
    return;
  }

  canvas.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    enableFallback('webglcontextlost');
  }, false);

  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.15;

  /* ---------- Escena y Cámara ---------- */
  const scene = new THREE.Scene();
  const camera = new THREE.Camera();

  /* ---------- Iluminación y Ambiente PBR ---------- */
  try {
    const pmremGenerator = new THREE.PMREMGenerator(renderer);
    pmremGenerator.compileEquirectangularShader();
    const room = new RoomEnvironment();
    scene.environment = pmremGenerator.fromScene(room, 0.04).texture;
  } catch (e) {
    console.warn('[glass-ui] PMREM fallback to lights:', e);
  }

  // Luces direccionales para resaltar aristas y biseles
  const dirLightTop = new THREE.DirectionalLight(0xffffff, 2.5);
  dirLightTop.position.set(0, 600, 450);
  scene.add(dirLightTop);

  const dirLightBottom = new THREE.DirectionalLight(0x7799bb, 0.9);
  dirLightBottom.position.set(0, -600, -250);
  scene.add(dirLightBottom);

  // Luz puntual que acompaña la perspectiva del ojo para generar destellos en el canto
  const eyeLight = new THREE.PointLight(0xffffff, 2.4, 1800);
  eyeLight.position.set(0, 0, EYE_D * 0.6);
  scene.add(eyeLight);

  scene.add(new THREE.AmbientLight(0xffffff, 0.5));

  /* ---------- Función para crear forma de rectángulo redondeado ---------- */
  function createRoundedRectShape(w, h, r) {
    const shape = new THREE.Shape();
    const x = -w / 2;
    const y = -h / 2;
    const radius = Math.max(1, Math.min(r, w / 2 - 1, h / 2 - 1));
    shape.moveTo(x + radius, y);
    shape.lineTo(x + w - radius, y);
    shape.quadraticCurveTo(x + w, y, x + w, y + radius);
    shape.lineTo(x + w, y + h - radius);
    shape.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
    shape.lineTo(x + radius, y + h);
    shape.quadraticCurveTo(x, y + h, x, y + h - radius);
    shape.lineTo(x, y + radius);
    shape.quadraticCurveTo(x, y, x + radius, y);
    return shape;
  }

  /* ---------- Envolver texto largo respetando ancho disponible ---------- */
  function layoutText(ctx, text, maxWidth) {
    const words = text.split(' ');
    const lines = [];
    let curLine = '';
    for (let n = 0; n < words.length; n++) {
      const testLine = curLine ? (curLine + ' ' + words[n]) : words[n];
      const metrics = ctx.measureText(testLine);
      if (metrics.width > maxWidth && n > 0) {
        lines.push(curLine);
        curLine = words[n];
      } else {
        curLine = testLine;
      }
    }
    if (curLine) lines.push(curLine);
    return lines;
  }

  /* ---------- Dibujar textura 2D de alta resolución para la cara frontal ---------- */
  function drawCardTexture(canvasEl, card, w, h, dpr) {
    canvasEl.width = Math.round(w * dpr);
    canvasEl.height = Math.round(h * dpr);
    const ctx = canvasEl.getContext('2d');
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    const r = 24;
    const isVid = card.isVid;
    const accentDim = isVid ? 'rgba(201, 238, 99, 0.35)' : 'rgba(255, 68, 88, 0.35)';
    const accentBg = isVid ? 'rgba(201, 238, 99, 0.12)' : 'rgba(255, 68, 88, 0.12)';
    const tagColor = isVid ? '#c9ee63' : '#ff8d99';
    const tagBg = isVid ? 'rgba(201, 238, 99, 0.14)' : 'rgba(255, 68, 88, 0.14)';

    // 1. Fondo de vidrio oscuro translúcido con gradiente
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(1, 1, w - 2, h - 2, r);
    const bgGrad = ctx.createLinearGradient(0, 0, w, h);
    if (isVid) {
      bgGrad.addColorStop(0, 'rgba(16, 28, 18, 0.28)');
      bgGrad.addColorStop(0.5, 'rgba(10, 20, 12, 0.38)');
      bgGrad.addColorStop(1, 'rgba(6, 14, 8, 0.46)');
    } else {
      bgGrad.addColorStop(0, 'rgba(36, 16, 22, 0.28)');
      bgGrad.addColorStop(0.5, 'rgba(26, 10, 16, 0.38)');
      bgGrad.addColorStop(1, 'rgba(16, 6, 10, 0.46)');
    }
    ctx.fillStyle = bgGrad;
    ctx.fill();

    // Borde iluminado fino
    ctx.strokeStyle = accentDim;
    ctx.lineWidth = 1.2;
    ctx.stroke();
    ctx.restore();

    // 2. Caja del Icono (izquierda)
    const isCompact = h < 125;
    const iconBoxSize = isCompact ? 48 : 56;
    const iconX = isCompact ? 13 : 16;
    const iconY = Math.round((h - iconBoxSize) / 2);
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(iconX, iconY, iconBoxSize, iconBoxSize, isCompact ? 15 : 18);
    ctx.fillStyle = accentBg;
    ctx.fill();
    ctx.strokeStyle = accentDim;
    ctx.lineWidth = 1.2;
    ctx.stroke();

    // Icono vectorial nítido y brillante
    const icx = iconX + iconBoxSize / 2;
    const icy = iconY + iconBoxSize / 2;

    if (isVid) {
      // Película / Filmstrip nítido
      const fw = isCompact ? 28 : 32, fh = isCompact ? 21 : 24;
      ctx.beginPath();
      ctx.roundRect(icx - fw / 2, icy - fh / 2, fw, fh, 4);
      ctx.fillStyle = 'rgba(16, 28, 18, 0.95)';
      ctx.fill();
      ctx.strokeStyle = '#c9ee63';
      ctx.lineWidth = 1.4;
      ctx.stroke();

      // Perforaciones de película
      ctx.fillStyle = '#c9ee63';
      const step = isCompact ? 6 : 7;
      for (let i = -fw / 2 + 5; i <= fw / 2 - 5; i += step) {
        ctx.fillRect(icx + i - 1.2, icy - fh / 2 + 1.8, 2.5, 2.2);
        ctx.fillRect(icx + i - 1.2, icy + fh / 2 - 4.0, 2.5, 2.2);
      }
      // Dos fotogramas centrales
      const frameW = isCompact ? 8.5 : 10, frameH = isCompact ? 7.5 : 9;
      ctx.fillStyle = 'rgba(201, 238, 99, 0.35)';
      ctx.strokeStyle = '#c9ee63';
      ctx.lineWidth = 0.8;
      ctx.fillRect(icx - frameW - 1.5, icy - frameH / 2, frameW, frameH);
      ctx.strokeRect(icx - frameW - 1.5, icy - frameH / 2, frameW, frameH);
      ctx.fillRect(icx + 1.5, icy - frameH / 2, frameW, frameH);
      ctx.strokeRect(icx + 1.5, icy - frameH / 2, frameW, frameH);
    } else {
      // Cámara de video nítida
      const bw = isCompact ? 18 : 20, bh = isCompact ? 15 : 17;
      ctx.beginPath();
      ctx.roundRect(icx - bw / 2 - 3, icy - bh / 2, bw, bh, 3);
      ctx.fillStyle = 'rgba(34, 16, 20, 0.95)';
      ctx.fill();
      ctx.strokeStyle = '#ff4458';
      ctx.lineWidth = 1.4;
      ctx.stroke();

      // Pantallita lateral
      ctx.fillStyle = 'rgba(255, 68, 88, 0.4)';
      ctx.fillRect(icx - bw / 2, icy - bh / 2 + 3, isCompact ? 6 : 7, isCompact ? 6 : 7);

      // Lente cónica de la cámara
      ctx.beginPath();
      ctx.moveTo(icx + bw / 2 - 2, icy - 3);
      ctx.lineTo(icx + bw / 2 + (isCompact ? 7 : 8), icy - (isCompact ? 7 : 8));
      ctx.lineTo(icx + bw / 2 + (isCompact ? 7 : 8), icy + (isCompact ? 7 : 8));
      ctx.lineTo(icx + bw / 2 - 2, icy + 3);
      ctx.closePath();
      ctx.fillStyle = '#ff4458';
      ctx.fill();

      // Punto rojo de grabación (REC)
      ctx.beginPath();
      ctx.arc(icx - bw / 2 + 2, icy - bh / 2 + 2.8, 1.6, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
    }
    ctx.restore();

    // 3. Textos (título, descripción, tags) con jerarquía vertical estricta
    const textX = iconX + iconBoxSize + (isCompact ? 12 : 16);
    const maxTextW = w - textX - (card.ribbon ? 44 : 34);

    const titleFontSize = isCompact ? 16.5 : 19.5;
    const descFontSize = isCompact ? 11 : 12;
    const descLineHeight = isCompact ? 14.5 : 16;
    const tagH = isCompact ? 16 : 18;

    // Calcular líneas reales de la descripción según el ancho disponible
    ctx.font = `400 ${descFontSize}px "Inter", system-ui, sans-serif`;
    const descLines = layoutText(ctx, card.desc, maxTextW);

    const titleH = titleFontSize + 1;
    const gapTitleDesc = isCompact ? 3 : 5;
    const descH = descLines.length * descLineHeight;
    const gapDescTags = isCompact ? 6 : 8;
    const totalContentH = titleH + gapTitleDesc + descH + gapDescTags + tagH;

    // Distribución vertical dinámica: NUNCA se tocan ni se solapan
    const startY = Math.max(8, Math.round((h - totalContentH) / 2));
    const titleY = startY;
    const descY = titleY + titleH + gapTitleDesc;
    const tagCenterY = descY + descH + gapDescTags + tagH / 2;

    // Título
    ctx.save();
    ctx.fillStyle = '#ffffff';
    ctx.font = `800 ${titleFontSize}px "Fraunces", Georgia, serif`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(card.title, textX, titleY);

    // Descripción
    ctx.fillStyle = '#9aa8a0';
    ctx.font = `400 ${descFontSize}px "Inter", system-ui, sans-serif`;
    ctx.textBaseline = 'top';
    for (let l = 0; l < descLines.length; l++) {
      ctx.fillText(descLines[l], textX, descY + l * descLineHeight);
    }
    ctx.restore();

    // Tags / Pastillas (siempre bajo la última línea de texto con separación garantizada)
    let tagX = textX;
    ctx.save();
    ctx.font = `600 ${isCompact ? 8.5 : 9.5}px "Orbitron", "Inter", sans-serif`;
    ctx.textBaseline = 'middle';

    for (const tag of card.tags) {
      const textMetrics = ctx.measureText(tag);
      const tagW = textMetrics.width + (isCompact ? 10 : 14);

      ctx.beginPath();
      ctx.roundRect(tagX, tagCenterY - tagH / 2, tagW, tagH, tagH / 2);
      ctx.fillStyle = tagBg;
      ctx.fill();
      ctx.strokeStyle = accentDim;
      ctx.lineWidth = 0.8;
      ctx.stroke();

      ctx.fillStyle = tagColor;
      ctx.textAlign = 'center';
      ctx.fillText(tag, tagX + tagW / 2, tagCenterY);

      tagX += tagW + (isCompact ? 5 : 6);
    }
    ctx.restore();

    // 4. Flecha (derecha)
    ctx.save();
    ctx.fillStyle = tagColor;
    ctx.font = `700 ${isCompact ? 18 : 20}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('↗', w - (isCompact ? 20 : 24), Math.round(h / 2) - 10);
    ctx.restore();

    // 5. Cinta "EN VIVO" (para Cámara)
    if (card.ribbon) {
      ctx.save();
      ctx.translate(w - 22, 24);
      ctx.rotate((34 * Math.PI) / 180);
      const rw = 96, rh = 21;
      ctx.fillStyle = '#d9a463';
      ctx.fillRect(-rw / 2, -rh / 2, rw, rh);
      ctx.strokeStyle = 'rgba(0,0,0,0.2)';
      ctx.lineWidth = 1;
      ctx.strokeRect(-rw / 2, -rh / 2, rw, rh);

      ctx.fillStyle = '#2b1700';
      ctx.font = '900 9.5px "Orbitron", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.letterSpacing = '1px';
      ctx.fillText('EN VIVO', 0, 0);
      ctx.restore();
    }
  }

  /* ---------- Definición de tarjetas de vidrio ---------- */
  const cards = [
    {
      sel: '#dropZone',
      isVid: true,
      title: 'Subir videos',
      desc: 'Sube un clip y crea tu versión Barsalitsuni offline.',
      tags: ['SIN SUBIR ARCHIVOS', 'MP4'],
      icon: '🎞️',
      ribbon: false,
      group: null,
      faceMesh: null,
      glassMesh: null,
      texCanvas: doc.createElement('canvas'),
      texture: null,
      press: 0,
      targetPress: 0,
      flight: {
        active: false,
        startTime: 0,
        u: 0,
        v: 0,
        returning: false,
        returnStartTime: 0,
        returnFrom: null,
        returnTimer: null
      },
      w: 0,
      h: 0,
      glassMaterial: new THREE.MeshPhysicalMaterial({
        color: BODY_VID,
        emissive: 0x050c07,
        emissiveIntensity: 0.25,
        roughness: 0.04,
        metalness: 0.05,
        transmission: 0.92,
        ior: 1.52,
        thickness: GLASS_DEPTH,
        attenuationColor: new THREE.Color(TINT_VID),
        attenuationDistance: 28,
        transparent: true,
        opacity: 0.78,
        reflectivity: 0.95,
        clearcoat: 1.0,
        clearcoatRoughness: 0.03
      })
    },
    {
      sel: 'a.mode-live',
      isVid: false,
      title: 'Cámara',
      desc: 'Preview vertical rápida y export re-renderizado en la calidad que elijas.',
      tags: ['PREVIEW BAJA', 'EXPORT 9:16'],
      icon: '📹',
      ribbon: true,
      group: null,
      faceMesh: null,
      glassMesh: null,
      texCanvas: doc.createElement('canvas'),
      texture: null,
      press: 0,
      targetPress: 0,
      flight: {
        active: false,
        startTime: 0,
        u: 0,
        v: 0,
        returning: false,
        returnStartTime: 0,
        returnFrom: null,
        returnTimer: null
      },
      w: 0,
      h: 0,
      glassMaterial: new THREE.MeshPhysicalMaterial({
        color: BODY_LIVE,
        emissive: 0x0c0406,
        emissiveIntensity: 0.25,
        roughness: 0.04,
        metalness: 0.05,
        transmission: 0.92,
        ior: 1.52,
        thickness: GLASS_DEPTH,
        attenuationColor: new THREE.Color(TINT_LIVE),
        attenuationDistance: 28,
        transparent: true,
        opacity: 0.78,
        reflectivity: 0.95,
        clearcoat: 1.0,
        clearcoatRoughness: 0.03
      })
    }
  ];

  /* ---------- Construcción de cada paralelepípedo 3D ---------- */
  function buildCard(card) {
    const el = doc.querySelector(card.sel);
    if (!el) return;

    const cs = getComputedStyle(el);
    const radius = parseFloat(cs.borderTopLeftRadius) || 22;

    const w = card.w;
    const h = card.h;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    // 1. Dibujar la textura de la cara frontal (ícono, textos, pastillas, ribbon)
    drawCardTexture(card.texCanvas, card, w, h, dpr);
    if (card.texture) card.texture.dispose();
    card.texture = new THREE.CanvasTexture(card.texCanvas);
    card.texture.colorSpace = THREE.SRGBColorSpace;
    card.texture.minFilter = THREE.LinearFilter;
    card.texture.magFilter = THREE.LinearFilter;

    // 2. Crear grupo 3D contenedor del paralelepípedo
    if (!card.group) {
      card.group = new THREE.Group();
      scene.add(card.group);
    }

    // 3. Cara frontal con el diseño impreso
    const faceGeo = new THREE.PlaneGeometry(w, h);
    const faceMat = new THREE.MeshBasicMaterial({
      map: card.texture,
      transparent: true,
      opacity: 0.98
    });
    if (card.faceMesh) {
      card.group.remove(card.faceMesh);
      card.faceMesh.geometry.dispose();
      card.faceMesh.material.dispose();
    }
    card.faceMesh = new THREE.Mesh(faceGeo, faceMat);
    card.faceMesh.position.set(0, 0, 0.2); // Justo en la cara frontal z=0
    card.group.add(card.faceMesh);

    // 4. Cuerpo de vidrio 3D extruido con bisel pulido
    const innerW = Math.max(12, w - BEVEL_SIZE * 2);
    const innerH = Math.max(12, h - BEVEL_SIZE * 2);
    const innerR = Math.max(1, radius - BEVEL_SIZE);
    const shape = createRoundedRectShape(innerW, innerH, innerR);

    const glassGeo = new THREE.ExtrudeGeometry(shape, {
      depth: GLASS_DEPTH,
      bevelEnabled: true,
      bevelSegments: 4,
      steps: 1,
      bevelSize: BEVEL_SIZE,
      bevelThickness: BEVEL_SIZE
    });

    // Desplazar en Z para que la cara frontal quede en Z = 0 y el cuerpo vaya hacia Z negativo (profundidad)
    glassGeo.translate(0, 0, -(GLASS_DEPTH + BEVEL_SIZE));

    if (card.glassMesh) {
      card.group.remove(card.glassMesh);
      card.glassMesh.geometry.dispose();
    }
    card.glassMesh = new THREE.Mesh(glassGeo, card.glassMaterial);
    card.group.add(card.glassMesh);
  }

  /* ---------- Redimensión de pantalla ---------- */
  let viewportW = 0;
  let viewportH = 0;

  function resize() {
    const cw = window.innerWidth;
    const ch = window.innerHeight;
    if (!cw || !ch) return;

    viewportW = cw;
    viewportH = ch;

    renderer.setSize(cw, ch, false);

    for (const card of cards) {
      const el = doc.querySelector(card.sel);
      if (el) {
        const r = el.getBoundingClientRect();
        card.w = Math.round(r.width);
        card.h = Math.round(r.height);
        buildCard(card);
      }
    }
  }

  /* ---------- Física de vuelo espacial idéntica a producción (barsalitsuni.vercel.app) ---------- */
  const FLIGHT_MS = 3600;
  const RETURN_MS = 720;

  function cubicBezier(p1x, p1y, p2x, p2y) {
    function cx(t) { return 3 * p1x * (1 - t) * (1 - t) * t + 3 * p2x * (1 - t) * t * t + t * t * t; }
    function cy(t) { return 3 * p1y * (1 - t) * (1 - t) * t + 3 * p2y * (1 - t) * t * t + t * t * t; }
    function solveT(x) {
      let t = x;
      for (let i = 0; i < 8; i++) {
        let xEst = cx(t);
        let diff = xEst - x;
        if (Math.abs(diff) < 1e-4) return t;
        let dxdt = 3 * p1x * (1 - t) * (1 - t) + 6 * (p2x - p1x) * (1 - t) * t + 3 * (1 - p2x) * t * t;
        if (Math.abs(dxdt) < 1e-5) break;
        t -= diff / dxdt;
      }
      return Math.max(0, Math.min(1, t));
    }
    return function(x) {
      if (x <= 0) return 0;
      if (x >= 1) return 1;
      return cy(solveT(x));
    };
  }

  const easeFlight = cubicBezier(0.18, 0.06, 0.16, 1);
  const easeReturn = cubicBezier(0.2, 1.15, 0.3, 1);

  function clamp(v, a, b) {
    return v < a ? a : v > b ? b : v;
  }
  function lerp(a, b, t) {
    return a + (b - a) * t;
  }

  function getFlightParams(u, v, q) {
    const dx = clamp(u * 34, -34, 34);
    const dy = clamp(86 + v * 14, 70, 104);
    const rx = clamp(-v * 15, -18, 18);
    const ry = clamp(u * 20, -24, 24);
    const rz = clamp(u * 8 + v * 4, -12, 12);

    const kfs = [
      { offset: 0.00, dx: 0,         dy: 0,         dz: 0,   rx: 0,         ry: 0,         rz: 0,         scale: 1.00, opacity: 1.00 },
      { offset: 0.14, dx: dx * 0.18, dy: 8,         dz: 42,  rx: rx * 0.25, ry: ry * 0.25, rz: rz * 0.20, scale: 0.97, opacity: 1.00 },
      { offset: 0.52, dx: dx * 0.58, dy: dy * 0.48, dz: 230, rx: rx * 0.65, ry: ry * 0.65, rz: rz * 0.60, scale: 0.86, opacity: 0.86 },
      { offset: 0.82, dx: dx,        dy: dy,        dz: 520, rx: rx,        ry: ry,        rz: rz,        scale: 0.68, opacity: 0.28 },
      { offset: 1.00, dx: dx * 1.05, dy: dy * 1.03, dz: 720, rx: rx * 1.10, ry: ry * 1.10, rz: rz * 1.10, scale: 0.54, opacity: 0.03 }
    ];

    if (q <= 0) return kfs[0];
    if (q >= 1) return kfs[kfs.length - 1];

    let k = 0;
    for (let i = 0; i < kfs.length - 1; i++) {
      if (q >= kfs[i].offset && q <= kfs[i + 1].offset) {
        k = i;
        break;
      }
    }

    const kfA = kfs[k];
    const kfB = kfs[k + 1];
    const f = (q - kfA.offset) / (kfB.offset - kfA.offset);

    return {
      dx: lerp(kfA.dx, kfB.dx, f),
      dy: lerp(kfA.dy, kfB.dy, f),
      dz: lerp(kfA.dz, kfB.dz, f),
      rx: lerp(kfA.rx, kfB.rx, f),
      ry: lerp(kfA.ry, kfB.ry, f),
      rz: lerp(kfA.rz, kfB.rz, f),
      scale: lerp(kfA.scale, kfB.scale, f),
      opacity: lerp(kfA.opacity, kfB.opacity, f)
    };
  }

  /* ---------- Lanzador de vuelo físico al hacer click/tap ---------- */
  function triggerCardFlight(card, e) {
    const el = doc.querySelector(card.sel);
    if (!el || card.flight.active) return;
    const r = el.getBoundingClientRect();
    const cx = e.clientX !== undefined ? e.clientX : (e.touches && e.touches[0] ? e.touches[0].clientX : r.left + r.width / 2);
    const cy = e.clientY !== undefined ? e.clientY : (e.touches && e.touches[0] ? e.touches[0].clientY : r.top + r.height / 2);

    card.baseCx = (r.left + r.width / 2) - viewportW / 2;
    card.baseCy = -((r.top + r.height / 2) - viewportH / 2);

    const u = clamp(((cx - r.left) / r.width - 0.5) * 2, -1, 1);
    const v = clamp(((cy - r.top) / r.height - 0.5) * 2, -1, 1);

    card.flight.active = true;
    card.flight.returning = false;
    card.flight.startTime = performance.now();
    card.flight.u = u;
    card.flight.v = v;
    card.flight.returnFrom = null;

    if (card.isVid) {
      // Subir videos: abre selector inmediatamente
      const inp = doc.getElementById('videoInput');
      setTimeout(() => {
        if (inp) inp.click();
      }, 100);

      // Si el selector se cancela y se regresa a la ventana, retorno elástico
      const onFocus = () => {
        setTimeout(() => {
          if (!inp.value && card.flight.active && !card.flight.returning) {
            returnCardFlight(card);
          }
        }, 320);
        window.removeEventListener('focus', onFocus);
      };
      window.addEventListener('focus', onFocus);

      if (card.flight.returnTimer) clearTimeout(card.flight.returnTimer);
      card.flight.returnTimer = setTimeout(() => {
        if (card.flight.active && !card.flight.returning && doc.visibilityState !== 'hidden') {
          returnCardFlight(card);
        }
      }, FLIGHT_MS + 700);

    } else {
      // Cámara: vuelo hacia el horizonte y navegación
      setTimeout(() => {
        window.location.assign('realtime.html');
      }, FLIGHT_MS * 0.78);
    }
  }

  function returnCardFlight(card) {
    if (!card.flight.active || card.flight.returning) return;
    card.flight.returning = true;
    card.flight.returnStartTime = performance.now();
    card.flight.returnFrom = {
      x: card.group.position.x,
      y: card.group.position.y,
      z: card.group.position.z,
      rx: card.group.rotation.x,
      ry: card.group.rotation.y,
      rz: card.group.rotation.z,
      scale: card.group.scale.x,
      opacity: card.faceMesh ? card.faceMesh.material.opacity : 1.0
    };
  }

  /* ---------- Sincronización de posición con el botón DOM ---------- */
  function updateCard(card, W, H, ex, ey) {
    const el = doc.querySelector(card.sel);
    if (!el || !card.group) return;

    card.group.visible = true;

    const baseRotX = (ey / EYE_D) * 0.22;
    const baseRotY = -(ex / EYE_D) * 0.22;

    if (card.flight.active) {
      const now = performance.now();
      if (!card.flight.returning) {
        const elapsed = now - card.flight.startTime;
        const p = Math.min(1, elapsed / FLIGHT_MS);
        const q = easeFlight(p);
        const st = getFlightParams(card.flight.u, card.flight.v, q);

        const fx = card.baseCx + st.dx;
        // En Three.js +Y es arriba (hacia el cielo/horizonte, como -dy en CSS de producción)
        const fy = card.baseCy + st.dy;
        const fz = -st.dz;
        card.group.position.set(fx, fy, fz);

        const deg2rad = Math.PI / 180;
        const rotX = baseRotX - st.rx * deg2rad;
        const rotY = baseRotY + st.ry * deg2rad;
        const rotZ = -st.rz * deg2rad;
        card.group.rotation.set(rotX, rotY, rotZ);

        card.group.scale.set(st.scale, st.scale, st.scale);

        if (card.faceMesh) card.faceMesh.material.opacity = st.opacity * 0.98;
        card.glassMaterial.opacity = st.opacity * 0.78;
      } else {
        const elapsed = now - card.flight.returnStartTime;
        const p = Math.min(1, elapsed / RETURN_MS);
        const ease = easeReturn(p);
        const from = card.flight.returnFrom;

        const fx = lerp(from.x, card.baseCx, ease);
        const fy = lerp(from.y, card.baseCy, ease);
        const fz = lerp(from.z, 0, ease);
        card.group.position.set(fx, fy, fz);

        const rotX = lerp(from.rx, baseRotX, ease);
        const rotY = lerp(from.ry, baseRotY, ease);
        const rotZ = lerp(from.rz, 0, ease);
        card.group.rotation.set(rotX, rotY, rotZ);

        const sc = lerp(from.scale, 1.0, ease);
        card.group.scale.set(sc, sc, sc);

        const op = lerp(from.opacity, 0.98, Math.min(1, ease));
        if (card.faceMesh) card.faceMesh.material.opacity = op;
        card.glassMaterial.opacity = (op / 0.98) * 0.78;

        if (p >= 1) {
          card.flight.active = false;
          card.flight.returning = false;
        }
      }
    } else {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) return;

      const cx = (r.left + r.width / 2) - W / 2;
      const cy = -((r.top + r.height / 2) - H / 2);
      card.baseCx = cx;
      card.baseCy = cy;

      card.press += (card.targetPress - card.press) * 0.24;
      card.group.position.set(cx, cy, -card.press * 12);
      card.group.scale.set(1, 1, 1);
      card.group.rotation.set(baseRotX, baseRotY, 0);

      if (card.faceMesh) card.faceMesh.material.opacity = 0.98;
      card.glassMaterial.opacity = 0.78;
    }
  }

  /* ---------- Render Loop ---------- */
  function render() {
    requestAnimationFrame(render);
    if (doc.hidden) return;

    const isActive = startView.classList.contains('active');
    if (!isActive) {
      canvas.style.setProperty('display', 'none', 'important');
      canvas.style.setProperty('visibility', 'hidden', 'important');
      canvas.setAttribute('data-hidden', 'true');
      canvas.classList.add('pl-hidden');
      if (renderer) renderer.clear();
      return;
    }

    canvas.removeAttribute('data-hidden');
    canvas.classList.remove('pl-hidden');
    canvas.style.removeProperty('display');
    canvas.style.removeProperty('visibility');
    canvas.style.display = 'block';

    const W = viewportW;
    const H = viewportH;
    if (!W || !H) return;

    // Obtener desplazamiento del ojo desde el acelerómetro o mouse de physical-ui.js
    const eye = window.PhysicalUI && window.PhysicalUI.eye
      ? window.PhysicalUI.eye()
      : [0, 0];

    const ex = Math.max(-MAX_EYE, Math.min(MAX_EYE, eye[0] * PARALLAX));
    const ey = Math.max(-MAX_EYE, Math.min(MAX_EYE, -eye[1] * PARALLAX));

    // Cámara con proyección fuera de eje (Off-Axis Perspective):
    camera.position.set(ex, ey, EYE_D);
    camera.rotation.set(0, 0, 0);
    camera.updateMatrixWorld();

    const near = 10;
    const far = EYE_D + 2500;
    const s = near / EYE_D;
    camera.projectionMatrix.makePerspective(
      (-W / 2 - ex) * s,
      ( W / 2 - ex) * s,
      ( H / 2 - ey) * s,
      (-H / 2 - ey) * s,
      near,
      far
    );
    camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();

    // La luz puntual acompaña el ojo para iluminar los cantos expuestos por la rotación
    eyeLight.position.set(ex * 1.2, ey * 1.2, EYE_D * 0.6);

    for (const card of cards) {
      updateCard(card, W, H, ex, ey);
    }

    renderer.render(scene, camera);
  }

  /* ---------- Arranque ---------- */
  function setup() {
    try {
      resize();
      window.addEventListener('resize', resize, { passive: true });

      cards.forEach((card) => {
        const el = doc.querySelector(card.sel);
        if (!el) return;
        // El vuelo físico despega de inmediato en pointerdown (primer contacto táctil o clic)
        el.addEventListener('pointerdown', (e) => {
          card.targetPress = 1;
          triggerCardFlight(card, e);
        }, { passive: true });
        el.addEventListener('pointerup', () => { card.targetPress = 0; }, { passive: true });
        el.addEventListener('pointercancel', () => { card.targetPress = 0; }, { passive: true });
        el.addEventListener('pointerleave', () => { card.targetPress = 0; }, { passive: true });

        // Respaldo para navegadores o eventos sintéticos
        el.addEventListener('click', (e) => {
          triggerCardFlight(card, e);
        }, { passive: true });
      });

      render();
      doc.documentElement.classList.add('has-glass-3d');
    } catch (err) {
      enableFallback('Error en setup(): ' + (err && err.message));
    }
  }

  if (doc.readyState === 'loading') {
    doc.addEventListener('DOMContentLoaded', () => setTimeout(setup, 0));
  } else {
    setTimeout(setup, 0);
  }
})();
