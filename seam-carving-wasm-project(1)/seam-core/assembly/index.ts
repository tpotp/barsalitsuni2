// Seam-carving kernels. Everything works on raw linear-memory pointers laid
// out by the JS wrapper (seam-carving-core.js); there is no managed heap here.
//
// Layout conventions
//   lum   : u8  per pixel, row-major, stride = current width
//   rgba  : u32 per pixel (4 bytes R,G,B,A), row-major, stride = current width
//   cost  : i32 per pixel, same stride as lum
//   seam  : i32 per row (one x per row)
//   table : i32, [row * K + seamIndex]  (removal record, replayed once at the end)
//
// The horizontal-seam path is run by the wrapper on *transposed* lum/rgba, so
// every kernel here only needs the vertical (row-by-row) formulation:
//   findSeamH(lum, w, h)  ==  findSeamV(transpose(lum), h, w)   (bit-exact)

@inline function absd(a: i32, b: i32): i32 {
  return a > b ? a - b : b - a;
}

@inline function ld8(p: usize): i32 {
  return <i32>load<u8>(p);
}

// ---------------------------------------------------------------------------
// luminance  (same formula as lumOf in the JS core)
// ---------------------------------------------------------------------------
export function lumFromRgba(src: usize, dst: usize, n: i32): void {
  for (let i = 0; i < n; i++) {
    const j = src + (<usize>i << 2);
    store<u8>(dst + <usize>i, <u8>((ld8(j) * 77 + ld8(j + 1) * 150 + ld8(j + 2) * 29) >> 8));
  }
}

// ---------------------------------------------------------------------------
// forward-energy DP over 4 adjacent columns (SIMD building block)
//   best = delta + min(c, cl + upLeft, cr + upRight)  ==  JS min(c+d, cl+d+ul, cr+d+ur)
// ---------------------------------------------------------------------------
@inline function group4(prow: usize, crow: usize, x: i32, d4: v128, ul4: v128, ur4: v128): void {
  const p = prow + (<usize>x << 2);
  const c = v128.load(p);
  const cl = v128.load(p - 4);
  const cr = v128.load(p + 4);
  const best = i32x4.add(
    d4,
    i32x4.min_s(c, i32x4.min_s(i32x4.add(cl, ul4), i32x4.add(cr, ur4)))
  );
  v128.store(crow + (<usize>x << 2), best);
}

@inline function absdiffU8(a: v128, b: v128): v128 {
  return i8x16.sub(i8x16.max_u(a, b), i8x16.min_u(a, b));
}

