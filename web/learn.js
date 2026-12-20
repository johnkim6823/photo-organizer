// 내 보정으로 '어디를 지울지' 배우기
// - 자동 찾기가 찾은 곳(후보)마다 특징을 재고, 내가 지웠는지(1) 살렸는지(0)를 모아 작은 판별 모델(로지스틱 회귀)을 학습
// - 다음 자동 찾기에서: 살릴 것 같은 곳은 빼거나(아주 확실하면) 검토에서 미리 '그대로 둠'으로 표시
// - 지우는 AI(LaMa)는 건드리지 않음 — 결과가 LaMa가 채운 것이라 다시 학습해도 나아지지 않기 때문
import { removeDust, changedSpots } from './imgproc.js';

export const FEAT = ['넓이', '길이', '밝기차', '밝기차크기', '봉우리', '주변얼룩짐', '주변무늬', '색', '주변색', '색차', '건프라', '세로위치', '얼룩', '꽉참', '길쭉함'];
export const NF = FEAT.length;
export const LEARN_MIN = { total: 40, each: 10, bacc: 0.6 };   // 이만큼 모이고, 맞춘 비율이 이보다 높아야 사용
export const P_DROP = 0.15, P_KEEP = 0.4;                         // 이보다 낮으면 빼기 / 검토에서 미리 '그대로 둠'

const lum = (b, i) => 0.299 * b[i] + 0.587 * b[i + 1] + 0.114 * b[i + 2];
const chroma = (b, i) => Math.max(b[i], b[i + 1], b[i + 2]) - Math.min(b[i], b[i + 1], b[i + 2]);

/* 한 후보의 특징. img: 원본(보정 전) RGBA, W·H 크기, ox·oy: img가 전체 사진에서 시작하는 자리(일부만 잘라 넘길 때),
   fullW·fullH: 전체 사진 크기, sp: changedSpots 결과(px는 rect 안 번호), rect: 그때 쓴 범위(img 기준), subj: img와 같은 크기의 건프라 확률(0~255) 또는 null */
export function spotFeatures(img, W, H, sp, rect, o = {}) {
  const { oy = 0, fullW = W, fullH = H, subj = null, kind = sp.kind } = o;
  const rw = rect.w, P = sp.px, n = P.length;
  let sL = 0, sC = 0, sS = 0, mn = 255, mx = 0;
  for (let t = 0; t < n; t++) {
    const q = P[t], x = q % rw + rect.x, y = ((q / rw) | 0) + rect.y, k = y * W + x, i = k * 4, l = lum(img, i);
    sL += l; sC += chroma(img, i); if (l < mn) mn = l; if (l > mx) mx = l;
    if (subj) sS += subj[k];
  }
  const muS = sL / n, chS = sC / n;
  // 주변 띠: 덩어리 상자를 넓힌 테두리 (안쪽 상자 +2는 뺌)
  const md = Math.max(sp.bw, sp.bh), m = Math.max(4, Math.round(md * 0.6));
  const x0 = Math.max(0, sp.bx - m), y0 = Math.max(0, sp.by - m), x1 = Math.min(W - 1, sp.bx + sp.bw - 1 + m), y1 = Math.min(H - 1, sp.by + sp.bh - 1 + m);
  const ix0 = sp.bx - 2, iy0 = sp.by - 2, ix1 = sp.bx + sp.bw + 1, iy1 = sp.by + sp.bh + 1;
  let rN = 0, rL = 0, rL2 = 0, rC = 0, rG = 0;
  const step = Math.max(1, Math.round(Math.sqrt(((x1 - x0 + 1) * (y1 - y0 + 1)) / 1500)));   // 큰 얼룩은 띠를 성기게
  for (let y = y0; y <= y1; y += step) for (let x = x0; x <= x1; x += step) {
    if (x >= ix0 && x <= ix1 && y >= iy0 && y <= iy1) continue;
    const i = (y * W + x) * 4, l = lum(img, i);
    rN++; rL += l; rL2 += l * l; rC += chroma(img, i);
    if (x + 1 < W && y + 1 < H) rG += Math.abs(lum(img, i + 4) - l) + Math.abs(lum(img, i + W * 4) - l);
  }
  rN = Math.max(1, rN);
  const muR = rL / rN, sdR = Math.sqrt(Math.max(0, rL2 / rN - muR * muR)), chR = rC / rN, gR = rG / rN;
  const sc = Math.min(fullW, fullH) / 1000, d = muS - muR, peak = d < 0 ? mn - muR : mx - muR;
  const cy = sp.by + sp.bh / 2 + oy;
  return [
    Math.log1p(n / (sc * sc)), Math.log1p(md / sc), d / 32, Math.abs(d) / 32, peak / 64, sdR / 16, gR / 8,
    chS / 32, chR / 32, (chS - chR) / 32, subj ? sS / n / 255 : 0.5, cy / fullH, kind === 'stain' ? 1 : 0,
    n / (sp.bw * sp.bh), Math.log(Math.max(sp.bw, sp.bh) / Math.max(1, Math.min(sp.bw, sp.bh))),
  ].map(v => Math.round(v * 1e4) / 1e4);
}

