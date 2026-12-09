// Direction-only forward-energy DP.
//
// The DP cost matrix is only ever used for two things: picking the minimum of
// the bottom row, and backtracking. Backtracking does not need the costs, only
// *which* predecessor won at each pixel. So the forward pass keeps just two
// rolling cost rows (L1-resident) and writes one byte per pixel holding the
// winning direction (0 = straight up, 1 = up-left, 2 = up-right).
//
// That removes the O(W*H) i32 cost-matrix write/read per seam -- 4 bytes/pixel
// of memory traffic -- which is the dominant cost of the shipped kernel.
//
// Tie-breaking is identical to the reference: start from "up", replace on
// strict '<' with left, then with right. So
//    dir = right if rc < min(cu, lc) else (left if lc < cu else up).

export function lumFromRgba(src: usize, dst: usize, n: i32): void {
  for (let i = 0; i < n; i++) {
    const j = src + (<usize>i << 2);
    store<u8>(dst + <usize>i, <u8>((<i32>load<u8>(j) * 77 + <i32>load<u8>(j + 1) * 150 + <i32>load<u8>(j + 2) * 29) >> 8));
  }
}

@inline function absd(a: i32, b: i32): i32 { return a > b ? a - b : b - a; }
@inline function ld8(p: usize): i32 { return <i32>load<u8>(p); }
@inline function absdiffU8(a: v128, b: v128): v128 { return i8x16.sub(i8x16.max_u(a, b), i8x16.min_u(a, b)); }

// i32 SIMD reference (the shipped kernel), parity oracle
export function findSeam32(lum: usize, cost: usize, seam: usize, W: i32, H: i32): void {
  if (W == 1) { for (let y = 0; y < H; y++) store<i32>(seam + (<usize>y << 2), 0); return; }
  const lastX = W - 1;
  const rowBytes = <usize>W << 2;
  for (let x = 0; x < W; x++) store<i32>(cost + (<usize>x << 2), ld8(lum + <usize>x));
  for (let y = 1; y < H; y++) {
    const lrow: usize = lum + <usize>(y * W);
    const urow: usize = lrow - <usize>W;
    const crow: usize = cost + (<usize>(y * W) << 2);
    const prow: usize = crow - rowBytes;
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
    while (x + 15 <= lastX - 1) {
      const l = v128.load(lrow + <usize>(x - 1));
      const r = v128.load(lrow + <usize>(x + 1));
      const u = v128.load(urow + <usize>x);
      const d = absdiffU8(r, l), ul = absdiffU8(u, l), ur = absdiffU8(u, r);
      const dlo = i16x8.extend_low_i8x16_u(d), dhi = i16x8.extend_high_i8x16_u(d);
      const allo = i16x8.extend_low_i8x16_u(ul), ahi = i16x8.extend_high_i8x16_u(ul);
      const blo = i16x8.extend_low_i8x16_u(ur), bhi = i16x8.extend_high_i8x16_u(ur);
      group4(prow, crow, x, i32x4.extend_low_i16x8_u(dlo), i32x4.extend_low_i16x8_u(allo), i32x4.extend_low_i16x8_u(blo));
      group4(prow, crow, x + 4, i32x4.extend_high_i16x8_u(dlo), i32x4.extend_high_i16x8_u(allo), i32x4.extend_high_i16x8_u(blo));
      group4(prow, crow, x + 8, i32x4.extend_low_i16x8_u(dhi), i32x4.extend_low_i16x8_u(ahi), i32x4.extend_low_i16x8_u(bhi));
      group4(prow, crow, x + 12, i32x4.extend_high_i16x8_u(dhi), i32x4.extend_high_i16x8_u(ahi), i32x4.extend_high_i16x8_u(bhi));
      x += 16;
    }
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
    {
      const leftL = ld8(lrow + <usize>(lastX - 1));
      const deltaL = absd(ld8(lrow + <usize>lastX), leftL);
      const upL = ld8(urow + <usize>lastX);
      const p = prow + (<usize>(lastX) << 2);
      let bestL = load<i32>(p) + deltaL;
      const lcL = load<i32>(p - 4) + deltaL + absd(upL, leftL);
      if (lcL < bestL) bestL = lcL;
      store<i32>(crow + (<usize>(lastX) << 2), bestL);
    }
  }
  const bottom = cost + (<usize>((H - 1) * W) << 2);
  let minX = 0, minCost = load<i32>(bottom);
  for (let x = 1; x < W; x++) { const v = load<i32>(bottom + (<usize>x << 2)); if (v < minCost) { minCost = v; minX = x; } }
  store<i32>(seam + (<usize>(H - 1) << 2), minX);
  for (let y = H - 2; y >= 0; y--) {
    const nextX = load<i32>(seam + (<usize>(y + 1) << 2));
    const rs = cost + (<usize>(y * W) << 2);
    let bestX = nextX, bestCost = load<i32>(rs + (<usize>nextX << 2));
    if (nextX > 0) { const v = load<i32>(rs + (<usize>(nextX - 1) << 2)); if (v < bestCost) { bestCost = v; bestX = nextX - 1; } }
    if (nextX < lastX) { const v = load<i32>(rs + (<usize>(nextX + 1) << 2)); if (v < bestCost) bestX = nextX + 1; }
    store<i32>(seam + (<usize>y << 2), bestX);
  }
}

