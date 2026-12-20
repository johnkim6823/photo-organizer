// 이미지 처리 알고리즘 (브라우저/Node 공용, 외부 라이브러리 없음)
// buf: RGBA Uint8ClampedArray, W×H

/* ---------------- 박스 필터 / 가이드 필터 ---------------- */

let _bfTmp = null;   // 가로 결과 임시 배열 (부를 때마다 새로 만들지 않게 재사용, 한 번에 하나씩만 쓰임)
export function boxFilter(src, w, h, r, out) {
  const n = w * h;
  out = out || new Float32Array(n);
  if (!_bfTmp || _bfTmp.length < n) _bfTmp = new Float32Array(n);
  const tmp = _bfTmp;
  const inv = new Float64Array(w);
  for (let x = 0; x < w; x++) inv[x] = 1 / (Math.min(w - 1, x + r) - Math.max(0, x - r) + 1);
  const a = Math.min(w, r + 1), b = w - r;   // [1,a): 빼기 없음, [a,b): 더하기·빼기, [max(a,b),w): 더하기 없음
  for (let y = 0; y < h; y++) {
    const o = y * w;
    let acc = 0;
    for (let x = 0; x <= Math.min(r, w - 1); x++) acc += src[o + x];
    tmp[o] = acc * inv[0];
    let x = 1;
    for (; x < a; x++) { if (x + r < w) acc += src[o + x + r]; tmp[o + x] = acc * inv[x]; }
    for (; x < b; x++) { acc += src[o + x + r]; acc -= src[o + x - r - 1]; tmp[o + x] = acc * inv[x]; }
    for (; x < w; x++) { if (x - r - 1 >= 0) acc -= src[o + x - r - 1]; tmp[o + x] = acc * inv[x]; }
  }
  // 세로: 열마다 누적합을 들고 행 단위로 내려가며 계산 (메모리를 순서대로 읽음)
  const col = new Float64Array(w);
  for (let y = 0; y <= Math.min(r, h - 1); y++) { const o = y * w; for (let x = 0; x < w; x++) col[x] += tmp[o + x]; }
  for (let y = 0; y < h; y++) {
    const inv = 1 / (Math.min(h - 1, y + r) - Math.max(0, y - r) + 1), o = y * w;
    const hi = y > 0 && y + r < h ? (y + r) * w : -1, lo = y > 0 && y - r - 1 >= 0 ? (y - r - 1) * w : -1;
    // 한 줄을 한 번만 훑기 (더하기 → 빼기 → 쓰기 순서는 그대로라 결과는 똑같음)
    if (hi >= 0 && lo >= 0) for (let x = 0; x < w; x++) { let c = col[x] + tmp[hi + x]; c -= tmp[lo + x]; col[x] = c; out[o + x] = c * inv; }
    else if (hi >= 0) for (let x = 0; x < w; x++) { const c = col[x] + tmp[hi + x]; col[x] = c; out[o + x] = c * inv; }
    else if (lo >= 0) for (let x = 0; x < w; x++) { const c = col[x] - tmp[lo + x]; col[x] = c; out[o + x] = c * inv; }
    else for (let x = 0; x < w; x++) out[o + x] = col[x] * inv;
  }
  return out;
}