// Forward-energy DP + backtrack. Writes the seam (one x per row) into `seam`.
// Tie-breaking is identical to the JS reference (first minimum on the bottom
// row; backtrack prefers straight, then left, then right, strict '<').
export function findSeam(lum: usize, cost: usize, seam: usize, W: i32, H: i32): void {
  if (W == 1) {
    for (let y = 0; y < H; y++) store<i32>(seam + (<usize>y << 2), 0);
    return;
  }
  const lastX = W - 1;
  const rowBytes = <usize>W << 2;

  for (let x = 0; x < W; x++) store<i32>(cost + (<usize>x << 2), ld8(lum + <usize>x));

  for (let y = 1; y < H; y++) {
    const lrow: usize = lum + <usize>(y * W);
    const urow: usize = lrow - <usize>W;
    const crow: usize = cost + (<usize>(y * W) << 2);
    const prow: usize = crow - rowBytes;

    // left edge
    {
      const right0 = ld8(lrow + 1);
      const delta0 = absd(right0, ld8(lrow));
      const up0 = ld8(urow);
      let best0 = load<i32>(prow) + delta0;
      const rc0 = load<i32>(prow + 4) + delta0 + absd(up0, right0);
      if (rc0 < best0) best0 = rc0;
      store<i32>(crow, best0);
    }

    let x = 1;

    if (ASC_FEATURE_SIMD) {
      // 16 columns per iteration; needs columns x..x+15 <= lastX-1
      while (x + 15 <= lastX - 1) {
        const l = v128.load(lrow + <usize>(x - 1));
        const r = v128.load(lrow + <usize>(x + 1));
        const u = v128.load(urow + <usize>x);
        const d = absdiffU8(r, l);
        const ul = absdiffU8(u, l);
        const ur = absdiffU8(u, r);

        const d16lo = i16x8.extend_low_i8x16_u(d);
        const d16hi = i16x8.extend_high_i8x16_u(d);
        const ul16lo = i16x8.extend_low_i8x16_u(ul);
        const ul16hi = i16x8.extend_high_i8x16_u(ul);
        const ur16lo = i16x8.extend_low_i8x16_u(ur);
        const ur16hi = i16x8.extend_high_i8x16_u(ur);

        group4(prow, crow, x, i32x4.extend_low_i16x8_u(d16lo), i32x4.extend_low_i16x8_u(ul16lo), i32x4.extend_low_i16x8_u(ur16lo));
        group4(prow, crow, x + 4, i32x4.extend_high_i16x8_u(d16lo), i32x4.extend_high_i16x8_u(ul16lo), i32x4.extend_high_i16x8_u(ur16lo));
        group4(prow, crow, x + 8, i32x4.extend_low_i16x8_u(d16hi), i32x4.extend_low_i16x8_u(ul16hi), i32x4.extend_low_i16x8_u(ur16hi));
        group4(prow, crow, x + 12, i32x4.extend_high_i16x8_u(d16hi), i32x4.extend_high_i16x8_u(ul16hi), i32x4.extend_high_i16x8_u(ur16hi));
        x += 16;
      }
    }

    // scalar middle run (whole run when SIMD is off, remainder otherwise)
    for (; x < lastX; x++) {
      const left = ld8(lrow + <usize>(x - 1));
      const right = ld8(lrow + <usize>(x + 1));
      const up = ld8(urow + <usize>x);
      const delta = absd(right, left);
      const p = prow + (<usize>x << 2);
      let best = load<i32>(p) + delta;
      const lc = load<i32>(p - 4) + delta + absd(up, left);
      if (lc < best) best = lc;
      const rc = load<i32>(p + 4) + delta + absd(up, right);
      if (rc < best) best = rc;
      store<i32>(crow + (<usize>x << 2), best);
    }

    // right edge
    {
      const leftL = ld8(lrow + <usize>(lastX - 1));
      const deltaL = absd(ld8(lrow + <usize>lastX), leftL);
      const upL = ld8(urow + <usize>lastX);
      const p = prow + (<usize>lastX << 2);
      let bestL = load<i32>(p) + deltaL;
      const lcL = load<i32>(p - 4) + deltaL + absd(upL, leftL);
      if (lcL < bestL) bestL = lcL;
      store<i32>(crow + (<usize>lastX << 2), bestL);
    }
  }

  // backtrack
  const bottom = cost + (<usize>((H - 1) * W) << 2);
  let minX = 0;
  let minCost = load<i32>(bottom);
  for (let x = 1; x < W; x++) {
    const v = load<i32>(bottom + (<usize>x << 2));
    if (v < minCost) { minCost = v; minX = x; }
  }
  store<i32>(seam + (<usize>(H - 1) << 2), minX);
  for (let y = H - 2; y >= 0; y--) {
    const nextX = load<i32>(seam + (<usize>(y + 1) << 2));
    const rs = cost + (<usize>(y * W) << 2);
    let bestX = nextX;
    let bestCost = load<i32>(rs + (<usize>nextX << 2));
    if (nextX > 0) {
      const v = load<i32>(rs + (<usize>(nextX - 1) << 2));
      if (v < bestCost) { bestCost = v; bestX = nextX - 1; }
    }
    if (nextX < lastX) {
      const v = load<i32>(rs + (<usize>(nextX + 1) << 2));
      if (v < bestCost) bestX = nextX + 1;
    }
    store<i32>(seam + (<usize>y << 2), bestX);
  }
}

// ---------------------------------------------------------------------------
// Removal phase: K seams found on luminance only, positions recorded.
// Colour is NOT touched here; replayRemove() applies all K at once.
// ---------------------------------------------------------------------------
export function removePhase(lum: usize, cost: usize, seam: usize, table: usize, W: i32, H: i32, K: i32): void {
  for (let i = 0; i < K; i++) {
    const w = W - i;
    findSeam(lum, cost, seam, w, H);
    const nw = w - 1;
    for (let y = 0; y < H; y++) {
      const sx = load<i32>(seam + (<usize>y << 2));
      store<i32>(table + (<usize>(y * K + i) << 2), sx);
      const src = lum + <usize>(y * w);
      const dst = lum + <usize>(y * nw);
      if (sx > 0) memory.copy(dst, src, <usize>sx);
      memory.copy(dst + <usize>sx, src + <usize>(sx + 1), <usize>(w - sx - 1));
    }
  }
}

// Apply the K recorded seams to the colour frame in a single pass.
// Seam i's x is expressed in the coordinates of the frame *after* i removals,
// so for every row a Fenwick tree resolves "k-th surviving column" -> original
// column in O(log W), then surviving runs are copied with memory.copy.
// scratch needs (W+1)*4 + W bytes.
export function replayRemove(src: usize, dst: usize, table: usize, scratch: usize, W: i32, H: i32, K: i32): void {
  const tree = scratch;
  const mark = scratch + (<usize>(W + 1) << 2);
  let top = 1;
  while ((top << 1) <= W) top <<= 1;
  const nw = W - K;

  for (let y = 0; y < H; y++) {
    for (let i = 1; i <= W; i++) store<i32>(tree + (<usize>i << 2), i & -i);
    memory.fill(mark, 0, <usize>W);

    const trow = table + (<usize>(y * K) << 2);
    for (let k = 0; k < K; k++) {
      let rem = load<i32>(trow + (<usize>k << 2)) + 1;
      let pos = 0;
      for (let pw = top; pw > 0; pw >>= 1) {
        const np = pos + pw;
        if (np <= W) {
          const t = load<i32>(tree + (<usize>np << 2));
          if (t < rem) { pos = np; rem -= t; }
        }
      }
      store<u8>(mark + <usize>pos, 1);
      let j = pos + 1;
      while (j <= W) {
        const tp = tree + (<usize>j << 2);
        store<i32>(tp, load<i32>(tp) - 1);
        j += j & -j;
      }
    }

    let out = dst + (<usize>(y * nw) << 2);
    const srow = src + (<usize>(y * W) << 2);
    let x = 0;
    while (x < W) {
      if (load<u8>(mark + <usize>x) != 0) { x++; continue; }
      const s = x;
      while (x < W && load<u8>(mark + <usize>x) == 0) x++;
      const bytes = <usize>(x - s) << 2;
      memory.copy(out, srow + (<usize>s << 2), bytes);
      out += bytes;
    }
  }
}

