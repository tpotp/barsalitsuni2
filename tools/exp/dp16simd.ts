// i16x8 forward-energy DP experiment.
//
// Exactness argument (see dp16.ts): costs are stored per row relative to the
// previous row's minimum, so stored values stay in [0, spread] with spread
// tiny in practice. All three predecessors share the row base, so the rebase
// constant folds into the `delta` vector for free.

export function lumFromRgba(src: usize, dst: usize, n: i32): void {
  for (let i = 0; i < n; i++) {
    const j = src + (<usize>i << 2);
    store<u8>(dst + <usize>i, <u8>((<i32>load<u8>(j) * 77 + <i32>load<u8>(j + 1) * 150 + <i32>load<u8>(j + 2) * 29) >> 8));
  }
}

@inline function absd(a: i32, b: i32): i32 { return a > b ? a - b : b - a; }
@inline function ld8(p: usize): i32 { return <i32>load<u8>(p); }
@inline function absdiffU8(a: v128, b: v128): v128 { return i8x16.sub(i8x16.max_u(a, b), i8x16.min_u(a, b)); }

// i32 SIMD reference (same as the shipped kernel)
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
      const d = absdiffU8(r, l);
      const ul = absdiffU8(u, l);
      const ur = absdiffU8(u, r);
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

// i16x8 group: 8 columns per call. Costs and penalties are i16.
@inline function group8(prow: usize, crow: usize, x: i32, d8: v128, ul8: v128, ur8: v128): v128 {
  const p = prow + (<usize>x << 1);
  const c = v128.load(p);
  const cl = v128.load(p - 2);
  const cr = v128.load(p + 2);
  const best = i16x8.add(d8, i16x8.min_s(c, i16x8.min_s(i16x8.add(cl, ul8), i16x8.add(cr, ur8))));
  v128.store(crow + (<usize>x << 1), best);
  return best;
}