// 컬러 가이드 필터 (He et al.) → 평활화된 a(3채널), b 반환
export function guidedCoeffs(Ir, Ig, Ib, p, w, h, r, eps) {
  const n = w * h, bf = (a) => boxFilter(a, w, h, r);
  const mul = (a, b) => { const o = new Float32Array(n); for (let i = 0; i < n; i++) o[i] = a[i] * b[i]; return o; };
  const mr = bf(Ir), mg = bf(Ig), mb = bf(Ib), mp = bf(p);
  const mrp = bf(mul(Ir, p)), mgp = bf(mul(Ig, p)), mbp = bf(mul(Ib, p));
  const vrr = bf(mul(Ir, Ir)), vrg = bf(mul(Ir, Ig)), vrb = bf(mul(Ir, Ib));
  const vgg = bf(mul(Ig, Ig)), vgb = bf(mul(Ig, Ib)), vbb = bf(mul(Ib, Ib));
  const ar = new Float32Array(n), ag = new Float32Array(n), ab = new Float32Array(n), bb = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const cr = mrp[i] - mr[i] * mp[i], cg = mgp[i] - mg[i] * mp[i], cb = mbp[i] - mb[i] * mp[i];
    const a11 = vrr[i] - mr[i] * mr[i] + eps, a12 = vrg[i] - mr[i] * mg[i], a13 = vrb[i] - mr[i] * mb[i];
    const a22 = vgg[i] - mg[i] * mg[i] + eps, a23 = vgb[i] - mg[i] * mb[i], a33 = vbb[i] - mb[i] * mb[i] + eps;
    const i11 = a22 * a33 - a23 * a23, i12 = a13 * a23 - a12 * a33, i13 = a12 * a23 - a13 * a22;
    const i22 = a11 * a33 - a13 * a13, i23 = a13 * a12 - a11 * a23, i33 = a11 * a22 - a12 * a12;
    const det = a11 * i11 + a12 * i12 + a13 * i13;
    const id = Math.abs(det) < 1e-12 ? 0 : 1 / det;
    const xr = (cr * i11 + cg * i12 + cb * i13) * id;
    const xg = (cr * i12 + cg * i22 + cb * i23) * id;
    const xb = (cr * i13 + cg * i23 + cb * i33) * id;
    ar[i] = xr; ag[i] = xg; ab[i] = xb;
    bb[i] = mp[i] - xr * mr[i] - xg * mg[i] - xb * mb[i];
  }
  return { ar: bf(ar), ag: bf(ag), ab: bf(ab), b: bf(bb) };
}

/* 저해상도 AI 결과(prob, pw×ph, 영역 전체에 대응)를 원본 해상도 마스크로:
   저해상도에서 가이드 필터 계수를 구해 원본 해상도로 올려서 적용 (Fast Guided Filter) */
export function refineMask(buf, W, H, region, prob, pw, ph, lowRGB, lw, lh, opts = {}) {
  const { x: rx, y: ry, w: rw, h: rh } = region;
  const r = opts.r ?? 3, eps = opts.eps ?? 2e-3;
  const n = lw * lh;
  const Ir = new Float32Array(n), Ig = new Float32Array(n), Ib = new Float32Array(n), p = new Float32Array(n);
  for (let i = 0; i < n; i++) { Ir[i] = lowRGB[i * 4] / 255; Ig[i] = lowRGB[i * 4 + 1] / 255; Ib[i] = lowRGB[i * 4 + 2] / 255; }
  for (let y = 0; y < lh; y++) for (let x = 0; x < lw; x++) p[y * lw + x] = bilinear(prob, pw, ph, (x + 0.5) * pw / lw - 0.5, (y + 0.5) * ph / lh - 0.5);
  const c = guidedCoeffs(Ir, Ig, Ib, p, lw, lh, r, eps);
  const out = new Uint8Array(rw * rh);
  const sx = lw / rw, sy = lh / rh;
  for (let y = 0; y < rh; y++) {
    const v = (y + 0.5) * sy - 0.5;
    const v0 = Math.max(0, Math.min(lh - 1, Math.floor(v))), v1 = Math.min(lh - 1, v0 + 1), fv = Math.max(0, Math.min(1, v - v0));
    for (let x = 0; x < rw; x++) {
      const u = (x + 0.5) * sx - 0.5;
      const u0 = Math.max(0, Math.min(lw - 1, Math.floor(u))), u1 = Math.min(lw - 1, u0 + 1), fu = Math.max(0, Math.min(1, u - u0));
      const i00 = v0 * lw + u0, i01 = v0 * lw + u1, i10 = v1 * lw + u0, i11 = v1 * lw + u1;
      const w00 = (1 - fu) * (1 - fv), w01 = fu * (1 - fv), w10 = (1 - fu) * fv, w11 = fu * fv;
      const ar = c.ar[i00] * w00 + c.ar[i01] * w01 + c.ar[i10] * w10 + c.ar[i11] * w11;
      const ag = c.ag[i00] * w00 + c.ag[i01] * w01 + c.ag[i10] * w10 + c.ag[i11] * w11;
      const ab = c.ab[i00] * w00 + c.ab[i01] * w01 + c.ab[i10] * w10 + c.ab[i11] * w11;
      const b = c.b[i00] * w00 + c.b[i01] * w01 + c.b[i10] * w10 + c.b[i11] * w11;
      const k = ((y + ry) * W + x + rx) * 4;
      let q = ar * buf[k] / 255 + ag * buf[k + 1] / 255 + ab * buf[k + 2] / 255 + b;
      out[y * rw + x] = q <= 0 ? 0 : q >= 1 ? 255 : Math.round(q * 255);
    }
  }
  return out;
}

