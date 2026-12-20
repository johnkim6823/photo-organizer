// 얼룩 지우기 (물 얼룩·번진 자국) — 브러시와 'AI 자동 찾기' 공용
//
// 사진마다 초점이 맞은 곳은 질감이 또렷하고, 초점 밖은 흐려요. 같은 바닥이라도 위치에 따라
// 질감 세기가 몇 배씩 달라서, 얼룩을 지울 때 질감을 다른 곳에서 가져오면 초점이 안 맞아 티가 나요.
// 그래서
//   ① 밝기·색(넓은 흐름)만 주변에 맞추고          → 얼룩 자체가 사라짐
//   ② 질감(잔무늬)은 그 자리의 것을 그대로 쓰되    → 초점(선명도)이 저절로 맞음
//   ③ 질감 세기만 '선명도가 같은' 주변에 맞춰요     → 얼룩 때문에 죽은 질감을 살림
// 선명도는 '가는 무늬 ÷ 굵은 무늬' 비율이라 얼룩으로 어두워져도 거의 안 변해요. 그래서 얼룩 안에서도
// 그 자리의 초점을 알 수 있고, 같은 초점의 주변을 찾아 질감 세기를 가져올 수 있어요.
//
// 계산은 얼룩 크기에 맞춰 줄인 격자(q)에서 하고, 질감 세기·선명도는 원래 해상도에서 재서 모아요.
import { boxFilter, minmax } from './imgproc.js';

const luma = (r, g, b) => 0.299 * r + 0.587 * g + 0.114 * b;

// 정규화 흐림: m(0~1)인 곳의 값만 평균 (2번 박스 = 삼각형 가중)
function nc(x, m, w, h, r, msum) {
  const n = w * h, xm = new Float32Array(n);
  for (let i = 0; i < n; i++) xm[i] = x[i] * m[i];
  const a = boxFilter(boxFilter(xm, w, h, r), w, h, r);
  const b = msum || boxFilter(boxFilter(m, w, h, r), w, h, r);
  for (let i = 0; i < n; i++) a[i] = b[i] > 1e-3 ? a[i] / b[i] : x[i];
  return a;
}
const blur2 = (x, w, h, r) => boxFilter(boxFilter(x, w, h, r), w, h, r);
// m 안의 값만 보고 최소/최대 (m 밖은 그대로)
function morphM(lo, m, w, h, S, isMax) {
  const n = w * h, a = new Float32Array(n), fill = isMax ? -1e9 : 1e9;
  for (let i = 0; i < n; i++) a[i] = m[i] > 0 ? lo[i] : fill;
  const o = minmax(a, w, h, S, isMax);
  for (let i = 0; i < n; i++) if (!(m[i] > 0)) o[i] = lo[i];
  return o;
}
const openM = (x, m, w, h, S) => morphM(morphM(x, m, w, h, S, false), m, w, h, S, true);   // 밝은 얼룩 걷기
const closeM = (x, m, w, h, S) => morphM(morphM(x, m, w, h, S, true), m, w, h, S, false);  // 어두운 얼룩 걷기
function bgOf(x, m, w, h, S, mode) {
  return mode === 'dark' ? closeM(x, m, w, h, S) : mode === 'light' ? openM(x, m, w, h, S) : closeM(openM(x, m, w, h, S), m, w, h, S);
}
// 이진 팽창 (r칸)
export function dilate(b, w, h, r) {
  const f = new Float32Array(w * h);
  for (let i = 0; i < f.length; i++) f[i] = b[i] ? 1 : 0;
  const o = boxFilter(f, w, h, r), out = new Uint8Array(w * h);
  for (let i = 0; i < o.length; i++) out[i] = o[i] > 1e-4 ? 1 : 0;
  return out;
}

/* 격자 값을 원래 해상도로 (칸 가운데 기준 양선형).
   가로 위치·비율은 한 번만 계산해 두고(G.x0/x1/fx), 줄마다 세로 위치(rowOf)만 구해서 씀 */
function upGrid(qw, qh, f, rw, rh) {
  const x0 = new Int32Array(rw), x1 = new Int32Array(rw), fx = new Float64Array(rw);
  for (let x = 0; x < rw; x++) {
    let g = (x + 0.5) / f - 0.5; g = g < 0 ? 0 : g > qw - 1 ? qw - 1 : g;
    const a = g | 0; x0[x] = a; x1[x] = a + 1 < qw ? a + 1 : a; fx[x] = g - a;
  }
  const row = { r0: 0, r1: 0, fy: 0 };
  const rowOf = (y) => {
    let g = (y + 0.5) / f - 0.5; g = g < 0 ? 0 : g > qh - 1 ? qh - 1 : g;
    const a = g | 0; row.r0 = a * qw; row.r1 = (a + 1 < qh ? a + 1 : a) * qw; row.fy = g - a;
    return row;
  };
  return { x0, x1, fx, rowOf };
}
// (계산 순서는 예전 함수와 같게: 가로 먼저, 그다음 세로)
function bil(arr, r0, r1, a, b, fx, fy) {
  const t = arr[r0 + a] + (arr[r0 + b] - arr[r0 + a]) * fx;
  return t + ((arr[r1 + a] + (arr[r1 + b] - arr[r1 + a]) * fx) - t) * fy;
}

