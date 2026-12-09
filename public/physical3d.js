/* =====================================================================
   BARSALITSUNI - Motor fisico 3D (compartido por index.html y realtime.html)
   - Transiciones 3D entre menus (capas que se hunden / emergen con profundidad)
   - El boton pulsado sale volando lentamente (fantasma sin clipping)
   - Inclinacion por acelerometro/giroscopio con resorte + sacudidas
   - Fallback de mouse en escritorio
   Reglas de la camara: NUNCA transforma #cvwrap, canvas ni <video>; se pausa al
   grabar/exportar; y duerme (0 frames) cuando no hay movimiento.
   ===================================================================== */
(function () {
  'use strict';
  if (window.P3D) return;

  var doc = document, body = doc.body;
  var IS_INDEX = !!doc.getElementById('app');
  var IS_RT = !!doc.getElementById('glCanvas');
  if (!IS_INDEX && !IS_RT) return;
  body.classList.add(IS_INDEX ? 'p3d-index' : 'p3d-rt');

  var REDUCED = !!(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
  var CAN_ANIM = typeof Element.prototype.animate === 'function';
  var PERSP = 900;
  var FROM_KEY = 'p3d-from';
  var SPRING = 'cubic-bezier(.2,1.15,.3,1)';
  var leaving = false;

  function $(id) { return doc.getElementById(id); }
  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function T(y, z, rx, ry) {
    return 'perspective(' + PERSP + 'px) translate3d(0,' + y + 'px,' + z + 'px) rotateX(' + rx + 'deg) rotateY(' + ry + 'deg)';
  }
  function isVisible(el) {
    return !!el && (el.offsetParent !== null || getComputedStyle(el).position === 'fixed');
  }

  /* ------------------------------------------------------------------
     Etiquetado de piezas con relieve (solo generador)
     ------------------------------------------------------------------ */
  if (IS_INDEX) {
    var P3D_SEL = '.mode-card,.card,.steps > div,.trimmer-card,.keepalive-banner,.btn,.preset-card,.control-item';
    Array.prototype.forEach.call(doc.querySelectorAll(P3D_SEL), function (el) { el.classList.add('p3d'); });
    // iOS solo activa :active si hay un touchstart escuchando
    doc.addEventListener('touchstart', function () {}, { passive: true });
  }

  /* ------------------------------------------------------------------
     Capas de cada pantalla
     ------------------------------------------------------------------ */
  function activeView() { return doc.querySelector('#app > .view.active'); }
  function viewLayers(v) {
    return Array.prototype.filter.call(v.children, isVisible);
  }
  function rtLayers() {
    var ids = ['hdr', 'sidebar', 'simVUWrap', 'simControls', 'realtimePreviewNotice', 'postRecordBar'];
    var out = [];
    ids.forEach(function (id) { var e = $(id); if (isVisible(e)) out.push(e); });
    return out;
  }
  function pageLayers() {
    if (IS_INDEX) { var v = activeView(); return v ? viewLayers(v) : []; }
    return rtLayers();
  }

  /* ------------------------------------------------------------------
     Resorte de inclinacion (acelerometro / mouse)
     ------------------------------------------------------------------ */
  var S = { x: 0, y: 0, vx: 0, vy: 0, tx: 0, ty: 0, rx: 0, ry: 0 };
  var K = 120, C = 14, MAX_X = 7, MAX_Y = 9;
  var raf = 0, last = 0, applied = [];

  function tiltTargets() {
    if (IS_INDEX) {
      var v = activeView();
      if (!v || v.id === 'view-processing') return [];
      return viewLayers(v).filter(function (el) {
        return !el.matches('.video-box,.youtube-player-shell');
      });
    }
    var out = [], em = $('exportModal'), pm = $('cameraPermission');
    if (pm && pm.classList.contains('open') && $('cameraPermissionBox')) out.push($('cameraPermissionBox'));
    if (em && em.classList.contains('open') && $('exportBox')) out.push($('exportBox'));
    return out;
  }

  function isPaused() {
    if (REDUCED || doc.hidden || leaving) return true;
    if (IS_INDEX) { var v = activeView(); return !v || v.id === 'view-processing'; }
    var rec = $('recIndicator'), rp = $('renderProgress');
    if (rec && rec.classList.contains('active')) return true;     // grabando: sin movimiento
    if (rp && rp.offsetParent !== null) return true;               // exportando: sin movimiento
    return false;
  }

  function applyTilt() {
    var targets = tiltTargets();
    applied.forEach(function (el) { if (targets.indexOf(el) < 0) el.style.transform = ''; });
    var t = 'perspective(' + PERSP + 'px) rotateX(' + S.rx.toFixed(2) + 'deg) rotateY(' + S.ry.toFixed(2) + 'deg)';
    targets.forEach(function (el) { el.style.transform = t; });
    applied = targets;
  }

  function resetTilt() {
    S.x = S.y = S.vx = S.vy = S.tx = S.ty = S.rx = S.ry = 0;
    applied.forEach(function (el) { el.style.transform = ''; });
    applied = [];
  }

  function syncTilt() {
    if (isPaused()) resetTilt(); else applyTilt();
  }

  function frame(t) {
    raf = 0;
    if (isPaused()) { resetTilt(); return; }
    var dt = clamp((t - last) / 1000, 0.004, 0.034); last = t;
    S.vx += ((S.tx - S.x) * K - S.vx * C) * dt;
    S.vy += ((S.ty - S.y) * K - S.vy * C) * dt;
    S.x += S.vx * dt; S.y += S.vy * dt;
    S.ry = S.x * MAX_Y; S.rx = -S.y * MAX_X;
    applyTilt();
    var energy = Math.abs(S.vx) + Math.abs(S.vy) + Math.abs(S.tx - S.x) + Math.abs(S.ty - S.y);
    if (energy > 0.002) raf = requestAnimationFrame(frame);   // si no, duerme: 0 costo en reposo
  }

  function wake() {
    if (raf || isPaused()) return;
    if (IS_RT && !tiltTargets().length) return;               // en camara solo hay tilt con modales abiertos
    last = performance.now();
    raf = requestAnimationFrame(frame);
  }

  function setTarget(x, y) {
    x = Math.round(clamp(x, -1, 1) * 100) / 100;
    y = Math.round(clamp(y, -1, 1) * 100) / 100;
    if (Math.abs(x - S.tx) < 0.004 && Math.abs(y - S.ty) < 0.004) return;
    S.tx = x; S.ty = y; wake();
  }

  /* ---------- Sensores ---------- */
  var hasSensor = false, cal = null, sensorsOn = false;

  function onOrientation(e) {
    if (e.beta == null || e.gamma == null) return;            // escritorio dispara un evento vacio
    hasSensor = true;
    if (!cal) cal = { b: e.beta, g: e.gamma };
    // Neutro que deriva lento: sirve en cualquier postura sin acumular sesgo
    cal.b += (e.beta - cal.b) * 0.004;
    cal.g += (e.gamma - cal.g) * 0.004;
    var dx = e.gamma - cal.g, dy = e.beta - cal.b;
    var a = (screen.orientation && screen.orientation.angle) || 0, tmp;
    if (a === 90) { tmp = dx; dx = dy; dy = -tmp; }
    else if (a === 270 || a === -90) { tmp = dx; dx = -dy; dy = tmp; }
    else if (a === 180) { dx = -dx; dy = -dy; }
    setTarget(dx / 24, dy / 24);
  }

  var lastJolt = 0;
  function onMotion(e) {
    var a = e.acceleration;
    if (!a || a.x == null) return;
    var m = Math.sqrt(a.x * a.x + a.y * a.y + a.z * a.z), now = performance.now();
    if (m > 14 && now - lastJolt > 220) {                      // sacudida: las placas se bambolean
      lastJolt = now;
      S.vx += clamp(-a.x / 18, -1, 1) * 7;
      S.vy += clamp(a.y / 18, -1, 1) * 7;
      wake();
    }
  }

  function attachSensors() {
    if (sensorsOn) return; sensorsOn = true;
    window.addEventListener('deviceorientation', onOrientation, { passive: true });
    window.addEventListener('devicemotion', onMotion, { passive: true });
    if (screen.orientation && screen.orientation.addEventListener) {
      screen.orientation.addEventListener('change', function () { cal = null; });
    }
  }

  function initSensors() {
    if (REDUCED) return;
    var DO = window.DeviceOrientationEvent, DM = window.DeviceMotionEvent;
    if (DO && typeof DO.requestPermission === 'function') {
      // iOS: el permiso se pide con el primer toque
      doc.addEventListener('pointerdown', function ask() {
        doc.removeEventListener('pointerdown', ask, true);
        Promise.resolve(DO.requestPermission()).then(function (s) {
          if (s === 'granted') attachSensors();
        }).catch(function () {});
        if (DM && typeof DM.requestPermission === 'function') {
          Promise.resolve(DM.requestPermission()).catch(function () {});
        }
      }, true);
    } else if (DO) {
      attachSensors();
    }
  }

  /* ---------- Mouse (solo si no hay sensores) ---------- */
  function initPointer() {
    if (REDUCED || !window.matchMedia || !matchMedia('(pointer:fine)').matches) return;
    window.addEventListener('pointermove', function (e) {
      if (hasSensor || e.pointerType !== 'mouse') return;
      setTarget(((e.clientX / innerWidth) - 0.5) * 1.3, ((e.clientY / innerHeight) - 0.5) * 1.3);
    }, { passive: true });
    doc.documentElement.addEventListener('mouseleave', function () { if (!hasSensor) setTarget(0, 0); });
  }

  /* ------------------------------------------------------------------
     Animaciones de capas (entrada / salida)
     ------------------------------------------------------------------ */
  function enterLayers(list, spec) {
    if (!CAN_ANIM || REDUCED) return;
    list.forEach(function (el, i) {
      el.animate([
        { transform: T(spec.y, spec.z, spec.rx, 0), opacity: 0 },
        { transform: T(0, 0, S.rx, S.ry), opacity: 1 }
      ], { duration: spec.d, delay: (spec.delay || 0) + i * (spec.stagger || 60), easing: spec.e || SPRING, fill: 'backwards' });
    });
  }

  function exitLayers(list, spec) {
    if (!CAN_ANIM || REDUCED || !list.length) return Promise.resolve();
    var anims = list.map(function (el, i) {
      return el.animate([
        { transform: T(0, 0, S.rx, S.ry), opacity: 1 },
        { transform: T(spec.y, spec.z, spec.rx, 0), opacity: 0 }
      ], { duration: spec.d, delay: i * (spec.stagger || 35), easing: 'cubic-bezier(.45,0,.85,.45)', fill: 'forwards' });
    });
    return Promise.all(anims.map(function (a) { return a.finished.catch(function () {}); })).then(function () {
      anims.forEach(function (a) { try { a.cancel(); } catch (_) {} });
    });
  }

  /* ------------------------------------------------------------------
     Boton que sale volando lentamente (clon en escenario sin clipping)
     ------------------------------------------------------------------ */
  var stage = null, hiddenByGhost = [];
  function getStage() {
    if (!stage) { stage = doc.createElement('div'); stage.id = 'p3d-stage'; stage.setAttribute('aria-hidden', 'true'); body.appendChild(stage); }
    return stage;
  }

  function flyGhost(el, rect) {
    if (!CAN_ANIM || REDUCED || !el || !rect || !rect.width) return;
    var g = el.cloneNode(true);
    g.removeAttribute('id'); g.removeAttribute('href'); g.removeAttribute('onclick');
    Array.prototype.forEach.call(g.querySelectorAll('[id]'), function (n) { n.removeAttribute('id'); });
    g.setAttribute('aria-hidden', 'true'); g.tabIndex = -1;
    var s = g.style;
    s.left = rect.left + 'px'; s.top = rect.top + 'px';
    s.width = rect.width + 'px'; s.height = rect.height + 'px';
    s.boxSizing = 'border-box'; s.transform = 'none';
    getStage().appendChild(g);
    el.style.visibility = 'hidden';
    hiddenByGhost.push(el);
    var big = rect.width > 260;
    var z1 = big ? 120 : 220, z2 = big ? 240 : 480;
    var a = g.animate([
      { transform: 'translate3d(0,0,0) rotateX(0deg) scale(1)', opacity: 1, offset: 0 },
      { transform: 'translate3d(0,-10px,' + (z1 * .35) + 'px) rotateX(-5deg) scale(1.01)', opacity: 1, offset: .22 },
      { transform: 'translate3d(0,-46px,' + z1 + 'px) rotateX(-14deg) rotateZ(-1.5deg) scale(1.02)', opacity: .95, offset: .55 },
      { transform: 'translate3d(0,-110px,' + z2 + 'px) rotateX(-28deg) rotateZ(-3deg) scale(1.04)', opacity: 0, offset: 1 }
    ], { duration: 1100, easing: 'cubic-bezier(.25,.6,.3,1)', fill: 'forwards' });
    var done = function () { if (g.parentNode) g.parentNode.removeChild(g); };
    a.finished.then(done, done);
  }

  function restoreHidden() {
    hiddenByGhost.forEach(function (el) { el.style.visibility = ''; });
    hiddenByGhost = [];
  }

  /* Ultimo elemento pulsado (para saber que boton debe volar) */
  var lastPress = null;
  var PRESS_SEL = IS_INDEX
    ? '.btn,.mode-card,button.pill,.icon-btn'
    : '.back-home,.hdrBtn,.simBtn,#cameraSwitch,#postExportBtn,.share-btn,.btn';
  function rememberPress(e) {
    var el = e.target && e.target.closest ? e.target.closest(PRESS_SEL) : null;
    if (!el) return;
    lastPress = { el: el, rect: el.getBoundingClientRect(), t: performance.now(), used: false };
  }
  doc.addEventListener('pointerdown', rememberPress, true);
  doc.addEventListener('click', function (e) {
    if (e.detail === 0 && (!lastPress || performance.now() - lastPress.t > 300)) rememberPress(e);   // teclado
  }, true);

  /* ------------------------------------------------------------------
     Transicion entre vistas del generador
     ------------------------------------------------------------------ */
  var ORDER = { 'view-start': 0, 'view-camera': 1, 'view-edit': 1, 'view-processing': 2, 'view-result': 3 };

  function hookSwitchView() {
    var orig = window.switchView;
    if (typeof orig !== 'function') return;
    window.switchView = function (name) {
      var prev = activeView(), next = $('view-' + name);
      if (!prev || !next || prev === next || REDUCED || !CAN_ANIM) {
        var r0 = orig.apply(this, arguments);
        if (prev !== next) syncTilt();
        return r0;
      }
      var prevLayers = viewLayers(prev).map(function (el) { return el; });
      prev.classList.add('p3d-out');
      var r = orig.apply(this, arguments);       // aplica estado, pausa videos, etc.
      syncTilt();                                // la inclinacion actual pasa a las capas nuevas

      var dir = (ORDER[next.id] || 0) >= (ORDER[prev.id] || 0) ? 1 : -1;
      var press = (lastPress && !lastPress.used && performance.now() - lastPress.t < 2500 && prev.contains(lastPress.el)) ? lastPress : null;
      if (press) { press.used = true; flyGhost(press.el, press.rect); }

      exitLayers(prevLayers, { y: -40 * dir, z: -260, rx: 14 * dir, d: 480, stagger: 35 }).then(function () {
        prev.classList.remove('p3d-out');
        restoreHidden();
      });
      enterLayers(viewLayers(next), { y: 60 * dir, z: -380, rx: -16 * dir, d: 820, delay: 140, stagger: 70 });
      return r;
    };
  }

  /* ------------------------------------------------------------------
     Salir de la pagina (generador <-> camara) con la misma coreografia
     ------------------------------------------------------------------ */
  function recordingOrExporting() {
    if (!IS_RT) return false;
    var rec = $('recIndicator'), em = $('exportModal');
    return !!((rec && rec.classList.contains('active')) || (em && em.classList.contains('open')));
  }

  function hookLinks() {
    var sel = IS_INDEX ? 'a.mode-live' : 'a.back-home';
    doc.addEventListener('click', function (e) {
      var a = e.target.closest ? e.target.closest(sel) : null;
      if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      if (REDUCED || !CAN_ANIM || leaving || recordingOrExporting()) return;
      e.preventDefault();
      leaving = true;
      body.classList.add('p3d-leaving');
      resetTilt();
      try { sessionStorage.setItem(FROM_KEY, IS_INDEX ? 'index' : 'rt'); } catch (_) {}
      var href = a.href;
      flyGhost(a, a.getBoundingClientRect());
      exitLayers(pageLayers(), { y: -50, z: -320, rx: 14, d: 520, stagger: 40 });
      setTimeout(function () { location.href = href; }, 640);
    }, true);
  }

  /* ------------------------------------------------------------------
     Camara: ventanas que emergen en 3D (nunca el canvas)
     ------------------------------------------------------------------ */
  function popIn(box) {
    if (!box || !CAN_ANIM || REDUCED) return;
    box.animate([
      { transform: T(60, -340, -20, 10), opacity: 0 },
      { transform: T(0, 0, 0, 0), opacity: 1 }
    ], { duration: 720, easing: SPRING, fill: 'backwards' });
  }

  function watchModal(modalId, boxId) {
    var m = $(modalId), b = $(boxId);
    if (!m || !b || !window.MutationObserver) return;
    var was = m.classList.contains('open');
    if (was) popIn(b);
    new MutationObserver(function () {
      var now = m.classList.contains('open');
      if (now && !was) popIn(b);
      was = now;
      if (now) wake();
    }).observe(m, { attributes: true, attributeFilter: ['class'] });
  }

  /* ------------------------------------------------------------------
     Arranque
     ------------------------------------------------------------------ */
  function cameFrom() {
    var v = null;
    try { v = sessionStorage.getItem(FROM_KEY); sessionStorage.removeItem(FROM_KEY); } catch (_) {}
    return v;
  }

  function firstEnter() {
    var from = cameFrom();
    var spec = from
      ? { y: 70, z: -520, rx: -18, d: 950, delay: 60, stagger: 80 }   // llegada desde otra pagina
      : { y: 50, z: -380, rx: -14, d: 850, delay: 0, stagger: 70 };
    enterLayers(pageLayers(), spec);
  }

  function boot() {
    if (IS_INDEX) hookSwitchView();
    hookLinks();
    initSensors();
    initPointer();
    if (IS_RT) {
      watchModal('exportModal', 'exportBox');
      watchModal('cameraPermission', 'cameraPermissionBox');
    }
    firstEnter();
  }

  window.addEventListener('pageshow', function (e) {
    if (!e.persisted) return;                  // volver con el boton "atras" (bfcache)
    leaving = false; body.classList.remove('p3d-leaving');
    restoreHidden();
    if (stage) stage.innerHTML = '';
    firstEnter();
  });
  doc.addEventListener('visibilitychange', function () { if (!doc.hidden) wake(); });

  window.P3D = { wake: wake, pause: resetTilt };
  boot();
})();