export function bilinear(a, w, h, x, y) {
  x = Math.max(0, Math.min(w - 1, x)); y = Math.max(0, Math.min(h - 1, y));
  const x0 = Math.floor(x), y0 = Math.floor(y), x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1);
  const fx = x - x0, fy = y - y0;
  return (a[y0 * w + x0] * (1 - fx) + a[y0 * w + x1] * fx) * (1 - fy) + (a[y1 * w + x0] * (1 - fx) + a[y1 * w + x1] * fx) * fy;
}

/* ---------------- 가장자리 색 번짐 제거 ----------------
   경계(반투명) 픽셀의 색을 가장 가까운 '확실한 피사체' 픽셀 색으로 대체 → 검정/흰 배경에 옛 배경색 테두리가 안 남게 */
let _fgNear = null, _fgDist = null;
// 편집기를 닫을 때 큰 임시 버퍼를 놓아줌
export function releaseCaches() { _fgNear = _fgDist = null; _mmLine = _mmG = _mmH = null; }
export function estimateForeground(buf, mask, W, H, fg, maxDist = 14) {
  const N = W * H;
  fg = fg || new Uint8ClampedArray(N * 4);
  if (!_fgNear || _fgNear.length !== N) { _fgNear = new Int32Array(N); _fgDist = new Float32Array(N); }
  const near = _fgNear.fill(-1), dist = _fgDist.fill(1e9);
  let minX = W, minY = H, maxX = -1, maxY = -1;
  for (let i = 0; i < N; i++) {
    const m = mask[i];
    if (m > 8) {
      const x = i % W, y = (i - x) / W;
      if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (m >= 247) { near[i] = i; dist[i] = 0; }
    }
  }
  if (maxX < 0) return fg;
  const relax = (i, j, x, y) => {
    const s = near[j]; if (s < 0) return;
    const sx = s % W, sy = (s - sx) / W;
    const d = (sx - x) * (sx - x) + (sy - y) * (sy - y);
    if (d < dist[i]) { dist[i] = d; near[i] = s; }
  };
  for (let y = minY; y <= maxY; y++) for (let x = minX; x <= maxX; x++) {
    const i = y * W + x; if (mask[i] <= 8 || mask[i] >= 247) continue;
    if (x > 0) relax(i, i - 1, x, y);
    if (y > 0) { relax(i, i - W, x, y); if (x > 0) relax(i, i - W - 1, x, y); if (x < W - 1) relax(i, i - W + 1, x, y); }
  }
  for (let y = maxY; y >= minY; y--) for (let x = maxX; x >= minX; x--) {
    const i = y * W + x; if (mask[i] <= 8 || mask[i] >= 247) continue;
    if (x < W - 1) relax(i, i + 1, x, y);
    if (y < H - 1) { relax(i, i + W, x, y); if (x < W - 1) relax(i, i + W + 1, x, y); if (x > 0) relax(i, i + W - 1, x, y); }
  }
  const md2 = maxDist * maxDist;
  for (let y = minY; y <= maxY; y++) for (let x = minX; x <= maxX; x++) {
    const i = y * W + x, m = mask[i], k = i * 4;
    if (m <= 8 || m >= 247 || near[i] < 0 || dist[i] > md2) { fg[k + 3] = 0; continue; }
    const s = near[i] * 4;
    // 피사체 쪽에 가까울수록 원래 색을 더 살림
    const t = Math.max(0, Math.min(1, (m / 255 - 0.55) / 0.42));
    const tt = t * t * (3 - 2 * t);
    fg[k] = buf[s] * (1 - tt) + buf[k] * tt;
    fg[k + 1] = buf[s + 1] * (1 - tt) + buf[k + 1] * tt;
    fg[k + 2] = buf[s + 2] * (1 - tt) + buf[k + 2] * tt;
    fg[k + 3] = 255;
  }
  // 바깥 영역은 무효 표시
  for (let y = 0; y < H; y++) {
    if (y >= minY && y <= maxY) {
      for (let x = 0; x < minX; x++) fg[(y * W + x) * 4 + 3] = 0;
      for (let x = maxX + 1; x < W; x++) fg[(y * W + x) * 4 + 3] = 0;
    } else {
      for (let x = 0; x < W; x++) fg[(y * W + x) * 4 + 3] = 0;
    }
  }
  return fg;
}