/* 원래 해상도에서 질감 세기·선명도를 재서 q 칸마다 평균
   E: 잔무늬(원본 − 흐린 밝기)² 평균,  e12/e23: 가는/굵은 무늬 에너지 → 선명도 = √(e12/e23) */
function measureTexture(buf, W, rx, ry, rw, rh, f, qw, qh, loL, G, xq) {
  const n = qw * qh, E = new Float32Array(n), e12 = new Float32Array(n), e23 = new Float32Array(n), cnt = new Float32Array(n);
  const BAND = 384, M = 8, maxH = Math.min(rh, BAND + 2 * M);
  const L = new Float32Array(rw * maxH), B1 = new Float32Array(rw * maxH), B2 = new Float32Array(rw * maxH), B3 = new Float32Array(rw * maxH);
  const { x0: X0, x1: X1, fx: FX } = G;
  for (let b0 = 0; b0 < rh; b0 += BAND) {
    const b1 = Math.min(rh, b0 + BAND), y0 = Math.max(0, b0 - M), y1 = Math.min(rh, b1 + M), bh = y1 - y0;
    for (let y = 0; y < bh; y++) { let i = ((y + y0 + ry) * W + rx) * 4; const o = y * rw; for (let x = 0; x < rw; x++, i += 4) L[o + x] = luma(buf[i], buf[i + 1], buf[i + 2]); }
    const Lb = bh === maxH ? L : L.subarray(0, rw * bh);
    boxFilter(Lb, rw, bh, 1, B1); boxFilter(Lb, rw, bh, 3, B2); boxFilter(Lb, rw, bh, 7, B3);
    for (let y = b0; y < b1; y++) {
      const ly = y - y0, row = ((y / f) | 0) * qw, o = ly * rw, { r0, r1, fy } = G.rowOf(y);
      for (let x = 0; x < rw; x++) {
        const q = row + xq[x], k = o + x;
        const hf = L[k] - bil(loL, r0, r1, X0[x], X1[x], FX[x], fy), d1 = B1[k] - B2[k], d2 = B2[k] - B3[k];
        E[q] += hf * hf; e12[q] += d1 * d1; e23[q] += d2 * d2; cnt[q]++;
      }
    }
  }
  for (let q = 0; q < n; q++) { const c = cnt[q] || 1; E[q] /= c; e12[q] /= c; e23[q] /= c; }
  return { E, e12, e23 };
}

/**
 * o = {
 *   rect: {x,y,w,h}  작업 범위 (자동이면 사진 전체)
 *   sel: Uint8Array(W*H) | null   브러시로 칠한 곳 (자동이면 null)
 *   subj: Uint8Array(W*H) | null  AI가 찾은 건프라(0~255) — 자동일 때 빼고, 닿은 얼룩(그림자)은 제외
 *   S: 얼룩 크기(px), strength: 0~1, mode: 'dark'|'light'|'both',
 *   auto: bool, sens: 1~100, texMatch: bool (질감 세기를 같은 초점 주변에 맞추기)
 * }
 * 반환 { changed, rect(바뀐 범위), comps, label, grid } — buf는 바로 고쳐짐
 */
