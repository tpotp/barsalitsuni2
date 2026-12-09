// Batched forward-energy seam carving, one workgroup per frame.
// Integer-only (u32/i32) so results are bit-identical to the CPU core.
//
// Per-frame state lives in `st` (16 words), so the host can run the whole job
// as several short dispatches (each advances every frame by `maxSteps` units)
// and stay clear of GPU watchdog limits.  Stages:
//   0 init luminance | 1 vertical seams | 2 transpose (if H changes)
//   3 "horizontal" seams (= vertical seams on the transposed image)
//   4 transpose back | 5 copy result to the output slot | 6 done
//
// st words: 0 w, 1 h, 2 (unused), 3 stage, 4 remaining seams in stage,
//           5 parity (which ping-pong half holds the live image),
//           6 targetW, 7 targetH, 8 w0, 9 h0

struct Params { cap: u32, maxLen: u32, maxSteps: u32, nFrames: u32 };

@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read_write> st: array<u32>;
@group(0) @binding(2) var<storage, read_write> rgba: array<u32>;  // per frame: half0 | half1 | out   (cap each)
@group(0) @binding(3) var<storage, read_write> lum: array<u32>;   // per frame: half0 | half1         (cap each)
@group(0) @binding(4) var<storage, read_write> cost: array<i32>;  // per frame: cap
@group(0) @binding(5) var<storage, read_write> seam: array<u32>;  // per frame: maxLen

const WG: u32 = 256u;

var<workgroup> ws: array<u32, 16>;
var<workgroup> redC: array<i32, 256>;
var<workgroup> redI: array<u32, 256>;

fn lumOf(c: u32) -> u32 {
  let r = c & 255u;
  let g = (c >> 8u) & 255u;
  let b = (c >> 16u) & 255u;
  return (r * 77u + g * 150u + b * 29u) >> 8u;
}

fn sync() {
  storageBarrier();
  workgroupBarrier();
}

// Forward-energy DP over the live luminance, then the seam backtrack.
// Tie-breaking is identical to findSeamV: lowest x on the bottom row,
// then "straight up" before "left" before "right" (strict <).
fn find_seam(L: u32, C: u32, S: u32, w: u32, h: u32, tid: u32) {
  for (var x = tid; x < w; x += WG) { cost[C + x] = i32(lum[L + x]); }
  sync();

  if (w == 1u) {
    for (var y = tid; y < h; y += WG) { cost[C + y] = i32(lum[L]); }
    sync();
  } else {
    let lastX = w - 1u;
    for (var y = 1u; y < h; y++) {
      let row = y * w;
      let prev = row - w;
      for (var x = tid; x < w; x += WG) {
        let idx = row + x;
        let up = i32(lum[L + prev + x]);
        let cu = cost[C + prev + x];
        var best: i32;
        if (x == 0u) {
          let right = i32(lum[L + idx + 1u]);
          let d = abs(right - i32(lum[L + idx]));
          best = min(cu + d, cost[C + prev + 1u] + d + abs(up - right));
        } else if (x == lastX) {
          let left = i32(lum[L + idx - 1u]);
          let d = abs(i32(lum[L + idx]) - left);
          best = min(cu + d, cost[C + prev + x - 1u] + d + abs(up - left));
        } else {
          let left = i32(lum[L + idx - 1u]);
          let right = i32(lum[L + idx + 1u]);
          let d = abs(right - left);
          let lc = cost[C + prev + x - 1u] + d + abs(up - left);
          let rc = cost[C + prev + x + 1u] + d + abs(up - right);
          best = min(cu + d, min(lc, rc));
        }
        cost[C + idx] = best;
      }
      sync();
    }
  }

  // argmin of the bottom row (lowest index wins ties)
  let bottom = C + (h - 1u) * w;
  var bc = 2147483647;
  var bi = 0u;
  for (var x = tid; x < w; x += WG) {
    let c = cost[bottom + x];
    if (c < bc) { bc = c; bi = x; }
  }
  redC[tid] = bc;
  redI[tid] = bi;
  workgroupBarrier();
  for (var s = 128u; s > 0u; s = s >> 1u) {
    if (tid < s) {
      let oc = redC[tid + s];
      let oi = redI[tid + s];
      if (oc < redC[tid] || (oc == redC[tid] && oi < redI[tid])) {
        redC[tid] = oc;
        redI[tid] = oi;
      }
    }
    workgroupBarrier();
  }

  if (tid == 0u) {
    let lastX = w - 1u;
    var x = redI[0];
    seam[S + h - 1u] = x;
    var y = h - 1u;
    loop {
      if (y == 0u) { break; }
      y = y - 1u;
      let rs = C + y * w;
      var bx = x;
      var bcost = cost[rs + x];
      if (x > 0u) {
        let c = cost[rs + x - 1u];
        if (c < bcost) { bcost = c; bx = x - 1u; }
      }
      if (x < lastX) {
        let c = cost[rs + x + 1u];
        if (c < bcost) { bx = x + 1u; }
      }
      seam[S + y] = bx;
      x = bx;
    }
  }
  sync();
}

fn remove_pass(RS: u32, RD: u32, LS: u32, LD: u32, S: u32, w: u32, h: u32, tid: u32) {
  let nw = w - 1u;
  let n = nw * h;
  for (var i = tid; i < n; i += WG) {
    let y = i / nw;
    let x = i - y * nw;
    let sx = select(x, x + 1u, x >= seam[S + y]);
    rgba[RD + i] = rgba[RS + y * w + sx];
    lum[LD + i] = lum[LS + y * w + sx];
  }
  sync();
}