@inline function group4(prow: usize, crow: usize, x: i32, d4: v128, ul4: v128, ur4: v128): void {
  const p = prow + (<usize>x << 2);
  const c = v128.load(p);
  const cl = v128.load(p - 4);
  const cr = v128.load(p + 4);
  const best = i32x4.add(d4, i32x4.min_s(c, i32x4.min_s(i32x4.add(cl, ul4), i32x4.add(cr, ur4))));
  v128.store(crow + (<usize>x << 2), best);
}

// ---------------------------------------------------------------------------
// Direction-only DP. `dir` holds W*H bytes (one direction code per pixel).
// `rowA` / `rowB` are W i32 scratch rows (caller-provided).
// ---------------------------------------------------------------------------
export function findSeamDir(lum: usize, dir: usize, rowA: usize, rowB: usize, seam: usize, W: i32, H: i32): void {
  if (W == 1) { for (let y = 0; y < H; y++) store<i32>(seam + (<usize>y << 2), 0); return; }
  const lastX = W - 1;

  for (let x = 0; x < W; x++) store<i32>(rowA + (<usize>x << 2), ld8(lum + <usize>x));

  let prev = rowA, cur = rowB;
  for (let y = 1; y < H; y++) {
    const lrow: usize = lum + <usize>(y * W);
    const urow: usize = lrow - <usize>W;
    const drow: usize = dir + <usize>(y * W);

    // left edge
    {
      const right0 = ld8(lrow + 1);
      const delta0 = absd(right0, ld8(lrow));
      const up0 = ld8(urow);
      const cu = load<i32>(prev);
      const rc = load<i32>(prev + 4) + delta0 + absd(up0, right0);
      const best0 = cu + delta0;
      store<i32>(cur, rc < best0 ? rc : best0);
      store<u8>(drow, rc < best0 ? 2 : 0);
    }

    let x = 1;
    if (ASC_FEATURE_SIMD) {
      while (x + 15 <= lastX - 1) {
        const l = v128.load(lrow + <usize>(x - 1));
        const r = v128.load(lrow + <usize>(x + 1));
        const u = v128.load(urow + <usize>x);
        const d = absdiffU8(r, l), ul = absdiffU8(u, l), ur = absdiffU8(u, r);
        const dlo = i16x8.extend_low_i8x16_u(d), dhi = i16x8.extend_high_i8x16_u(d);
        const allo = i16x8.extend_low_i8x16_u(ul), ahi = i16x8.extend_high_i8x16_u(ul);
        const blo = i16x8.extend_low_i8x16_u(ur), bhi = i16x8.extend_high_i8x16_u(ur);
        // four 4-lane groups -> one 16-byte direction store
        const g0 = dirGroup4(prev, cur, x, i32x4.extend_low_i16x8_u(dlo), i32x4.extend_low_i16x8_u(allo), i32x4.extend_low_i16x8_u(blo));
        const g1 = dirGroup4(prev, cur, x + 4, i32x4.extend_high_i16x8_u(dlo), i32x4.extend_high_i16x8_u(allo), i32x4.extend_high_i16x8_u(blo));
        const g2 = dirGroup4(prev, cur, x + 8, i32x4.extend_low_i16x8_u(dhi), i32x4.extend_low_i16x8_u(ahi), i32x4.extend_low_i16x8_u(bhi));
        const g3 = dirGroup4(prev, cur, x + 12, i32x4.extend_high_i16x8_u(dhi), i32x4.extend_high_i16x8_u(ahi), i32x4.extend_high_i16x8_u(bhi));
        const packed = i8x16.narrow_i16x8_s(i16x8.narrow_i32x4_s(g0, g1), i16x8.narrow_i32x4_s(g2, g3));
        v128.store(drow + <usize>x, packed);
        x += 16;
      }
    }
    for (; x < lastX; x++) {
      const left = ld8(lrow + <usize>(x - 1));
      const right = ld8(lrow + <usize>(x + 1));
      const up = ld8(urow + <usize>x);
      const delta = absd(right, left);
      const p = prev + (<usize>x << 2);
      const cu = load<i32>(p);
      const lc = load<i32>(p - 4) + delta + absd(up, left);
      const rc = load<i32>(p + 4) + delta + absd(up, right);
      let best = cu, code = 0;
      if (lc < best) { best = lc; code = 1; }
      if (rc < best) { best = rc; code = 2; }
      store<i32>(cur + (<usize>x << 2), best + delta);
      store<u8>(drow + <usize>x, <u8>code);
    }
    // right edge
    {
      const leftL = ld8(lrow + <usize>(lastX - 1));
      const deltaL = absd(ld8(lrow + <usize>lastX), leftL);
      const upL = ld8(urow + <usize>lastX);
      const p = prev + (<usize>(lastX) << 2);
      const cu = load<i32>(p);
      const lc = load<i32>(p - 4) + deltaL + absd(upL, leftL);
      let best = cu, code = 0;
      if (lc < best) { best = lc; code = 1; }
      store<i32>(cur + (<usize>(lastX) << 2), best + deltaL);
      store<u8>(drow + <usize>(lastX), <u8>code);
    }

    const t = cur; cur = prev; prev = t;
  }

  // bottom row minimum
  let minX = 0, minCost = load<i32>(prev);
  for (let x = 1; x < W; x++) {
    const v = load<i32>(prev + (<usize>x << 2));
    if (v < minCost) { minCost = v; minX = x; }
  }

  // backtrack with direction codes: dir[y][x] says which column in row y-1
  // won for pixel (y,x), so seam[y-1] follows dir[y][seam[y]].
  let x2 = minX;
  store<i32>(seam + (<usize>(H - 1) << 2), x2);
  for (let y = H - 1; y > 0; y--) {
    const c = load<u8>(dir + <usize>(y * W + x2));
    if (c == 1) x2 -= 1;
    else if (c == 2) x2 += 1;
    store<i32>(seam + (<usize>(y - 1) << 2), x2);
  }
}

// 4 columns: returns the direction codes as an i32x4 (0 up, 1 left, 2 right).
@inline function dirGroup4(prow: usize, crow: usize, x: i32, d4: v128, ul4: v128, ur4: v128): v128 {
  const p = prow + (<usize>x << 2);
  const cu = v128.load(p);
  const cl = v128.load(p - 4);
  const cr = v128.load(p + 4);
  const lc = i32x4.add(cl, ul4);      // (prev left + |u-l|), delta added once at the end
  const rc = i32x4.add(cr, ur4);
  const leftWins = i32x4.lt_s(lc, cu);
  const m = i32x4.min_s(cu, lc);
  const rightWins = i32x4.lt_s(rc, m);
  const code = v128.bitselect(
    v128.bitselect(i32x4.splat(0), i32x4.splat(1), leftWins),
    i32x4.splat(2), rightWins);
  // cost = min(cu, lc, rc) + delta
  const best = i32x4.add(i32x4.min_s(m, rc), d4);
  v128.store(crow + (<usize>x << 2), best);
  return code;
}