export function stainCore(buf, W, H, o) {
  const S = Math.max(4, Math.round(o.S)), k = Math.max(0, Math.min(1, o.strength ?? 1)), mode = o.mode || 'both';
  const pad = o.sel ? 2 * S + 4 : S + 4;
  const rx = Math.max(0, o.rect.x - pad), ry = Math.max(0, o.rect.y - pad);
  const rw = Math.min(W, o.rect.x + o.rect.w + pad) - rx, rh = Math.min(H, o.rect.y + o.rect.h + pad) - ry;
  const none = { changed: 0, rect: { x: rx, y: ry, w: Math.max(0, rw), h: Math.max(0, rh) }, comps: [] };
  if (rw < 8 || rh < 8) return none;
  const f = Math.max(1, Math.min(8, Math.round(S / 24)));
  const qw = Math.ceil(rw / f), qh = Math.ceil(rh / f), n = qw * qh;
  const Sq = Math.max(3, Math.round(S / f)), Sm = Math.max(3, Math.round(Sq * (o.morphMul ?? 1))), rs = Math.max(1, Math.round(Sq / (o.auto ? 4 : 6))), rb = Math.max(1, Math.round(Sq / 3));

  // 1. 줄이기
  const C = [new Float32Array(n), new Float32Array(n), new Float32Array(n)], cnt = new Float32Array(n);
  const selq = o.sel ? new Float32Array(n) : null, subq = o.subj ? new Float32Array(n) : null;
  const xq = new Int32Array(rw); for (let x = 0; x < rw; x++) xq[x] = (x / f) | 0;
  for (let y = 0; y < rh; y++) {
    const row = ((y / f) | 0) * qw; let i = ((y + ry) * W + rx) * 4, j = (y + ry) * W + rx;
    for (let x = 0; x < rw; x++, i += 4, j++) {
      const q = row + xq[x];
      C[0][q] += buf[i]; C[1][q] += buf[i + 1]; C[2][q] += buf[i + 2]; cnt[q]++;
      if (selq && o.sel[j]) selq[q]++;
      if (subq) subq[q] += o.subj[j];
    }
  }
  const Lq = new Float32Array(n);
  for (let q = 0; q < n; q++) {
    const c = cnt[q] || 1; C[0][q] /= c; C[1][q] /= c; C[2][q] /= c;
    if (selq) selq[q] /= c; if (subq) subq[q] /= c * 255;
    Lq[q] = luma(C[0][q], C[1][q], C[2][q]);
  }
  // 2. 다룰 곳 m: 칠한 곳(또는 전체) − 건프라 − 너무 어둡거나 하얗게 날아간 곳
  const sT = o.subjThr ?? 0.3;
  const subj = new Uint8Array(n); if (subq) for (let q = 0; q < n; q++) subj[q] = subq[q] >= sT ? 1 : 0;
  const subjCore = subq ? dilate(subj, qw, qh, Math.max(1, Math.round(Sq * 0.25))) : subj;
  const subjNear = subq && o.auto ? dilate(subj, qw, qh, Math.max(2, Math.round(Sq * 0.9))) : null;
  // mW = 실제로 고칠 곳(칠한 곳 / 자동이면 전체), m = 얼룩 없을 때 밝기를 추정할 곳
  // 브러시는 칠한 곳 대부분이 얼룩이라, 칠한 곳 바깥 둘레(얼룩 크기 정도)까지 기준으로 써요
  const mW = new Float32Array(n), m = new Float32Array(n);
  const hiL = o.auto ? 235 : 252;
  for (let q = 0; q < n; q++) mW[q] = (!selq || selq[q] >= 0.5) && !subjCore[q] && Lq[q] > 3 && Lq[q] < hiL ? 1 : 0;
  if (selq) {
    const ring = dilate(mW, qw, qh, Math.max(2, Math.round(Sq * 1.2)));
    for (let q = 0; q < n; q++) m[q] = ring[q] && !subjCore[q] && Lq[q] > 3 && Lq[q] < 252 ? 1 : 0;
  } else m.set(mW);
  // 3. 흐린 밝기 → 물체(밝기 차가 큰 곳) 빼기
  let loL = nc(Lq, m, qw, qh, rs);
  {
    const bgL = nc(bgOf(loL, m, qw, qh, Sq, 'both'), m, qw, qh, rb);
    const obj = new Uint8Array(n);
    for (let q = 0; q < n; q++) if (m[q] && Math.abs(bgL[q] - loL[q]) > 28) obj[q] = 1;
    const od = dilate(obj, qw, qh, rs + 2);
    for (let q = 0; q < n; q++) if (od[q]) { m[q] = 0; mW[q] = 0; }
  }
  // 평평한 면(바닥·매트) 판단 — 얼룩 자신의 가장자리 때문에 빠지지 않게, 얼룩을 걷어낸 배경으로 잼
  //  ① 배경 밝기의 경계가 적고  ② 색이 여러 가지로 섞이지 않은 곳(박스 그림 제외)
  const flat = new Uint8Array(n);
  {
    const loF = nc(Lq, m, qw, qh, rs);           // 물체를 뺀 뒤 다시 흐린 밝기 (경계가 바닥으로 번지지 않게)
    const bgF = nc(bgOf(loF, m, qw, qh, Sq, 'both'), m, qw, qh, rb);   // 얼룩까지 걷어낸 배경
    const grad = (A) => {
      const g = new Float32Array(n);
      for (let y = 0; y < qh; y++) for (let x = 0; x < qw; x++) {
        const q = y * qw + x, xl = x > 0 ? q - 1 : q, xr = x < qw - 1 ? q + 1 : q, yu = y > 0 ? q - qw : q, yd = y < qh - 1 ? q + qw : q;
        g[q] = Math.hypot(A[xr] - A[xl], A[yd] - A[yu]) * 0.5 / f;   // 원래 해상도 1px당 밝기 변화
      }
      return g;
    };
    // 바닥 안 픽셀끼리만 평균 (박스 모서리 같은 강한 경계는 이미 물체로 빠져서 평균에 안 들어감)
    const fr = Math.max(1, Math.round(Sq * (o.flatWin ?? 2) / 2));
    const msF = blur2(m, qw, qh, fr), Eg = nc(grad(bgF), m, qw, qh, fr, msF), Eg2 = nc(grad(loF), m, qw, qh, fr, msF);
    const tauHi = o.flatTauHi ?? 0.45;
    const cr = new Float32Array(n), cg = new Float32Array(n), cr2 = new Float32Array(n), cg2 = new Float32Array(n);
    for (let q = 0; q < n; q++) { const sm = C[0][q] + C[1][q] + C[2][q] + 30; cr[q] = (C[0][q] + 10) / sm; cg[q] = (C[1][q] + 10) / sm; cr2[q] = cr[q] * cr[q]; cg2[q] = cg[q] * cg[q]; }
    const R = Math.max(2, Sq), mr = boxFilter(cr, qw, qh, R), mg = boxFilter(cg, qw, qh, R), vr = boxFilter(cr2, qw, qh, R), vg = boxFilter(cg2, qw, qh, R);
    const tau = o.flatTau ?? 0.30, tauC = o.chromaTau ?? 0.025;
    for (let q = 0; q < n; q++) {
      const cs = Math.sqrt(Math.max(0, vr[q] - mr[q] * mr[q]) + Math.max(0, vg[q] - mg[q] * mg[q]));
      flat[q] = Eg[q] < tau && Eg2[q] < tauHi && cs < tauC ? 1 : 0;
    }
  }
  if (o.auto) for (let q = 0; q < n; q++) if (!flat[q]) { m[q] = 0; mW[q] = 0; }
  // 바닥만: 평평한 면 중 사진 아래쪽 끝과 이어진 곳 (박스 모서리·건프라로 끊긴 위쪽은 제외)
  let floorQ = null;
  if (o.auto && o.floorOnly !== false && ry + rh >= H - 1) {
    const fl = new Uint8Array(n), st = [];
    const y0 = Math.max(0, qh - 1 - Math.max(1, Math.round(Sq * 0.5)));
    for (let y = y0; y < qh; y++) for (let x = 0; x < qw; x++) { const q = y * qw + x; if (m[q] && !fl[q]) { fl[q] = 1; st.push(q); } }
    while (st.length) {
      const q = st.pop(), x = q % qw, y = (q - x) / qw;
      if (x > 0 && m[q - 1] && !fl[q - 1]) { fl[q - 1] = 1; st.push(q - 1); }
      if (x < qw - 1 && m[q + 1] && !fl[q + 1]) { fl[q + 1] = 1; st.push(q + 1); }
      if (y > 0 && m[q - qw] && !fl[q - qw]) { fl[q - qw] = 1; st.push(q - qw); }
      if (y < qh - 1 && m[q + qw] && !fl[q + qw]) { fl[q + qw] = 1; st.push(q + qw); }
    }
    if (o.floorHook) o.floorHook(fl, qw, qh, f);   // 박스 아래 모서리 위쪽 빼기 등
    // 아래 끝과 이어졌어도 아주 좁은 띠(박스 테두리 등)는 의미 없음 → 바닥 넓이가 작으면 전체 사용
    let cnt = 0; for (let q = 0; q < n; q++) if (fl[q]) cnt++;
    if (cnt > n * 0.01) { floorQ = fl; for (let q = 0; q < n; q++) if (!fl[q]) { m[q] = 0; mW[q] = 0; } }
  }
  if (o.floorOut) return { floor: floorQ, qw, qh, f, rx, ry };
  let any = 0; for (let q = 0; q < n; q++) if (mW[q]) any++;
  if (!any) return none;
  const msS = blur2(m, qw, qh, rs), msB = blur2(m, qw, qh, rb);
  const lo = C.map(c => nc(c, m, qw, qh, rs, msS));
  loL = new Float32Array(n); for (let q = 0; q < n; q++) loL[q] = luma(lo[0][q], lo[1][q], lo[2][q]);
  // 4. 얼룩이 없을 때의 밝기·색 (배경) 추정
  const D = lo.map(c => { const bg = nc(bgOf(c, m, qw, qh, Sm, mode), m, qw, qh, rb, msB); for (let q = 0; q < n; q++) bg[q] = m[q] ? bg[q] - c[q] : 0; return bg; });
  const DL = new Float32Array(n); for (let q = 0; q < n; q++) DL[q] = luma(D[0][q], D[1][q], D[2][q]);

  // 5. 어디를 고칠지 (w: 0~1)
  let w = new Float32Array(n), comps = [], label = null;
  if (o.auto) {
    const sens = o.sens ?? 50;
    // 바닥 전체의 잔떨림(평소 흔들림)보다 확실히 큰 곳만
    const t = Math.max(9 - sens * 0.07, 1.5), rel = 0.16 - sens * 0.0012;   // 민감도 50 → 5.5단계 또는 바닥 밝기의 10%
    // 그 주변이 평소 얼마나 흔들리는지 (거친 가죽 결 등): 큰 값은 잘라서 얼룩 자체 영향은 줄임
    const cl = new Float32Array(n), cm = new Float32Array(n);
    for (let q = 0; q < n; q++) { const a = Math.abs(DL[q]); if (m[q] && a < t) { cl[q] = a * a; cm[q] = 1; } }
    const sig = nc(cl, cm, qw, qh, Math.max(2, Math.round(Sq * 2)));
    const core = new Uint8Array(n), tlq = new Float32Array(n);
    for (let q = 0; q < n; q++) {
      if (!m[q]) continue;
      const dl = DL[q], a = Math.abs(dl);
      const bgv = loL[q] + dl;                                                 // 얼룩 없을 때 밝기
      const tl = Math.max(1.2, Math.min(t, rel * Math.max(bgv, 8)), 2.5 * Math.sqrt(sig[q]));
      tlq[q] = tl;
      if (a < tl) continue;
      // 색이 진한 면(박스 그림·빛 번짐)은 제외: 얼룩은 무채색에 가까운 바닥·매트에서 찾음
      const mx = Math.max(lo[0][q], lo[1][q], lo[2][q]), mn = Math.min(lo[0][q], lo[1][q], lo[2][q]);
      if (loL[q] >= 45 && (mx - mn) / Math.max(mx, 20) > 0.35) continue;
      // 색이 다른 무늬(박스 그림 등)는 제외: 얼룩은 '같은 비율로 어두워짐' 또는 '회색으로 뿌옇게' 중 하나
      let eMul = 0, eAdd = 0;
      for (let c = 0; c < 3; c++) { const pm = lo[c][q] * dl / Math.max(4, loL[q]); eMul += (D[c][q] - pm) ** 2; eAdd += (D[c][q] - dl) ** 2; }
      if (Math.sqrt(Math.min(eMul, eAdd)) / a > 0.6) continue;
      core[q] = 1;
    }
    // 덩어리로 묶기
    label = new Int32Array(n).fill(-1);
    const minArea = Math.max(6, (Sq / 3) ** 2), st = [];
    for (let s0 = 0; s0 < n; s0++) {
      if (!core[s0] || label[s0] !== -1) continue;
      const id = comps.length; let area = 0, mnx = qw, mxx = 0, mny = qh, mxy = 0, sum = 0, peak = 0, touch = false;
      st.length = 0; st.push(s0); label[s0] = id;
      const px = []; let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
      while (st.length) {
        const q = st.pop(), x = q % qw, y = (q - x) / qw; px.push(q);
        sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y;
        area++; sum += Math.abs(DL[q]); peak = Math.max(peak, Math.abs(DL[q]) / (tlq[q] || t));
        if (subjNear && subjNear[q]) touch = true;
        if (x < mnx) mnx = x; if (x > mxx) mxx = x; if (y < mny) mny = y; if (y > mxy) mxy = y;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, yy = y + dy; if (xx < 0 || yy < 0 || xx >= qw || yy >= qh) continue;
          const k2 = yy * qw + xx; if (core[k2] && label[k2] === -1) { label[k2] = id; st.push(k2); }
        }
      }
      // 모양: 꽉 찬 덩어리인지 (가는 선·고리는 받침대 기둥·그림자 테두리일 때가 많음)
      const mx_ = sx / area, my_ = sy / area, cxx = sxx / area - mx_ * mx_, cyy = syy / area - my_ * my_, cxy = sxy / area - mx_ * my_;
      const tr = cxx + cyy, dt = Math.sqrt(Math.max(0, (cxx - cyy) ** 2 / 4 + cxy * cxy));
      const l1 = tr / 2 + dt, l2 = Math.max(1e-3, tr / 2 - dt), aspect = Math.sqrt(l1 / l2);
      const fill = area / ((mxx - mnx + 1) * (mxy - mny + 1));
      const blob = aspect <= 3.5 && fill >= 0.25;
      const ok = area >= minArea && peak >= 1.3 && !touch && blob;
      comps.push({ ok, area, mean: sum / area, peak, bx: mnx, by: mny, bw: mxx - mnx + 1, bh: mxy - mny + 1, px, touch });
    }
    const kept = comps.filter(c => c.ok);
    // 고칠 곳 = 남긴 덩어리 + 가장자리 조금 (부드럽게)
    const keepMask = new Uint8Array(n);
    for (const c of kept) for (const q of c.px) keepMask[q] = 1;
    const kd = dilate(keepMask, qw, qh, rs + 1), kf = new Float32Array(n);
    for (let q = 0; q < n; q++) kf[q] = kd[q] && m[q] ? 1 : 0;
    const ks = blur2(kf, qw, qh, Math.max(1, rs >> 1));
    const mf = blur2(mW, qw, qh, Math.max(1, rs >> 1));
    for (let q = 0; q < n; q++) w[q] = mW[q] ? Math.min(1, ks[q] * 1.6) * Math.min(1, Math.max(0, (mf[q] - 0.5) * 2.5)) : 0;
    // 각 칸이 어느 덩어리 몫인지 (가까운 덩어리) — 검토 화면에서 덩어리별 살리기용
    const lab = new Int32Array(n).fill(-1), queue = [];
    kept.forEach((c, i) => { c.id = i; for (const q of c.px) { lab[q] = i; queue.push(q); } });
    for (let h0 = 0; h0 < queue.length; h0++) {
      const q = queue[h0], x = q % qw, y = (q - x) / qw;
      const nb = [x > 0 ? q - 1 : -1, x < qw - 1 ? q + 1 : -1, y > 0 ? q - qw : -1, y < qh - 1 ? q + qw : -1];
      for (const q2 of nb) if (q2 >= 0 && lab[q2] === -1 && w[q2] > 0) { lab[q2] = lab[q]; queue.push(q2); }
    }
    label = lab; comps = kept;
    if (!kept.length) return { ...none, comps: [] };
  } else {
    // 브러시: 칠한 곳 전체 (가장자리만 부드럽게)
    // 칠한 곳 안쪽은 그대로, 가장자리·물체 근처는 서서히 0으로 (경계에 이음매가 안 생기게)
    const ws = blur2(mW, qw, qh, Math.max(1, Math.round(Sq / 10)));
    for (let q = 0; q < n; q++) w[q] = mW[q] ? Math.min(1, Math.max(0, (ws[q] - 0.4) * 2.5)) : 0;
  }
  // 보정량: 아주 큰 차이(물체 경계)는 건드리지 않기
  for (let q = 0; q < n; q++) {
    if (!w[q]) continue;
    const big = Math.max(Math.abs(D[0][q]), Math.abs(D[1][q]), Math.abs(D[2][q]));
    const prot = big <= 38 ? 1 : big >= 70 ? 0 : (70 - big) / 32;
    w[q] *= prot * k;
  }
  { const wb = blur2(w, qw, qh, 1); for (let q = 0; q < n; q++) w[q] = Math.min(w[q], wb[q] * 1.25); }

  // 6. 질감 세기를 같은 초점(선명도)의 주변에 맞추기
  const G = upGrid(qw, qh, f, rw, rh);
  let gain = null;
  if (o.texMatch !== false) {
    const T = measureTexture(buf, W, rx, ry, rw, rh, f, qw, qh, loL, G, xq);
    const Rz = new Float32Array(n), e12 = blur2(T.e12, qw, qh, 1), e23 = blur2(T.e23, qw, qh, 1);
    for (let q = 0; q < n; q++) Rz[q] = Math.log(Math.sqrt(e12[q] / (e23[q] + 0.02)) + 0.02);
    // 얼룩 정도 s: 고칠 밝기 차가 뚜렷한 곳
    const s = new Float32Array(n);
    for (let q = 0; q < n; q++) { const a = Math.abs(DL[q]) * (w[q] > 0 ? 1 : 0); s[q] = a <= 1.2 ? 0 : a >= 3 ? 1 : (a - 1.2) / 1.8; }
    // 기준이 될 '얼룩 없는' 주변: 물체·건프라가 아니고 평평하며 얼룩 정도가 낮은 곳
    const ref = new Float32Array(n);
    for (let q = 0; q < n; q++) ref[q] = !subjCore[q] && flat[q] && Lq[q] > 3 && Lq[q] < 252 ? (1 - s[q]) * (w[q] > 0 ? 1 : 0.8) : 0;
    const zs = []; for (let q = 0; q < n; q += 2) if (ref[q] > 0.5) zs.push(Rz[q]);
    zs.sort((a, b) => a - b);
    const Rr = Math.max(2, Math.round(Sq * 1.5));
    const acc = new Float32Array(n), wac = new Float32Array(n);
    const K = zs.length > 50 ? 6 : 1;
    const zlo = zs.length ? zs[Math.floor(zs.length * 0.02)] : 0, zhi = zs.length ? zs[Math.floor(zs.length * 0.98)] : 0;
    const dz = K > 1 ? Math.max(1e-3, (zhi - zlo) / (K - 1)) : 1;
    // 선명도 구간마다 (삼각형 가중) 같은 선명도인 주변의 질감 세기 평균
    const zc = new Float32Array(n); for (let q = 0; q < n; q++) zc[q] = Math.min(zhi, Math.max(zlo, Rz[q]));
    const wb = new Float32Array(n), xb = new Float32Array(n), num = new Float32Array(n), den = new Float32Array(n), tmp = new Float32Array(n);
    for (let b = 0; b < K; b++) {
      const c = zlo + b * dz;
      for (let q = 0; q < n; q++) { const v = ref[q] * (K === 1 ? 1 : Math.max(0, 1 - Math.abs(zc[q] - c) / dz)); wb[q] = v; xb[q] = v * T.E[q]; }
      boxFilter(boxFilter(xb, qw, qh, Rr, tmp), qw, qh, Rr, num); boxFilter(boxFilter(wb, qw, qh, Rr, tmp), qw, qh, Rr, den);
      for (let q = 0; q < n; q++) {
        if (!s[q] || den[q] < 0.03) continue;
        const bq = K === 1 ? 1 : Math.max(0, 1 - Math.abs(zc[q] - c) / dz); if (!bq) continue;
        acc[q] += bq * num[q] / den[q]; wac[q] += bq;
      }
    }
    // 같은 선명도 주변이 없으면 선명도 상관없이 더 넓게
    const num2 = blur2(ref.map((v, q) => v * T.E[q]), qw, qh, Rr * 2), den2 = blur2(ref, qw, qh, Rr * 2);
    const Ein = blur2(T.E, qw, qh, 1);
    gain = new Float32Array(n).fill(1);
    for (let q = 0; q < n; q++) {
      if (!s[q]) continue;
      let Et = wac[q] > 0.3 ? acc[q] / wac[q] : den2[q] > 0.03 ? num2[q] / den2[q] : -1;
      if (Et < 0) continue;
      let g = Math.sqrt(Et / Math.max(Ein[q], 0.09));
      g = g < 0.6 ? 0.6 : g > 1.8 ? 1.8 : g;
      gain[q] = 1 + s[q] * Math.min(1, w[q] / Math.max(k, 1e-3)) * k * (g - 1);
    }
    gain = blur2(gain, qw, qh, 1);
  }

  // 7. 원래 해상도에 적용: 결과 = 흐린 색 + 보정량 + 질감 × 세기배수
  const { x0: X0, x1: X1, fx: FX } = G, [lo0, lo1, lo2] = lo, [D0, D1, D2] = D;
  let changed = 0, cx0 = rw, cy0 = rh, cx1 = -1, cy1 = -1;
  // 고칠 칸이 있는 줄만 훑기
  const rowHas = new Uint8Array(qh);
  for (let y = 0; y < qh; y++) for (let x = 0; x < qw; x++) if (w[y * qw + x] > 0) { rowHas[y] = 1; break; }
  for (let y = 0; y < rh; y++) {
    const gy = Math.min(qh - 1, (y / f) | 0);
    if (!rowHas[gy] && !(gy > 0 && rowHas[gy - 1]) && !(gy < qh - 1 && rowHas[gy + 1])) continue;
    let i = ((y + ry) * W + rx) * 4;
    const { r0, r1, fy } = G.rowOf(y);
    for (let x = 0; x < rw; x++, i += 4) {
      const a = X0[x], b = X1[x], fx = FX[x];
      const wv = bil(w, r0, r1, a, b, fx, fy); if (wv <= 0.002) continue;
      const g = gain ? bil(gain, r0, r1, a, b, fx, fy) : 1, tg = 1 + (g - 1) * Math.min(1, wv * 4);
      let ch = false;
      for (let c = 0; c < 3; c++) {
        const LO = c === 0 ? lo0 : c === 1 ? lo1 : lo2, DD = c === 0 ? D0 : c === 1 ? D1 : D2;
        const l = bil(LO, r0, r1, a, b, fx, fy), hf = buf[i + c] - l;
        const v = l + bil(DD, r0, r1, a, b, fx, fy) * wv + hf * tg;
        const nv = v < 0 ? 0 : v > 255 ? 255 : v;
        if (Math.round(nv) !== buf[i + c]) ch = true;
        buf[i + c] = nv;
      }
      if (ch) { changed++; if (x < cx0) cx0 = x; if (x > cx1) cx1 = x; if (y < cy0) cy0 = y; if (y > cy1) cy1 = y; }
    }
  }
  const rect = cx1 >= 0 ? { x: rx + cx0, y: ry + cy0, w: cx1 - cx0 + 1, h: cy1 - cy0 + 1 } : none.rect;
  return { changed, rect, comps, label, grid: { rx, ry, rw, rh, f, qw, qh } };
}