// 마스크 값(0~255) → 불투명도(0~1) 변환표. soft: 0(선명)~100(부드럽게), shift: -10(줄이기)~+10(늘리기)
export function alphaLUT(soft, shift) {
  const gain = 1 + (100 - soft) / 100 * 7;
  const s = -shift * 0.045;
  const lut = new Float32Array(256);
  for (let m = 0; m < 256; m++) {
    const v = (m / 255 - 0.5 + s) * gain + 0.5;
    lut[m] = v <= 0 ? 0 : v >= 1 ? 1 : v;
  }
  lut[0] = 0; lut[255] = 1;
  return lut;
}

// 영역 합성: out(RGBA)에 결과를 쓴다
// 모자이크: B×B 칸마다 평균 색. prev가 같은 칸 크기면 rect에 걸친 칸만 다시 계산
export function mosaicBlocks(buf, W, H, B, prev, rect) {
  const bw = Math.ceil(W / B), bh = Math.ceil(H / B);
  const m = prev && prev.B === B && prev.bw === bw && prev.bh === bh ? prev : { B, bw, bh, avg: new Uint8ClampedArray(bw * bh * 3) };
  const r = m === prev && rect ? rect : { x: 0, y: 0, w: W, h: H };
  const bx0 = Math.floor(r.x / B), by0 = Math.floor(r.y / B), bx1 = Math.min(bw, Math.ceil((r.x + r.w) / B)), by1 = Math.min(bh, Math.ceil((r.y + r.h) / B));
  for (let by = by0; by < by1; by++) for (let bx = bx0; bx < bx1; bx++) {
    let s0 = 0, s1 = 0, s2 = 0, n = 0;
    const ye = Math.min(H, (by + 1) * B), xe = Math.min(W, (bx + 1) * B);
    for (let y = by * B; y < ye; y++) for (let x = bx * B, k = (y * W + x) * 4; x < xe; x++, k += 4) { s0 += buf[k]; s1 += buf[k + 1]; s2 += buf[k + 2]; n++; }
    const o = (by * bw + bx) * 3; m.avg[o] = s0 / n; m.avg[o + 1] = s1 / n; m.avg[o + 2] = s2 / n;
  }
  return m;
}