// i16 SIMD DP. Returns the max stored value (headroom diagnostic).
export function findSeam16(lum: usize, cost16: usize, seam: usize, W: i32, H: i32): i32 {
  if (W == 1) { for (let y = 0; y < H; y++) store<i32>(seam + (<usize>y << 2), 0); return 0; }
  const lastX = W - 1;
  const rowBytes = <usize>W << 1;

  let rowMinStored = 0x7fffffff;
  for (let x = 0; x < W; x++) {
    const v = ld8(lum + <usize>x);
    store<i16>(cost16 + (<usize>x << 1), <i16>v);
    if (v < rowMinStored) rowMinStored = v;
  }
  let off = 0;
  let nextOff = rowMinStored;
  let maxStored = 0;

  for (let y = 1; y < H; y++) {
    const lrow: usize = lum + <usize>(y * W);
    const urow: usize = lrow - <usize>W;
    const crow: usize = cost16 + (<usize>(y * W) << 1);
    const prow: usize = crow - rowBytes;
    const reb = <i16>(off - nextOff);
    const reb8 = i16x8.splat(reb);
    let rmin = 0x7fffffff;

    {
      const right0 = ld8(lrow + 1);
      const delta0 = absd(right0, ld8(lrow));
      const up0 = ld8(urow);
      let best0 = <i32>load<i16>(prow) + delta0;
      const rc0 = <i32>load<i16>(prow + 2) + delta0 + absd(up0, right0);
      if (rc0 < best0) best0 = rc0;
      const v = best0 + reb;
      store<i16>(crow, <i16>v);
      rmin = v;
    }

    let x = 1;
    let acc = i16x8.splat(<i16>0x7fff);
    if (ASC_FEATURE_SIMD) {
      while (x + 15 <= lastX - 1) {
        const l = v128.load(lrow + <usize>(x - 1));
        const r = v128.load(lrow + <usize>(x + 1));
        const u = v128.load(urow + <usize>x);
        const d = absdiffU8(r, l);
        const ul = absdiffU8(u, l);
        const ur = absdiffU8(u, r);
        const dlo = i16x8.extend_low_i8x16_u(d), dhi = i16x8.extend_high_i8x16_u(d);
        const allo = i16x8.extend_low_i8x16_u(ul), ahi = i16x8.extend_high_i8x16_u(ul);
        const blo = i16x8.extend_low_i8x16_u(ur), bhi = i16x8.extend_high_i8x16_u(ur);
        const v0 = group8(prow, crow, x, i16x8.add(dlo, reb8), allo, blo);
        const v1 = group8(prow, crow, x + 8, i16x8.add(dhi, reb8), ahi, bhi);
        acc = i16x8.min_s(acc, i16x8.min_s(v0, v1));
        x += 16;
      }
    }
    // horizontal min of acc into rmin
    let rv = acc;
    rv = i16x8.min_s(rv, i16x8.shuffle(rv, rv, 4, 5, 6, 7, 0, 1, 2, 3));   // swap 64-bit halves
    rv = i16x8.min_s(rv, i16x8.shuffle(rv, rv, 2, 3, 0, 1, 6, 7, 4, 5));   // swap 32-bit pairs
    rv = i16x8.min_s(rv, i16x8.shuffle(rv, rv, 1, 0, 3, 2, 5, 4, 7, 6));   // swap 16-bit pairs
    const lo = i16x8.extract_lane_s(rv, 0);
    if (lo < rmin) rmin = lo;

    for (; x < lastX; x++) {
      const left = ld8(lrow + <usize>(x - 1));
      const right = ld8(lrow + <usize>(x + 1));
      const up = ld8(urow + <usize>x);
      const delta = absd(right, left);
      const p = prow + (<usize>x << 1);
      let best = <i32>load<i16>(p) + delta;
      const lc = <i32>load<i16>(p - 2) + delta + absd(up, left);
      if (lc < best) best = lc;
      const rc = <i32>load<i16>(p + 2) + delta + absd(up, right);
      if (rc < best) best = rc;
      const v = best + reb;
      store<i16>(crow + (<usize>x << 1), <i16>v);
      if (v < rmin) rmin = v;
    }
    {
      const leftL = ld8(lrow + <usize>(lastX - 1));
      const deltaL = absd(ld8(lrow + <usize>lastX), leftL);
      const upL = ld8(urow + <usize>lastX);
      const p = prow + (<usize>(lastX) << 1);
      let bestL = <i32>load<i16>(p) + deltaL;
      const lcL = <i32>load<i16>(p - 2) + deltaL + absd(upL, leftL);
      if (lcL < bestL) bestL = lcL;
      const v = bestL + reb;
      store<i16>(crow + (<usize>(lastX) << 1), <i16>v);
      if (v < rmin) rmin = v;
    }

    off = nextOff;
    nextOff = off + rmin;
    if (rmin > maxStored) maxStored = rmin;
  }

  const bottomY = H - 1;
  const brow = cost16 + (<usize>(bottomY * W) << 1);
  let minX = 0, minCost = <i32>load<i16>(brow);
  for (let x = 1; x < W; x++) {
    const v = <i32>load<i16>(brow + (<usize>x << 1));
    if (v < minCost) { minCost = v; minX = x; }
  }
  store<i32>(seam + (<usize>(bottomY) << 2), minX);
  for (let y = H - 2; y >= 0; y--) {
    const nextX = load<i32>(seam + (<usize>(y + 1) << 2));
    const rs = cost16 + (<usize>(y * W) << 1);
    let bestX = nextX, bestCost = <i32>load<i16>(rs + (<usize>nextX << 1));
    if (nextX > 0) { const v = <i32>load<i16>(rs + (<usize>(nextX - 1) << 1)); if (v < bestCost) { bestCost = v; bestX = nextX - 1; } }
    if (nextX < lastX) { const v = <i32>load<i16>(rs + (<usize>(nextX + 1) << 1)); if (v < bestCost) bestX = nextX + 1; }
    store<i32>(seam + (<usize>y << 2), bestX);
  }
  return maxStored;
}