/* 검토 화면용: 덩어리마다 바뀐 픽셀 목록을 만들어 하나씩 원래대로/다시 고칠 수 있게
   before = 영역(rr) RGBA 사본. 반환 spot = {x, y, rx, ry(타원 반지름), px(영역 안 번호), after, keep} */
export function stainSpots(buf, W, before, rr, res) {
  const { comps, label, grid } = res; if (!comps.length) return [];
  const { rx, ry, rw, rh, f, qw } = grid, nC = comps.length;
  // 겹치는 범위(rr ∩ 계산 범위)만 훑기
  const gx0 = Math.max(rx, rr.x), gy0 = Math.max(ry, rr.y), gx1 = Math.min(rx + rw, rr.x + rr.w), gy1 = Math.min(ry + rh, rr.y + rr.h);
  const xq = new Int32Array(Math.max(0, gx1 - gx0)); for (let gx = gx0; gx < gx1; gx++) xq[gx - gx0] = ((gx - rx) / f) | 0;
  const cntArr = new Int32Array(nC);
  const scan = (visit) => {
    for (let gy = gy0; gy < gy1; gy++) {
      const lrow = (((gy - ry) / f) | 0) * qw;
      let i = (gy * W + gx0) * 4, j = ((gy - rr.y) * rr.w + gx0 - rr.x) * 4;
      for (let gx = gx0; gx < gx1; gx++, i += 4, j += 4) {
        const l = label[lrow + xq[gx - gx0]]; if (l < 0) continue;
        if (buf[i] === before[j] && buf[i + 1] === before[j + 1] && buf[i + 2] === before[j + 2]) continue;
        visit(l, gx, gy, i, j >> 2);
      }
    }
  };
  scan((l) => { cntArr[l]++; });
  const P = comps.map((c, i) => new Int32Array(cntArr[i])), A = comps.map((c, i) => new Uint8ClampedArray(cntArr[i] * 4)), fill = new Int32Array(nC);
  const bb = new Float64Array(nC * 4); for (let i = 0; i < nC; i++) { bb[i * 4] = bb[i * 4 + 1] = Infinity; bb[i * 4 + 2] = bb[i * 4 + 3] = -Infinity; }
  scan((l, gx, gy, i, p) => {
    const t = fill[l]++, B = l * 4;
    if (gx < bb[B]) bb[B] = gx; if (gy < bb[B + 1]) bb[B + 1] = gy; if (gx > bb[B + 2]) bb[B + 2] = gx; if (gy > bb[B + 3]) bb[B + 3] = gy;
    P[l][t] = p;
    A[l][t * 4] = buf[i]; A[l][t * 4 + 1] = buf[i + 1]; A[l][t * 4 + 2] = buf[i + 2]; A[l][t * 4 + 3] = buf[i + 3];
  });
  return comps.map((c, i) => {
    const x0 = rx + c.bx * f, y0 = ry + c.by * f, bw = c.bw * f, bh = c.bh * f, B = i * 4;
    return { x: x0 + bw / 2, y: y0 + bh / 2, r: Math.max(bw, bh) / 2, rx: bw / 2 + 6, ry: bh / 2 + 6, bx: bb[B], by: bb[B + 1], bw: bb[B + 2] - bb[B] + 1, bh: bb[B + 3] - bb[B + 1] + 1, px: P[i], after: A[i], keep: false, strength: c.mean };
  }).filter(sp => sp.px.length);
}