// mask: 255 = 그대로(선명), 0 = 배경. mode 'mosaic'이면 배경 자리를 모자이크(mos) 칸 색으로
export function composeInto(out, ow, buf, mask, fg, W, x0, y0, x1, y1, lut, mode, showMask, mos) {
  const C = mode === 'white' ? 255 : 0, mz = mode === 'mosaic' && mos;
  for (let y = y0; y < y1; y++) {
    let o = ((y - y0) * ow) * 4;
    for (let x = x0; x < x1; x++, o += 4) {
      const i = y * W + x, k = i * 4;
      let r = buf[k], g = buf[k + 1], b = buf[k + 2];
      if (mask && (mode !== 'none' || showMask)) {
        const a = lut[mask[i]];
        if (showMask) {
          if (a < 1) { const t = (1 - a) * 0.6; r = r * (1 - t) + 255 * t; g = g * (1 - t) + 40 * t; b = b * (1 - t) + 60 * t; }
        } else if (a < 1) {
          if (mz) {
            const o = (((y / mos.B) | 0) * mos.bw + ((x / mos.B) | 0)) * 3, t = 1 - a;
            r = r * a + mos.avg[o] * t; g = g * a + mos.avg[o + 1] * t; b = b * a + mos.avg[o + 2] * t;
          } else {
            if (fg && fg[k + 3]) { r = fg[k]; g = fg[k + 1]; b = fg[k + 2]; }
            r = r * a + C * (1 - a); g = g * a + C * (1 - a); b = b * a + C * (1 - a);
          }
        }
      }
      out[o] = r; out[o + 1] = g; out[o + 2] = b; out[o + 3] = 255;
    }
  }
}

// 브러시 한 번 찍기. 반환: 바뀐 영역
export function stampBrush(mask, W, H, cx, cy, R, hard, keep, buf, smart) {
  const x0 = Math.max(0, Math.floor(cx - R)), y0 = Math.max(0, Math.floor(cy - R));
  const x1 = Math.min(W, Math.ceil(cx + R) + 1), y1 = Math.min(H, Math.ceil(cy + R) + 1);
  const inner = R * hard;
  let c0 = 0, c1 = 0, c2 = 0;
  if (smart) {
    const k = (Math.min(H - 1, Math.max(0, Math.round(cy))) * W + Math.min(W - 1, Math.max(0, Math.round(cx)))) * 4;
    c0 = buf[k]; c1 = buf[k + 1]; c2 = buf[k + 2];
  }
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const d = Math.hypot(x - cx, y - cy);
    if (d > R) continue;
    let a = d <= inner ? 1 : 1 - (d - inner) / Math.max(1e-6, R - inner);
    a = a * a * (3 - 2 * a);
    const i = y * W + x;
    if (smart) {
      const k = i * 4, e0 = buf[k] - c0, e1 = buf[k + 1] - c1, e2 = buf[k + 2] - c2;
      a *= Math.exp(-(e0 * e0 + e1 * e1 + e2 * e2) / (2 * 38 * 38));
    }
    if (keep) { const v = a * 255; if (v > mask[i]) mask[i] = v; }
    else { const v = (1 - a) * 255; if (v < mask[i]) mask[i] = v; }
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/* ---------------- 먼지 자동 제거 (포토샵 '먼지와 스크래치' 방식 + 질감 보존) ----------------
   밝기 기준으로 주변보다 튀는 '작은 점'(지름 < 2r)만 찾아서, 주변 색으로 채우고
   가까운 곳의 잔무늬(가죽·천 질감)를 다시 얹는다. sel: 적용할 영역(0/그외), null이면 전체 */
// 최소/최대 필터 (van Herk–Gil–Werman): 반지름 r과 상관없이 픽셀당 몇 번의 비교만 함
let _mmLine = null, _mmG = null, _mmH = null;
function mmRow(src, so, dst, d0, L, r, isMax) {
  const k = 2 * r + 1, id = isMax ? -Infinity : Infinity;
  const Pk = Math.ceil((L + 2 * r) / k) * k;
  if (!_mmLine || _mmLine.length < Pk) { _mmLine = new Float32Array(Pk); _mmG = new Float32Array(Pk); _mmH = new Float32Array(Pk); }
  const line = _mmLine, g = _mmG, h = _mmH;
  for (let j = 0; j < Pk; j++) { const i = j - r; line[j] = i >= 0 && i < L ? src[so + i] : id; }
  for (let b = 0; b < Pk; b += k) {
    let q = line[b]; g[b] = q;
    for (let j = b + 1; j < b + k; j++) { const v = line[j]; q = isMax ? (v > q ? v : q) : (v < q ? v : q); g[j] = q; }
    q = line[b + k - 1]; h[b + k - 1] = q;
    for (let j = b + k - 2; j >= b; j--) { const v = line[j]; q = isMax ? (v > q ? v : q) : (v < q ? v : q); h[j] = q; }
  }
  for (let i = 0; i < L; i++) { const a = h[i], c = g[i + k - 1]; dst[d0 + i] = isMax ? (a > c ? a : c) : (a < c ? a : c); }
}
function transpose(src, w, h, dst) {
  const B = 32;
  for (let y0 = 0; y0 < h; y0 += B) for (let x0 = 0; x0 < w; x0 += B) {
    const y1 = Math.min(h, y0 + B), x1 = Math.min(w, x0 + B);
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) dst[x * h + y] = src[y * w + x];
  }
  return dst;
}
function minmax(src, w, h, r, isMax) {
  const a = new Float32Array(w * h), b = new Float32Array(w * h);
  for (let y = 0; y < h; y++) mmRow(src, y * w, a, y * w, w, r, isMax);
  transpose(a, w, h, b);
  for (let x = 0; x < w; x++) mmRow(b, x * h, a, x * h, h, r, isMax);
  return transpose(a, h, w, b);
}
export function minmaxNaive(src, w, h, r, isMax) {
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) { const o = y * w; for (let x = 0; x < w; x++) { let v = src[o + x]; for (let k = Math.max(0, x - r); k <= Math.min(w - 1, x + r); k++) { const q = src[o + k]; if (isMax ? q > v : q < v) v = q; } tmp[o + x] = v; } }
  for (let x = 0; x < w; x++) for (let y = 0; y < h; y++) { let v = tmp[y * w + x]; for (let k = Math.max(0, y - r); k <= Math.min(h - 1, y + r); k++) { const q = tmp[k * w + x]; if (isMax ? q > v : q < v) v = q; } out[y * w + x] = v; }
  return out;
}
export { minmax };