/* 후보 찾기 (자동 찾기의 먼지 찾기와 같은 방식, 결과 사진은 버림) */
export function dustCandidates(img, W, H, sel, rect, dust, sens, tex) {
  const work = img.slice();
  removeDust(work, W, H, sel, rect, dust, sens, tex);
  const before = new Uint8ClampedArray(rect.w * rect.h * 4);
  for (let y = 0; y < rect.h; y++) before.set(img.subarray(((y + rect.y) * W + rect.x) * 4, ((y + rect.y) * W + rect.x + rect.w) * 4), y * rect.w * 4);
  return changedSpots(work, W, before, rect);
}

/* 원본과 내가 보정한 결과를 비교해 학습 자료 만들기
   erased: W*H, 1 = 내가 바꾼(지운) 곳. 후보가 지운 곳과 절반 넘게 겹치면 1(지울 곳), 아니면 0(둘 곳).
   지운 곳 안에서만 아주 민감하게 다시 찾은 후보는 '놓친 먼지'로 1 */
export function harvest(img, W, H, erased, o) {
  const { dust, sens, tex, subj = null, fullW = W, fullH = H, ox = 0, oy = 0 } = o;
  const rect = { x: 0, y: 0, w: W, h: H }, out = [];
  const cand = dustCandidates(img, W, H, null, rect, dust, Math.min(100, sens + 10), tex);
  const hit = new Uint8Array(W * H);
  for (const sp of cand) {
    let k = 0; for (let t = 0; t < sp.px.length; t++) k += erased[sp.px[t]];
    const y = k * 2 > sp.px.length ? 1 : 0;
    if (y) for (let t = 0; t < sp.px.length; t++) hit[sp.px[t]] = 1;
    out.push({ f: spotFeatures(img, W, H, sp, rect, { subj, fullW, fullH, ox, oy, kind: 'dust' }), y, src: 'past' });
  }
  if (erased.some(v => v)) {
    for (const sp of dustCandidates(img, W, H, erased, rect, dust, 95, tex)) {
      let k = 0; for (let t = 0; t < sp.px.length; t++) k += hit[sp.px[t]];
      if (k) continue;   // 위에서 이미 셈
      out.push({ f: spotFeatures(img, W, H, sp, rect, { subj, fullW, fullH, ox, oy, kind: 'dust' }), y: 1, src: 'miss' });
    }
  }
  return out;
}

/* 원본과 보정본의 차이 → 지운 곳. 너무 많이 바뀌었으면(회전·배경 바꾸기 등) null */
export function diffMask(a, b, W, H, thr = 30, maxFrac = 0.03) {
  const n = W * H, m = new Uint8Array(n);
  let c = 0;
  for (let q = 0, i = 0; q < n; q++, i += 4) {
    const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
    if (d > thr) { m[q] = 1; c++; }
  }
  if (c > n * maxFrac) return null;
  // 점 하나짜리(JPEG 잡티)는 버리고, 남은 곳은 2픽셀 넓힘
  const o = new Uint8Array(n);
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
    const q = y * W + x; if (!m[q]) continue;
    if (m[q - 1] + m[q + 1] + m[q - W] + m[q + W] + m[q - W - 1] + m[q - W + 1] + m[q + W - 1] + m[q + W + 1] < 2) continue;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const yy = y + dy, xx = x + dx; if (yy >= 0 && yy < H && xx >= 0 && xx < W) o[yy * W + xx] = 1; }
  }
  return { mask: o, frac: c / n };
}