/* 박스 아래 모서리(가로로 길게 곧은 경계) 찾기 — G: 줄인 밝기, sb: 건프라(가린 곳 빼고 셈)
   어두운 박스와 검은 매트처럼 차이가 작아도, 한 방향으로 곧게 이어진 경계는 잘 보임 */
export function boxEdgeLine(G, qw, qh, sb) {
  const gy = new Float32Array(qw * qh);
  for (let y = 1; y < qh - 1; y++) for (let x = 0; x < qw; x++) gy[y * qw + x] = G[(y + 1) * qw + x] - G[(y - 1) * qw + x];
  const cols = []; for (let x = 0; x < qw; x += 2) cols.push(x);
  let best = null;
  for (let ai = -8; ai <= 8; ai++) {
    const tn = Math.tan(ai * 0.5 * Math.PI / 180);
    for (let y0 = Math.round(qh * 0.3); y0 < qh - Math.round(qh * 0.04); y0++) {
      let pos = 0, neg = 0, tot = 0;
      for (const x of cols) {
        const y = Math.round(y0 + tn * (x - qw / 2));
        if (y < 2 || y >= qh - 2) continue;
        if (sb && (sb[y * qw + x] || sb[(y - 2) * qw + x] || sb[(y + 2) * qw + x])) continue;   // 건프라가 가린 곳은 빼고
        tot++;
        let g = 0; for (let d = -1; d <= 1; d++) { const v = gy[(y + d) * qw + x]; if (Math.abs(v) > Math.abs(g)) g = v; }
        if (g > 6) pos++; else if (g < -6) neg++;
      }
      if (tot < cols.length * 0.3) continue;
      const sc = Math.max(pos, neg) / tot;
      if (!best || sc > best.sc) best = { sc, y0, tn };
    }
  }
  return best && best.sc >= 0.55 ? best : null;
}