// ---------------------------------------------------------------------------
// Insertion phase: colour has to stay live (the new pixel's luminance depends
// on the RGB of its neighbours in the *current* frame), so lum and rgba are
// grown in place, rows processed bottom-up (classic in-place growth).
//   mode 0 (vertical seam):   new pixel goes AFTER the seam pixel,
//                             neighbours are seamX-1 and seamX+1
//   mode 1 (horizontal seam, run on transposed data): new pixel goes BEFORE
//                             the seam pixel, neighbours are seamY-1 and seamY
// These match insertSeamV / insertSeamH in the JS core exactly.
// ---------------------------------------------------------------------------
export function insertPhase(lum: usize, rgba: usize, cost: usize, seam: usize, W: i32, H: i32, K: i32, mode: i32): void {
  for (let i = 0; i < K; i++) {
    const w = W + i;
    const nw = w + 1;
    findSeam(lum, cost, seam, w, H);
    for (let y = H - 1; y >= 0; y--) {
      const s = load<i32>(seam + (<usize>y << 2));
      const so = y * w;
      const to = y * nw;
      let through: i32;
      let ia: i32;
      let ib: i32;
      if (mode == 0) {
        through = s + 1;
        ia = s > 0 ? s - 1 : 0;
        ib = s < w - 1 ? s + 1 : w - 1;
      } else {
        through = s;
        ia = s > 0 ? s - 1 : 0;
        ib = s < w - 1 ? s : w - 1;
      }

      const pa = rgba + (<usize>(so + ia) << 2);
      const pb = rgba + (<usize>(so + ib) << 2);
      const r = (ld8(pa) + ld8(pb)) >> 1;
      const g = (ld8(pa + 1) + ld8(pb + 1)) >> 1;
      const b = (ld8(pa + 2) + ld8(pb + 2)) >> 1;

      // luminance row
      if (through < w) memory.copy(lum + <usize>(to + through + 1), lum + <usize>(so + through), <usize>(w - through));
      if (through > 0) memory.copy(lum + <usize>to, lum + <usize>so, <usize>through);
      store<u8>(lum + <usize>(to + through), <u8>((r * 77 + g * 150 + b * 29) >> 8));

      // colour row
      if (through < w) memory.copy(rgba + (<usize>(to + through + 1) << 2), rgba + (<usize>(so + through) << 2), <usize>(w - through) << 2);
      if (through > 0) memory.copy(rgba + (<usize>to << 2), rgba + (<usize>so << 2), <usize>through << 2);
      const np = rgba + (<usize>(to + through) << 2);
      store<u8>(np, <u8>r);
      store<u8>(np + 1, <u8>g);
      store<u8>(np + 2, <u8>b);
      store<u8>(np + 3, 255);
    }
  }
}

// ---------------------------------------------------------------------------
// Blocked transposes. src is w wide x h high; dst is h wide x w high:
//   dst[x*h + y] = src[y*w + x]
// ---------------------------------------------------------------------------
const TB: i32 = 32;

export function transposeU8(src: usize, dst: usize, w: i32, h: i32): void {
  for (let by = 0; by < h; by += TB) {
    const ye = by + TB < h ? by + TB : h;
    for (let bx = 0; bx < w; bx += TB) {
      const xe = bx + TB < w ? bx + TB : w;
      for (let y = by; y < ye; y++) {
        for (let x = bx; x < xe; x++) {
          store<u8>(dst + <usize>(x * h + y), load<u8>(src + <usize>(y * w + x)));
        }
      }
    }
  }
}

export function transposeU32(src: usize, dst: usize, w: i32, h: i32): void {
  for (let by = 0; by < h; by += TB) {
    const ye = by + TB < h ? by + TB : h;
    for (let bx = 0; bx < w; bx += TB) {
      const xe = bx + TB < w ? bx + TB : w;
      for (let y = by; y < ye; y++) {
        for (let x = bx; x < xe; x++) {
          store<u32>(dst + (<usize>(x * h + y) << 2), load<u32>(src + (<usize>(y * w + x) << 2)));
        }
      }
    }
  }
}
