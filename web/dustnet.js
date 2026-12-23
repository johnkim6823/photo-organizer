// 먼지·얼룩 찾는 AI (dustnet) — 내 보정 사진(원본 ↔ 보정본)에서 '내가 지운 곳'을 배운 작은 U-Net
// 사진을 반 크기로 줄여서 AI에 넣고(계산은 ai-worker.js), 나온 확률맵으로 지울 곳(구멍)을 정한 뒤
// 우선 주변 색으로 빠르게 메워 둠 → 이어서 LaMa(AI 채우기)가 자연스럽게 다시 그림

// 2×2 평균으로 반 크기 RGBA
export function halfRGBA(buf, W, H) {
  const w = W >> 1, h = H >> 1, d = new Uint8ClampedArray(w * h * 4);
  const S = W * 4;
  for (let y = 0; y < h; y++) {
    let i = 2 * y * S, j = y * w * 4;
    for (let x = 0; x < w; x++, i += 8, j += 4) {
      d[j] = (buf[i] + buf[i + 4] + buf[i + S] + buf[i + S + 4] + 2) >> 2;
      d[j + 1] = (buf[i + 1] + buf[i + 5] + buf[i + S + 1] + buf[i + S + 5] + 2) >> 2;
      d[j + 2] = (buf[i + 2] + buf[i + 6] + buf[i + S + 2] + buf[i + S + 6] + 2) >> 2;
      d[j + 3] = 255;
    }
  }
  return { d, w, h };
}

// 확률맵(반 크기, 0~255) → 원래 크기 구멍. thr 이상인 곳 + grow칸 넓힘. area: 찾을 범위(원래 크기, 1=찾음) 있으면 그 안만
export function holesFromProb(prob, w, h, W, H, thr, grow = 2, area = null) {
  const sel = new Uint8Array(W * H), t = Math.round(thr * 255);
  for (let y = 0; y < H; y++) {
    const py = Math.min(h - 1, y >> 1) * w;
    for (let x = 0; x < W; x++) if (prob[py + Math.min(w - 1, x >> 1)] >= t) sel[y * W + x] = 1;
  }
  const out = grow > 0 ? grow8(sel, W, H, grow) : sel;
  if (area) for (let i = 0; i < out.length; i++) if (!area[i]) out[i] = 0;
  return out;
}
// 이진 팽창 (가로·세로 따로, 네모 모양)
function grow8(b, W, H, r) {
  const t = new Uint8Array(W * H), o = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    const row = y * W; let last = -1e9;
    for (let x = 0; x < W; x++) { if (b[row + x]) last = x; if (x - last <= r) t[row + x] = 1; }
    last = 1e9;
    for (let x = W - 1; x >= 0; x--) { if (b[row + x]) last = x; if (last - x <= r) t[row + x] = 1; }
  }
  for (let x = 0; x < W; x++) {
    let last = -1e9;
    for (let y = 0; y < H; y++) { if (t[y * W + x]) last = y; if (y - last <= r) o[y * W + x] = 1; }
    last = 1e9;
    for (let y = H - 1; y >= 0; y--) { if (t[y * W + x]) last = y; if (last - y <= r) o[y * W + x] = 1; }
  }
  return o;
}

/* 구멍을 주변 색으로 메움 (pull-push: 작게 줄여 가며 아는 색을 모으고, 다시 키우며 빈 곳을 채움)
   256칸 타일마다 가장자리 24칸을 더 보고 계산. 반환: 바뀐 픽셀 수 */