/* 박스 아래 모서리로 바닥 자르기 판단. 맞으면 { lineY(x), sb(건프라 격자) }, 아니면 null
   ① 곧은 가로 경계가 있고 ② 그 바로 아래는 바닥(평평한 면), 바로 위는 바닥이 아니고
   ③ 위쪽 전체도 대부분 평평하지 않음(= 그림) 일 때만 */
export function boxCut(buf, W, H, floor, qw, qh, f, subj) {
  const n = qw * qh, G = new Float32Array(n), C = new Float32Array(n), sbS = new Float32Array(n);
  for (let y = 0; y < H; y++) {
    const qy = Math.min(qh - 1, (y / f) | 0) * qw;
    for (let x = 0, i = y * W * 4; x < W; x++, i += 4) {
      const q = qy + Math.min(qw - 1, (x / f) | 0);
      G[q] += 0.299 * buf[i] + 0.587 * buf[i + 1] + 0.114 * buf[i + 2]; C[q]++;
      if (subj) sbS[q] += subj[y * W + x];
    }
  }
  const sb = subj ? new Uint8Array(n) : null;
  for (let q = 0; q < n; q++) { G[q] /= C[q] || 1; if (sb) sb[q] = sbS[q] / (C[q] || 1) >= 0.15 * 255 ? 1 : 0; }   // 건프라는 넉넉히 (투명 부품 등 AI가 약하게 잡는 곳)
  const L = boxEdgeLine(G, qw, qh, sb);
  if (!L) return null;
  const lineY = x => L.y0 + L.tn * (x - qw / 2);
  const band = Math.max(6, Math.round(qh * 0.06));
  let bN = 0, bF = 0, aN = 0, aF = 0, up = 0, upF = 0;
  for (let y = 0; y < qh; y++) for (let x = 0; x < qw; x++) {
    const q = y * qw + x; if (sb && sb[q]) continue;
    const d = y - lineY(x);
    if (d >= 2 && d < 2 + band) { bN++; if (floor[q]) bF++; }
    else if (d <= -2 && d > -2 - band) { aN++; if (floor[q]) aF++; }
    if (d < 0) { up++; if (floor[q]) upF++; }
  }
  const below = bN ? bF / bN : 0, above = aN ? aF / aN : 0;
  if (below < 0.2) return null;              // 아래가 바닥이 아님 (가까이 찍은 사진의 건프라 등)
  if (below - above < 0.1) return null;      // 위아래가 같은 면 (경계가 아님)
  if (up && upF / up > 0.6) return null;     // 위쪽이 평평한 배경지·벽
  return { lineY, sb };
}