function dustCore(buf, W, H, sel, rx, ry, rw, rh, cx0, cy0, cx1, cy1, r, t, texture) {
  const n = rw * rh, L = new Float32Array(n);
  for (let y = 0; y < rh; y++) for (let x = 0; x < rw; x++) {
    const k = ((y + ry) * W + x + rx) * 4;
    L[y * rw + x] = 0.299 * buf[k] + 0.587 * buf[k + 1] + 0.114 * buf[k + 2];
  }
  const open = minmax(minmax(L, rw, rh, r, false), rw, rh, r, true);   // 밝은 점 제거본
  const close = minmax(minmax(L, rw, rh, r, true), rw, rh, r, false);  // 어두운 점 제거본
  // 주변 질감이 평소에 얼마나 튀는지(평균·편차)를 구해서, 그보다 '확실히' 튀는 점만 먼지로 본다
  const Db = new Float32Array(n), Dd = new Float32Array(n), Db2 = new Float32Array(n), Dd2 = new Float32Array(n);
  for (let i = 0; i < n; i++) { const b = L[i] - open[i], d = close[i] - L[i]; Db[i] = b; Dd[i] = d; Db2[i] = b * b; Dd2[i] = d * d; }
  const R2 = 4 * r + 4;
  const mb = boxFilter(Db, rw, rh, R2), vb = boxFilter(Db2, rw, rh, R2), md = boxFilter(Dd, rw, rh, R2), vd = boxFilter(Dd2, rw, rh, R2);
  const M0 = new Uint8Array(n);
  let any = 0;
  for (let i = 0; i < n; i++) {
    const x = i % rw, y = (i - x) / rw, gx = x + rx, gy = y + ry;
    if (gx < cx0 || gx >= cx1 || gy < cy0 || gy >= cy1) continue;
    if (sel && !sel[gy * W + gx]) continue;
    const sb = Math.sqrt(Math.max(0, vb[i] - mb[i] * mb[i])), sd = Math.sqrt(Math.max(0, vd[i] - md[i] * md[i]));
    if ((Db[i] > t.abs && Db[i] > mb[i] + t.z * sb) || (Dd[i] > t.abs * 1.2 && Dd[i] > md[i] + t.z * sd)) { M0[i] = 1; any++; }
  }
  if (!any) return 0;
  // 가장자리 번짐까지 넓힘
  const M = new Uint8Array(n), dr = r >= 5 ? 2 : 1;
  for (let y = 0; y < rh; y++) for (let x = 0; x < rw; x++) {
    if (!M0[y * rw + x]) continue;
    for (let dy = -dr; dy <= dr; dy++) for (let dx = -dr; dx <= dr; dx++) {
      const xx = x + dx, yy = y + dy; if (xx >= 0 && yy >= 0 && xx < rw && yy < rh) M[yy * rw + xx] = 1;
    }
  }
  // 먼지가 아닌 픽셀들로만 평균 낸 주변 색
  const rr = r + 2, W1 = new Float32Array(n), C = [new Float32Array(n), new Float32Array(n), new Float32Array(n)];
  for (let i = 0; i < n; i++) {
    const x = i % rw, y = (i - x) / rw, k = ((y + ry) * W + x + rx) * 4, w1 = M[i] ? 0 : 1;
    W1[i] = w1; C[0][i] = buf[k] * w1; C[1][i] = buf[k + 1] * w1; C[2][i] = buf[k + 2] * w1;
  }
  const bw = boxFilter(W1, rw, rh, rr), bc = C.map(c => boxFilter(c, rw, rh, rr));
  const offs = [[2 * r + 3, 0], [-(2 * r + 3), 0], [0, 2 * r + 3], [0, -(2 * r + 3)], [r + 2, r + 2], [-(r + 2), -(r + 2)]];
  let changed = 0;
  for (let i = 0; i < n; i++) {
    if (!M[i]) continue;
    const x = i % rw, y = (i - x) / rw, gx = x + rx, gy = y + ry;
    if (gx < cx0 || gx >= cx1 || gy < cy0 || gy >= cy1) continue;
    const wsum = bw[i]; if (wsum < 1e-3) continue;
    let v0 = bc[0][i] / wsum, v1 = bc[1][i] / wsum, v2 = bc[2][i] / wsum;
    if (texture) {
      for (const [dx, dy] of offs) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= rw || yy >= rh) continue;
        const j = yy * rw + xx; if (M[j] || bw[j] < 1e-3) continue;
        const kj = ((yy + ry) * W + xx + rx) * 4;
        v0 += buf[kj] - bc[0][j] / bw[j]; v1 += buf[kj + 1] - bc[1][j] / bw[j]; v2 += buf[kj + 2] - bc[2][j] / bw[j];
        break;
      }
    }
    const k = (gy * W + gx) * 4;
    buf[k] = v0; buf[k + 1] = v1; buf[k + 2] = v2;
    changed++;
  }
  return changed;
}

