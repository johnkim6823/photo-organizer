// 이미지 처리 테스트: node jstest/run.mjs
import { stainCore, stainSpots } from '../web/stain.js';
import { healSpot, setSpot, minmax, minmaxNaive, boxFilter, _solveMembrane } from '../web/imgproc.js';
let fail = 0;
const ok = (name, cond, info = '') => { console.log((cond ? 'PASS ' : 'FAIL ') + name + (info ? ' — ' + info : '')); if (!cond) fail++; };
let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
const W = 900, H = 600;
// 바닥(밝기 60, 잔무늬 ±10) + 위쪽 박스(밝기 200) + 어두운 물 얼룩(곱하기 0.78)
function scene() {
  const clean = new Float32Array(W * H), buf = new Uint8ClampedArray(W * H * 4), wgt = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const k = y * W + x, box = y < 150;
    const v = box ? 200 : 60 + (rnd() - 0.5) * 20;
    clean[k] = v;
    const d = Math.hypot(x - 450, y - 420) / 55, w = box ? 0 : 1 / (1 + Math.exp((d - 1) * 8));
    wgt[k] = w;
    const s = v * (1 - 0.22 * w), i = k * 4;
    buf[i] = buf[i + 1] = buf[i + 2] = s; buf[i + 3] = 255;
  }
  return { clean, buf, wgt };
}
const L = (b, k) => b[k * 4];
function stats(buf, clean, wgt) {
  let e0 = 0, e1 = 0, n = 0, t0 = 0, t1 = 0;
  for (let y = 380; y < 460; y++) for (let x = 410; x < 490; x++) {
    const k = y * W + x; if (wgt[k] < 0.8) continue;
    n++; e1 += L(buf, k) - clean[k];
  }
  return e1 / n;
}
{ // 1. 브러시
  const { clean, buf, wgt } = scene(), before = stats(buf, clean, wgt);
  const sel = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (Math.hypot(x - 450, y - 420) < 85) sel[y * W + x] = 255;
  const res = stainCore(buf, W, H, { rect: { x: 360, y: 330, w: 180, h: 180 }, sel, S: 70, strength: 1, mode: 'both', texMatch: true });
  const after = stats(buf, clean, wgt);
  ok('브러시: 어두운 얼룩을 지움', Math.abs(after) < Math.abs(before) * 0.35, `평균 차 ${before.toFixed(1)} → ${after.toFixed(1)}, 바뀐 ${res.changed}`);
  // 질감 세기: 얼룩 안 잔무늬 표준편차가 바닥 잔무늬와 비슷해야 함 (원래 ±10의 std ≈ 5.8)
  let s1 = 0, s2 = 0, c = 0;
  for (let y = 400; y < 440; y++) for (let x = 430; x < 470; x++) { const k = y * W + x; const v = L(buf, k); s1 += v; s2 += v * v; c++; }
  const sd = Math.sqrt(s2 / c - (s1 / c) ** 2);
  ok('브러시: 얼룩 안 질감 세기가 주변과 비슷 (질감 맞춤)', sd > 4.9 && sd < 6.8, `std ${sd.toFixed(2)} (주변 ≈5.8, 얼룩 상태 ≈4.5)`);
}
{ // 2. 자동: 바닥 얼룩만, 박스는 그대로
  const { clean, buf, wgt } = scene(), b0 = buf.slice(), before = stats(buf, clean, wgt);
  const res = stainCore(buf, W, H, { rect: { x: 0, y: 0, w: W, h: H }, sel: null, subj: null, S: 70, strength: 1, mode: 'both', auto: true, sens: 50, texMatch: true });
  const after = stats(buf, clean, wgt);
  let boxCh = 0; for (let k = 0; k < 140 * W; k++) if (buf[k * 4] !== b0[k * 4]) boxCh++;
  ok('자동: 얼룩을 찾음', res.comps.length >= 1 && Math.abs(after) < Math.abs(before) * 0.5, `${res.comps.length}곳, 평균 차 ${before.toFixed(1)} → ${after.toFixed(1)}`);
  ok('자동: 박스(위쪽)는 그대로', boxCh === 0, `바뀐 픽셀 ${boxCh}`);
  // 3. 검토: 덩어리 살리기/다시 지우기가 정확
  const rr = res.rect, before2 = new Uint8ClampedArray(rr.w * rr.h * 4);
  for (let y = 0; y < rr.h; y++) before2.set(b0.subarray(((y + rr.y) * W + rr.x) * 4, ((y + rr.y) * W + rr.x + rr.w) * 4), y * rr.w * 4);
  const spots = stainSpots(buf, W, before2, rr, res), after2 = buf.slice();
  for (const sp of spots) setSpot(buf, W, before2, rr, sp, true);
  let d1 = 0; for (let i = 0; i < buf.length; i++) if (buf[i] !== b0[i]) d1++;
  for (const sp of spots) setSpot(buf, W, before2, rr, sp, false);
  let d2 = 0; for (let i = 0; i < buf.length; i++) if (buf[i] !== after2[i]) d2++;
  ok('검토: 모두 살리면 원본, 다시 지우면 결과 그대로', d1 === 0 && d2 === 0 && spots.length > 0, `원본과 다름 ${d1}, 결과와 다름 ${d2}, 덩어리 ${spots.length}`);
}
{ // 4. 먼지 제거: 초점이 같은 곳에서 가져오기 (위 = 선명한 무늬, 아래 = 흐린 무늬, 먼지는 흐린 쪽)
  const w = 400, h = 400, buf = new Uint8ClampedArray(w * h * 4);
  const noise = new Float32Array(w * h).map(() => (rnd() - 0.5) * 60);
  const blur = boxFilter(boxFilter(noise, w, h, 3), w, h, 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const k = y * w + x, v = 100 + (y < 170 ? noise[k] : blur[k] * 2.2); const i = k * 4; buf[i] = buf[i + 1] = buf[i + 2] = v; buf[i + 3] = 255; }
  for (let y = 220; y < 250; y++) for (let x = 185; x < 215; x++) if (Math.hypot(x - 200, y - 235) < 12) { const i = (y * w + x) * 4; buf[i] = buf[i + 1] = buf[i + 2] = 230; }
  const res = healSpot(buf, w, h, 200, 235, 13, null);
  const sy = 235 + res.off.dy;
  ok('먼지 제거: 흐린 곳에서 가져옴 (선명한 위쪽 아님)', sy - 13 >= 170, `가져온 곳 y=${sy}`);
}
{ // 5. 최소/최대 필터
  const a = new Float32Array(97 * 61).map(() => rnd() * 255);
  const x = minmax(a, 97, 61, 5, true), y = minmaxNaive(a, 97, 61, 5, true);
  let d = 0; for (let i = 0; i < x.length; i++) d = Math.max(d, Math.abs(x[i] - y[i]));
  ok('최소/최대 필터 = 단순 계산', d === 0);
}
{ // 6. 상자 흐림 = 단순 계산 (가장자리 포함)
  const w = 37, h = 23, a = new Float32Array(w * h).map(() => rnd() * 255);
  let d = 0;
  for (const r of [0, 1, 3, 7, 30]) {
    const o = boxFilter(a, w, h, r);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let s = 0, c = 0;
      for (let yy = Math.max(0, y - r); yy <= Math.min(h - 1, y + r); yy++) for (let xx = Math.max(0, x - r); xx <= Math.min(w - 1, x + r); xx++) { s += a[yy * w + xx]; c++; }
      d = Math.max(d, Math.abs(o[y * w + x] - s / c));
    }
  }
  ok('상자 흐림 = 단순 계산', d < 1e-3, `최대 차이 ${d.toExponential(1)}`);
}
{ // 7. 먼지 제거의 경계 잇기(멀티그리드) = 정확한 답
  for (const r of [30, 150]) {
    const R = Math.ceil(r) + 2, bw = 2 * R + 1, bh = bw, n = bw * bh, cls = new Uint8Array(n), D = new Float32Array(n * 3);
    const sum = [0, 0, 0]; let bn = 0;
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
      const d = Math.hypot(x - R, y - R), j = y * bw + x;
      if (d <= r) cls[j] = 1; else if (d <= r + 1.6) { cls[j] = 2; const an = Math.atan2(y - R, x - R); for (let c = 0; c < 3; c++) { D[j * 3 + c] = 10 * Math.sin(an * (c + 1)) + (rnd() - 0.5) * 12; sum[c] += D[j * 3 + c]; } bn++; }
    }
    for (let j = 0; j < n; j++) if (cls[j] === 1) for (let c = 0; c < 3; c++) D[j * 3 + c] = sum[c] / bn;
    const ex = D.slice();
    // 정확한 답: 아주 촘촘한 기준으로 오래 반복
    const N = bw, om = 2 / (1 + Math.sin(Math.PI / N));
    for (let it = 0; it < 20000; it++) {
      let md = 0;
      for (let j = 0; j < n; j++) {
        if (cls[j] !== 1) continue;
        for (let c = 0; c < 3; c++) { const v = (ex[(j - 1) * 3 + c] + ex[(j + 1) * 3 + c] + ex[(j - bw) * 3 + c] + ex[(j + bw) * 3 + c]) / 4, dd = v - ex[j * 3 + c]; ex[j * 3 + c] += om * dd; md = Math.max(md, Math.abs(dd)); }
      }
      if (md < 1e-6) break;
    }
    const t0 = performance.now(); _solveMembrane(D, cls, bw, bh); const ms = performance.now() - t0;
    let e = 0; for (let j = 0; j < n; j++) if (cls[j] === 1) for (let c = 0; c < 3; c++) e = Math.max(e, Math.abs(D[j * 3 + c] - ex[j * 3 + c]));
    ok(`먼지 제거 경계 잇기 = 정확한 답 (반지름 ${r})`, e < 0.1, `최대 차이 ${e.toFixed(3)}, ${ms.toFixed(0)}ms`);
  }
}
console.log(fail ? `\n실패 ${fail}개` : '\n모두 통과');
process.exit(fail ? 1 : 0);