/* ---------- 모델: 로지스틱 회귀 (특징 표준화 + L2, 지운 곳·살린 곳 수를 맞춰 가중) ---------- */
function fit(X, Y, iters = 400, lr = 0.5, l2 = 1e-3) {
  const n = X.length, d = X[0].length, mu = new Float64Array(d), sd = new Float64Array(d);
  for (const x of X) for (let j = 0; j < d; j++) mu[j] += x[j] / n;
  for (const x of X) for (let j = 0; j < d; j++) sd[j] += (x[j] - mu[j]) ** 2 / n;
  for (let j = 0; j < d; j++) sd[j] = Math.sqrt(sd[j]) || 1;
  const Z = X.map(x => x.map((v, j) => (v - mu[j]) / sd[j]));
  const pos = Y.reduce((a, y) => a + y, 0), neg = n - pos;
  const wt = Y.map(y => n / (2 * (y ? Math.max(1, pos) : Math.max(1, neg))));
  const w = new Float64Array(d), g = new Float64Array(d);
  let b = 0;
  for (let it = 0; it < iters; it++) {
    g.fill(0); let gb = 0;
    for (let i = 0; i < n; i++) {
      let s = b; const z = Z[i]; for (let j = 0; j < d; j++) s += w[j] * z[j];
      const e = (1 / (1 + Math.exp(-s)) - Y[i]) * wt[i];
      for (let j = 0; j < d; j++) g[j] += e * z[j];
      gb += e;
    }
    for (let j = 0; j < d; j++) w[j] -= lr * (g[j] / n + l2 * w[j]);
    b -= lr * gb / n;
  }
  return { w: Array.from(w), b, mu: Array.from(mu), sd: Array.from(sd) };
}
export function predict(m, f) {
  let s = m.b; for (let j = 0; j < m.w.length; j++) s += m.w[j] * (f[j] - m.mu[j]) / m.sd[j];
  return 1 / (1 + Math.exp(-s));
}
// 지운 곳·살린 곳을 각각 얼마나 맞히는지의 평균 (한쪽이 훨씬 많아도 공정하게)
function bacc(m, X, Y) {
  let tp = 0, tn = 0, p = 0, q = 0;
  X.forEach((x, i) => { const y = predict(m, x) >= 0.5 ? 1 : 0; if (Y[i]) { p++; tp += y; } else { q++; tn += 1 - y; } });
  return ((p ? tp / p : 1) + (q ? tn / q : 1)) / 2;
}
/* 학습: samples = [{f, y}] → { model, n, pos, neg, bacc(5겹 교차 검증), active } */
export function train(samples, seed = 1) {
  const S = samples.filter(s => s.f && s.f.length === NF);
  const pos = S.filter(s => s.y).length, neg = S.length - pos;
  const info = { n: S.length, pos, neg, bacc: 0, active: false, model: null };
  if (S.length < LEARN_MIN.total || pos < LEARN_MIN.each || neg < LEARN_MIN.each) return info;
  let r = seed; const rnd = () => (r = (r * 1103515245 + 12345) % 2147483648) / 2147483648;
  const idx = S.map((_, i) => i).sort(() => rnd() - 0.5), K = 5;
  let acc = 0;
  for (let k = 0; k < K; k++) {
    const te = idx.filter((_, i) => i % K === k), tr = idx.filter((_, i) => i % K !== k);
    const m = fit(tr.map(i => S[i].f), tr.map(i => S[i].y));
    acc += bacc(m, te.map(i => S[i].f), te.map(i => S[i].y)) / K;
  }
  info.bacc = Math.round(acc * 1000) / 1000;
  info.model = fit(S.map(s => s.f), S.map(s => s.y));
  info.active = info.bacc >= LEARN_MIN.bacc;
  return info;
}

/* ISNet 1024×1024 확률 → 사진 크기 0~255 (보정 화면의 건프라 찾기와 같은 계산) */
export function upsampleProb(prob, W, H, S = 1024) {
  const out = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    const gy = Math.min(S - 1, Math.max(0, (y + 0.5) * S / H - 0.5)), y0 = gy | 0, r0 = y0 * S, r1 = Math.min(S - 1, y0 + 1) * S, fy = gy - y0, o = y * W;
    for (let x = 0; x < W; x++) {
      const gx = Math.min(S - 1, Math.max(0, (x + 0.5) * S / W - 0.5)), x0 = gx | 0, x1 = Math.min(S - 1, x0 + 1), fx = gx - x0;
      const a = prob[r0 + x0], b = prob[r0 + x1], c = prob[r1 + x0], d = prob[r1 + x1];
      out[o + x] = (255 * ((a + (b - a) * fx) * (1 - fy) + (c + (d - c) * fx) * fy) + 0.5) | 0;
    }
  }
  return out;
}