// rect 안(필요하면 타일로 나눠서) 먼지 제거. 반환: 바뀐 픽셀 수
export function removeDust(buf, W, H, sel, rect, r, sens, texture) {
  const t = { abs: Math.max(5, 22 - sens * 0.16), z: 8.5 - sens * 0.06 };
  const TILE = 768, pad = 3 * r + 6;
  let total = 0;
  for (let ty = rect.y; ty < rect.y + rect.h; ty += TILE) for (let tx = rect.x; tx < rect.x + rect.w; tx += TILE) {
    const cx0 = tx, cy0 = ty, cx1 = Math.min(rect.x + rect.w, tx + TILE), cy1 = Math.min(rect.y + rect.h, ty + TILE);
    const rx = Math.max(0, cx0 - pad), ry = Math.max(0, cy0 - pad);
    const rw = Math.min(W, cx1 + pad) - rx, rh = Math.min(H, cy1 + pad) - ry;
    total += dustCore(buf, W, H, sel, rx, ry, rw, rh, cx0, cy0, cx1, cy1, r, t, texture);
  }
  return total;
}

/* 바뀐 곳 묶기: before(영역 RGBA)와 buf를 비교해 바뀐 픽셀을 가까운 것끼리(2px 이내) 한 덩어리로.
   반환: [{x, y, r, px: 영역 안 픽셀 번호들, after: 바뀐 뒤 RGBA}] */