export function fillHoles(buf, W, H, sel) {
  const T = 256, M = 24;
  let changed = 0;
  for (let ty = 0; ty < H; ty += T) for (let tx = 0; tx < W; tx += T) {
    const ex = Math.min(W, tx + T), ey = Math.min(H, ty + T);
    let any = false;
    for (let y = ty; y < ey && !any; y++) for (let x = tx; x < ex; x++) if (sel[y * W + x]) { any = true; break; }
    if (!any) continue;
    const x0 = Math.max(0, tx - M), y0 = Math.max(0, ty - M), x1 = Math.min(W, ex + M), y1 = Math.min(H, ey + M);
    changed += pullPush(buf, W, sel, x0, y0, x1 - x0, y1 - y0, tx, ty, ex, ey);
  }
  return changed;
}
function pullPush(buf, W, sel, x0, y0, w, h, ox0, oy0, ox1, oy1) {
  // 0단계: 아는 곳(구멍 아님)만 무게 1
  const lv = [];
  let cw = w, ch = h, R = new Float32Array(w * h), G = new Float32Array(w * h), B = new Float32Array(w * h), Wt = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const q = y * w + x, g = (y + y0) * W + x + x0;
    if (sel[g]) continue;
    const i = g * 4; R[q] = buf[i]; G[q] = buf[i + 1]; B[q] = buf[i + 2]; Wt[q] = 1;
  }
  lv.push({ w: cw, h: ch, R, G, B, Wt });
  // 줄이기: 2×2 합 (무게 곱한 색의 합 / 무게 합). 무게는 1로 자름
  while (cw > 1 || ch > 1) {
    const pw = cw, ph = ch, P = lv[lv.length - 1];
    cw = Math.max(1, (pw + 1) >> 1); ch = Math.max(1, (ph + 1) >> 1);
    const r = new Float32Array(cw * ch), g = new Float32Array(cw * ch), b = new Float32Array(cw * ch), wt = new Float32Array(cw * ch);
    for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) {
      const s = y * pw + x, d = (y >> 1) * cw + (x >> 1), a = P.Wt[s];
      if (!a) continue;
      r[d] += P.R[s] * a; g[d] += P.G[s] * a; b[d] += P.B[s] * a; wt[d] += a;
    }
    let full = true;
    for (let k = 0; k < wt.length; k++) {
      const a = wt[k];
      if (a > 0) { r[k] /= a; g[k] /= a; b[k] /= a; wt[k] = a > 1 ? 1 : a; } else full = false;
    }
    lv.push({ w: cw, h: ch, R: r, G: g, B: b, Wt: wt });
    if (full && wt.every(v => v >= 1)) break;
  }
  // 키우기: 거친 단계 값을 양선형으로 가져와 모자란 무게만큼 섞음
  for (let l = lv.length - 2; l >= 0; l--) {
    const C = lv[l], P = lv[l + 1];
    for (let y = 0; y < C.h; y++) {
      let fy = (y + 0.5) / 2 - 0.5; fy = fy < 0 ? 0 : fy > P.h - 1 ? P.h - 1 : fy;
      const ya = fy | 0, yb = ya + 1 < P.h ? ya + 1 : ya, ty = fy - ya;
      for (let x = 0; x < C.w; x++) {
        const q = y * C.w + x, a = C.Wt[q];
        if (a >= 1) continue;
        let fx = (x + 0.5) / 2 - 0.5; fx = fx < 0 ? 0 : fx > P.w - 1 ? P.w - 1 : fx;
        const xa = fx | 0, xb = xa + 1 < P.w ? xa + 1 : xa, tx = fx - xa;
        const i00 = ya * P.w + xa, i01 = ya * P.w + xb, i10 = yb * P.w + xa, i11 = yb * P.w + xb;
        const w00 = (1 - tx) * (1 - ty), w01 = tx * (1 - ty), w10 = (1 - tx) * ty, w11 = tx * ty;
        const ur = P.R[i00] * w00 + P.R[i01] * w01 + P.R[i10] * w10 + P.R[i11] * w11;
        const ug = P.G[i00] * w00 + P.G[i01] * w01 + P.G[i10] * w10 + P.G[i11] * w11;
        const ub = P.B[i00] * w00 + P.B[i01] * w01 + P.B[i10] * w10 + P.B[i11] * w11;
        C.R[q] = C.R[q] * a + ur * (1 - a); C.G[q] = C.G[q] * a + ug * (1 - a); C.B[q] = C.B[q] * a + ub * (1 - a); C.Wt[q] = 1;
      }
    }
    if (l) { lv[l + 1] = null; }
  }
  const L0 = lv[0];
  let n = 0;
  for (let y = oy0; y < oy1; y++) for (let x = ox0; x < ox1; x++) {
    const g = y * W + x;
    if (!sel[g]) continue;
    const q = (y - y0) * w + (x - x0), i = g * 4;
    const r = Math.round(L0.R[q]), gg = Math.round(L0.G[q]), b = Math.round(L0.B[q]);
    if (r !== buf[i] || gg !== buf[i + 1] || b !== buf[i + 2]) n++;
    buf[i] = r; buf[i + 1] = gg; buf[i + 2] = b;
  }
  return n;
}
