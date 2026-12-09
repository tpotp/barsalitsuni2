// i16 forward-energy DP experiment (exact, no approximation).
//
// 1) The recurrence depends only on the previous row, and adding a constant to
//    a whole row shifts the next row by that constant without changing any
//    comparison. So a per-row base may be factored out freely.
//
// 2) Every cost is non-negative and C(y,x) = min over predecessors of
//    (C(y-1,p) + penalty) with penalty >= 0, hence C(y,x) >= min(Row y-1).
//    Storing stored(y,x) = C(y,x) - min(Row y-1) therefore gives values in
//    [0, spread] with spread << 32767 for u8 luminance in practice, so i16 is
//    exact. This halves cost-matrix traffic and doubles SIMD lane width.
//
// Recurrence in stored space (all three candidates share the row base):
//    m = min( stored(y-1,x) + d, stored(y-1,x-1) + d + a, stored(y-1,x+1) + d + b )
//    stored(y,x) = m + (off[y-1] - off[y])       // one per-row add
// where off[y] = min absolute cost of row y-1.

export function lumFromRgba(src: usize, dst: usize, n: i32): void {
  for (let i = 0; i < n; i++) {
    const j = src + (<usize>i << 2);
    store<u8>(dst + <usize>i, <u8>((<i32>load<u8>(j) * 77 + <i32>load<u8>(j + 1) * 150 + <i32>load<u8>(j + 2) * 29) >> 8));
  }
}

@inline function absd(a: i32, b: i32): i32 { return a > b ? a - b : b - a; }
@inline function ld8(p: usize): i32 { return <i32>load<u8>(p); }

// i32 reference, byte-for-byte the original kernel (parity oracle)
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
    for (let x = 1; x < lastX; x++) {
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
      const p = prow + (<usize>lastX << 2);
      let bestL = load<i32>(p) + deltaL;
      const lcL = load<i32>(p - 4) + deltaL + absd(upL, leftL);
      if (lcL < bestL) bestL = lcL;
      store<i32>(crow + (<usize>lastX << 2), bestL);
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

// i16 DP. cost16 = W*H i16 slots. Writes the seam. Returns the max stored value
// seen (the i16 headroom actually used, for diagnostics).
export function findSeam16(lum: usize, cost16: usize, seam: usize, W: i32, H: i32): i32 {
  if (W == 1) { for (let y = 0; y < H; y++) store<i32>(seam + (<usize>y << 2), 0); return 0; }
  const lastX = W - 1;
  const rowBytes = <usize>W << 1;

  // row 0: stored == luminance (off[0] = 0)
  let rowMinStored = 0x7fffffff;
  for (let x = 0; x < W; x++) {
    const v = ld8(lum + <usize>x);
    store<i16>(cost16 + (<usize>x << 1), <i16>v);
    if (v < rowMinStored) rowMinStored = v;
  }
  let off = 0;               // off[y-1]: absolute cost of stored 0 in row y-1
  let nextOff = rowMinStored; // off[y] = min absolute of row y-1
  let maxStored = 0;

  for (let y = 1; y < H; y++) {
    const lrow: usize = lum + <usize>(y * W);
    const urow: usize = lrow - <usize>W;
    const crow: usize = cost16 + (<usize>(y * W) << 1);
    const prow: usize = crow - rowBytes;
    const d = off - nextOff;   // per-row rebase constant (<= 0)
    let rmin = 0x7fffffff;

    {
      const right0 = ld8(lrow + 1);
      const delta0 = absd(right0, ld8(lrow));
      const up0 = ld8(urow);
      let best0 = <i32>load<i16>(prow) + delta0;
      const rc0 = <i32>load<i16>(prow + 2) + delta0 + absd(up0, right0);
      if (rc0 < best0) best0 = rc0;
      const v = best0 + d;
      store<i16>(crow, <i16>v);
      rmin = v;
    }
    for (let x = 1; x < lastX; x++) {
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
      const v = best + d;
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
      const v = bestL + d;
      store<i16>(crow + (<usize>(lastX) << 1), <i16>v);
      if (v < rmin) rmin = v;
    }

    off = nextOff;
    nextOff = off + rmin;      // min absolute of row y
    if (rmin > maxStored) maxStored = rmin;
  }

  // Backtrack: within a row all values share a base, so compare stored values.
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