export function changedSpots(buf, W, before, rect, maxSpots = 20000) {
  const { x: rx, y: ry, w: rw, h: rh } = rect, n = rw * rh;
  const ch = new Uint8Array(n);
  for (let y = 0; y < rh; y++) {
    let i = ((y + ry) * W + rx) * 4, j = y * rw * 4;
    for (let x = 0; x < rw; x++, i += 4, j += 4)
      if (buf[i] !== before[j] || buf[i + 1] !== before[j + 1] || buf[i + 2] !== before[j + 2]) ch[y * rw + x] = 1;
  }
  const spots = [], st = [];
  for (let s0 = 0; s0 < n && spots.length < maxSpots; s0++) {
    if (ch[s0] !== 1) continue;
    ch[s0] = 2; st.length = 0; st.push(s0);
    const px = [];
    let mnx = rw, mxx = -1, mny = rh, mxy = -1;
    while (st.length) {
      const q = st.pop(); px.push(q);
      const x = q % rw, y = (q - x) / rw;
      if (x < mnx) mnx = x; if (x > mxx) mxx = x; if (y < mny) mny = y; if (y > mxy) mxy = y;
      for (let dy = -2; dy <= 2; dy++) {
        const yy = y + dy; if (yy < 0 || yy >= rh) continue;
        for (let dx = -2; dx <= 2; dx++) {
          const xx = x + dx; if (xx < 0 || xx >= rw) continue;
          const k = yy * rw + xx; if (ch[k] === 1) { ch[k] = 2; st.push(k); }
        }
      }
    }
    const P = Int32Array.from(px), A = new Uint8ClampedArray(P.length * 4);
    for (let t = 0; t < P.length; t++) {
      const q = P[t], x = q % rw, y = (q - x) / rw, i = ((y + ry) * W + x + rx) * 4;
      A[t * 4] = buf[i]; A[t * 4 + 1] = buf[i + 1]; A[t * 4 + 2] = buf[i + 2]; A[t * 4 + 3] = buf[i + 3];
    }
    spots.push({ x: rx + (mnx + mxx) / 2, y: ry + (mny + mxy) / 2, r: Math.max(mxx - mnx, mxy - mny) / 2 + 1,
      bx: rx + mnx, by: ry + mny, bw: mxx - mnx + 1, bh: mxy - mny + 1, px: P, after: A, keep: false });
  }
  return spots;
}
// 한 덩어리를 원래대로(keep=true) 또는 지운 상태로
export function setSpot(buf, W, before, rect, sp, keep) {
  const { x: rx, y: ry, w: rw } = rect, P = sp.px, A = sp.after;
  for (let t = 0; t < P.length; t++) {
    const q = P[t], x = q % rw, y = (q - x) / rw, i = ((y + ry) * W + x + rx) * 4;
    if (keep) { const j = q * 4; buf[i] = before[j]; buf[i + 1] = before[j + 1]; buf[i + 2] = before[j + 2]; }
    else { buf[i] = A[t * 4]; buf[i + 1] = A[t * 4 + 1]; buf[i + 2] = A[t * 4 + 2]; }
  }
  sp.keep = keep;
}