// kind 0 (vertical seam): new pixel goes AFTER the seam pixel, neighbours s-1 and s+1.
// kind 1 (horizontal seam, on transposed data): new pixel goes BEFORE the seam pixel,
// neighbours s-1 and s.  Both match insertSeamV / insertSeamH exactly.
fn insert_pass(RS: u32, RD: u32, LS: u32, LD: u32, S: u32, w: u32, h: u32, kind: u32, tid: u32) {
  let nw = w + 1u;
  let n = nw * h;
  for (var i = tid; i < n; i += WG) {
    let y = i / nw;
    let x = i - y * nw;
    let s = seam[S + y];
    let through = select(s, s + 1u, kind == 0u);
    if (x < through) {
      rgba[RD + i] = rgba[RS + y * w + x];
      lum[LD + i] = lum[LS + y * w + x];
    } else if (x == through) {
      let ia = select(0u, s - 1u, s > 0u);
      var ib = w - 1u;
      if (s < w - 1u) { ib = select(s, s + 1u, kind == 0u); }
      let pa = rgba[RS + y * w + ia];
      let pb = rgba[RS + y * w + ib];
      let r = ((pa & 255u) + (pb & 255u)) >> 1u;
      let g = (((pa >> 8u) & 255u) + ((pb >> 8u) & 255u)) >> 1u;
      let b = (((pa >> 16u) & 255u) + ((pb >> 16u) & 255u)) >> 1u;
      let c = r | (g << 8u) | (b << 16u) | (255u << 24u);
      rgba[RD + i] = c;
      lum[LD + i] = lumOf(c);
    } else {
      rgba[RD + i] = rgba[RS + y * w + x - 1u];
      lum[LD + i] = lum[LS + y * w + x - 1u];
    }
  }
  sync();
}

// src is w wide x h high; dst is h wide x w high: dst[x*h + y] = src[y*w + x]
fn transpose_pass(RS: u32, RD: u32, LS: u32, LD: u32, w: u32, h: u32, tid: u32) {
  let n = w * h;
  for (var i = tid; i < n; i += WG) {
    let y = i / w;
    let x = i - y * w;
    rgba[RD + x * h + y] = rgba[RS + i];
    lum[LD + x * h + y] = lum[LS + i];
  }
  sync();
}

@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_index) tid: u32) {
  let f = wid.x;
  let cap = P.cap;
  let sb = f * 16u;

  if (tid == 0u) {
    for (var i = 0u; i < 16u; i++) { ws[i] = st[sb + i]; }
  }
  workgroupBarrier();
  // workgroupUniformLoad keeps control flow provably uniform for the barriers below
  var w = workgroupUniformLoad(&ws[0]);
  var h = workgroupUniformLoad(&ws[1]);
  var stage = workgroupUniformLoad(&ws[3]);
  var cnt = workgroupUniformLoad(&ws[4]);
  var pr = workgroupUniformLoad(&ws[5]);
  let tw = workgroupUniformLoad(&ws[6]);
  let th = workgroupUniformLoad(&ws[7]);
  let w0 = workgroupUniformLoad(&ws[8]);
  let h0 = workgroupUniformLoad(&ws[9]);

  let rb = f * 3u * cap;
  let lb = f * 2u * cap;
  let cb = f * cap;
  let sdb = f * P.maxLen;

  var budget = P.maxSteps;
  loop {
    if (stage >= 6u || budget == 0u) { break; }
    budget = budget - 1u;

    let RS = rb + pr * cap;
    let RD = rb + (1u - pr) * cap;
    let LS = lb + pr * cap;
    let LD = lb + (1u - pr) * cap;

    if (stage == 0u) {
      let n = w * h;
      for (var i = tid; i < n; i += WG) { lum[LS + i] = lumOf(rgba[RS + i]); }
      sync();
      stage = 1u;
      cnt = select(tw - w0, w0 - tw, w0 > tw);
    } else if (stage == 1u || stage == 3u) {
      if (cnt == 0u) {
        stage = stage + 1u;
      } else {
        find_seam(LS, cb, sdb, w, h, tid);
        let removing = select(th < h0, tw < w0, stage == 1u);
        if (removing) {
          remove_pass(RS, RD, LS, LD, sdb, w, h, tid);
          w = w - 1u;
        } else {
          insert_pass(RS, RD, LS, LD, sdb, w, h, select(1u, 0u, stage == 1u), tid);
          w = w + 1u;
        }
        pr = 1u - pr;
        cnt = cnt - 1u;
      }
    } else if (stage == 2u) {
      if (th == h0) {
        stage = 5u;
      } else {
        transpose_pass(RS, RD, LS, LD, w, h, tid);
        let t = w; w = h; h = t;
        pr = 1u - pr;
        stage = 3u;
        cnt = select(th - h0, h0 - th, h0 > th);
      }
    } else if (stage == 4u) {
      transpose_pass(RS, RD, LS, LD, w, h, tid);
      let t = w; w = h; h = t;
      pr = 1u - pr;
      stage = 5u;
    } else {
      let n = w * h;
      for (var i = tid; i < n; i += WG) { rgba[rb + 2u * cap + i] = rgba[RS + i]; }
      sync();
      stage = 6u;
    }
  }

  if (tid == 0u) {
    st[sb + 0u] = w;
    st[sb + 1u] = h;
    st[sb + 3u] = stage;
    st[sb + 4u] = cnt;
    st[sb + 5u] = pr;
  }
}
