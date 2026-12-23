// 이미지 처리 테스트: node jstest/run.mjs
import { stainCore } from '../web/stain.js';
import { setSpot, changedSpots, minmax, minmaxNaive, boxFilter } from '../web/imgproc.js';
import { planWindows, prepWindow, compositeWindow, N as LN } from '../web/lama.js';
import { train, predict, spotFeatures, harvest, diffMask, NF } from '../web/learn.js';
import { halfRGBA, holesFromProb, fillHoles } from '../web/dustnet.js';
import { rectToQuad, warp, findQuad, outSize, quadOk, findQuadEdges, edgePrep, scoreQuad } from '../web/persp.js';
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
  const spots = changedSpots(buf, W, before2, rr), after2 = buf.slice();
  for (const sp of spots) setSpot(buf, W, before2, rr, sp, true);
  let d1 = 0; for (let i = 0; i < buf.length; i++) if (buf[i] !== b0[i]) d1++;
  for (const sp of spots) setSpot(buf, W, before2, rr, sp, false);
  let d2 = 0; for (let i = 0; i < buf.length; i++) if (buf[i] !== after2[i]) d2++;
  ok('검토: 모두 살리면 원본, 다시 지우면 결과 그대로', d1 === 0 && d2 === 0 && spots.length > 0, `원본과 다름 ${d1}, 결과와 다름 ${d2}, 덩어리 ${spots.length}`);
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

// AI 지우개(LaMa) 준비·붙이기: 창 나누기, 원래 크기 그대로 넣기, 칠한 곳 밖은 안 바뀜, 줄였다 키워도 자리가 맞음
{
  const W2 = 3024, H2 = 2016, buf = new Uint8ClampedArray(W2 * H2 * 4);
  for (let y = 0; y < H2; y++) for (let x = 0; x < W2; x++) { const i = (y * W2 + x) * 4; buf[i] = (x * 7 + y * 3) & 255; buf[i + 1] = (x ^ y) & 255; buf[i + 2] = (x * y) & 255; buf[i + 3] = 255; }
  const sel = new Uint8Array(W2 * H2);
  const disc = (cx, cy, r) => { for (let y = cy - r; y <= cy + r; y++) for (let x = cx - r; x <= cx + r; x++) if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r) sel[y * W2 + x] = 255; };
  disc(500, 600, 12); disc(560, 640, 8); disc(2500, 1500, 10);          // 가까운 둘 + 먼 하나
  const rect = { x: 480, y: 580, w: 2040, h: 940 };
  const plan = planWindows(sel, W2, H2, rect);
  ok('AI 지우개: 가까운 먼지는 한 창, 먼 먼지는 따로', plan.wins.length === 2 && plan.wins.every(w => w.native), JSON.stringify(plan.wins.map(w => [w.x0, w.y0, w.w, w.h])));
  const w0 = plan.wins.find(w => w.hole.x < 1000);
  ok('AI 지우개: 창이 먼지를 가운데쯤 품음', w0.x0 < 500 - 128 && w0.x0 + LN > 560 + 128 && w0.y0 < 600 - 128 && w0.y0 + LN > 640 + 128);
  const { img, mask } = prepWindow(buf, W2, sel, w0, plan);
  let same = true, mcnt = 0;
  for (let y = 0; y < LN; y += 7) for (let x = 0; x < LN; x += 5) { const i = ((y + w0.y0) * W2 + x + w0.x0) * 4; if (Math.abs(img[y * LN + x] * 255 - buf[i]) > 1e-3 || Math.abs(img[2 * LN * LN + y * LN + x] * 255 - buf[i + 2]) > 1e-3) same = false; }
  for (let i = 0; i < mask.length; i++) mcnt += mask[i];
  const area = Math.PI * (12 * 12 + 8 * 8);
  ok('AI 지우개: 작은 먼지는 원래 화질 그대로 넣음', same);
  ok('AI 지우개: 지울 곳 = 칠한 곳 + 가장자리 3px', mcnt > area * 1.3 && mcnt < area * 2.6, `${mcnt} vs ${area.toFixed(0)}`);
  const orig = buf.slice(), out = new Float32Array(3 * LN * LN).fill(200);
  compositeWindow(buf, W2, w0, out, plan);
  let outside = 0, inside = 0;
  for (let y = 0; y < H2; y += 1) for (let x = 400; x < 700; x++) {
    const k = y * W2 + x, i = k * 4, dd = Math.min((x - 500) ** 2 + (y - 600) ** 2 - 15.5 ** 2, (x - 560) ** 2 + (y - 640) ** 2 - 11.5 ** 2);
    if (dd > 0 && (buf[i] !== orig[i] || buf[i + 1] !== orig[i + 1])) outside++;
    if (sel[k] && buf[i] !== 200) inside++;
  }
  ok('AI 지우개: 칠한 곳 밖(가장자리 너머)은 한 픽셀도 안 바뀜', outside === 0, `${outside}`);
  ok('AI 지우개: 칠한 곳은 AI 결과로 채움', inside === 0, `${inside}`);
  // 넓게 칠함 → 줄여 넣고 키움. AI가 그대로 돌려준다고 치면(출력=입력) 원래 사진과 거의 같아야 함 (자리 어긋남 없음)
  const sel2 = new Uint8Array(W2 * H2); for (let y = 900; y < 1500; y++) for (let x = 1200; x < 1260; x++) sel2[y * W2 + x] = 255;
  const smooth = new Uint8ClampedArray(W2 * H2 * 4);
  for (let y = 0; y < H2; y++) for (let x = 0; x < W2; x++) { const i = (y * W2 + x) * 4; smooth[i] = 128 + 100 * Math.sin(x / 40); smooth[i + 1] = 128 + 100 * Math.cos(y / 50); smooth[i + 2] = 90; smooth[i + 3] = 255; }
  const p2 = planWindows(sel2, W2, H2, { x: 1200, y: 900, w: 60, h: 600 });
  const wb = p2.wins[0], pr = prepWindow(smooth, W2, sel2, wb, p2), id = new Float32Array(3 * LN * LN);
  for (let i = 0; i < id.length; i++) id[i] = pr.img[i] * 255;
  const before2 = smooth.slice(); compositeWindow(smooth, W2, wb, id, p2);
  let me = 0, n2 = 0; for (let y = 900; y < 1500; y++) for (let x = 1200; x < 1260; x++) { const i = (y * W2 + x) * 4; me += Math.abs(smooth[i] - before2[i]) + Math.abs(smooth[i + 1] - before2[i + 1]); n2 += 2; }
  ok('AI 지우개: 넓게 칠한 곳은 줄여 넣고 제자리에 키워 붙임', p2.wins.length === 1 && !wb.native && wb.w > 600 && me / n2 < 2.5, `창 ${wb.w}×${wb.h}, 평균 차이 ${(me / n2).toFixed(2)}`);
}

// 반듯하게 펴기: 비스듬한 박스 영역에서 네 모서리 찾기, 펴기 변환이 네 점을 정확히 직사각형으로
{
  const W3 = 1200, H3 = 900, Q = [{ x: 130, y: 95 }, { x: 1080, y: 160 }, { x: 1040, y: 820 }, { x: 90, y: 760 }];
  const inside = (x, y) => { for (let i = 0; i < 4; i++) { const a = Q[i], b = Q[(i + 1) % 4]; if ((b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x) < 0) return false; } return true; };
  const mask = new Uint8Array(W3 * H3); for (let y = 0; y < H3; y++) for (let x = 0; x < W3; x++) if (inside(x, y)) mask[y * W3 + x] = 255;
  for (let y = 95; y < 130; y++) for (let x = 1050; x < 1090; x++) mask[y * W3 + x] = 0;   // 모서리 하나는 살짝 깎임(그림자 등)
  const q = findQuad(mask, W3, H3);
  const err = q ? Math.max(...q.map((p, i) => Math.hypot(p.x - Q[i].x, p.y - Q[i].y))) : 1e9;
  ok('펴기: AI 영역에서 네 모서리 찾기', err < 12, q ? `최대 ${err.toFixed(1)}px` : '못 찾음');
  ok('펴기: 이상한 점은 거절', !quadOk([{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 0, y: 10 }, { x: 10, y: 10 }], W3, H3) && quadOk(Q, W3, H3));
  const m = rectToQuad(400, 300, Q), map = (u, v) => { const z = m[6] * u + m[7] * v + 1; return [(m[0] * u + m[1] * v + m[2]) / z, (m[3] * u + m[4] * v + m[5]) / z]; };
  const cs = [[0, 0], [400, 0], [400, 300], [0, 300]].map(([u, v], i) => Math.hypot(map(u, v)[0] - Q[i].x, map(u, v)[1] - Q[i].y));
  ok('펴기: 직사각형 모서리 → 사진 속 네 점', Math.max(...cs) < 1e-6);
  const img = new Uint8ClampedArray(W3 * H3 * 4); for (let i = 0; i < W3 * H3; i++) { img[i * 4] = (i % W3) / W3 * 255; img[i * 4 + 1] = Math.floor(i / W3) / H3 * 255; img[i * 4 + 3] = 255; }
  const sz = outSize(Q, W3, H3), out = warp(img, W3, H3, 4, Q, sz.w, sz.h);
  const [ex, ey] = (() => { const mm = rectToQuad(sz.w, sz.h, Q), u = sz.w / 2 + 0.5, v = sz.h / 2 + 0.5, z = mm[6] * u + mm[7] * v + 1; return [(mm[0] * u + mm[1] * v + mm[2]) / z - 0.5, (mm[3] * u + mm[4] * v + mm[5]) / z - 0.5]; })();
  const o = ((sz.h / 2 | 0) * sz.w + (sz.w / 2 | 0)) * 4;
  ok('펴기: 펼친 사진의 가운데 = 원래 사진의 그 자리', Math.abs(out[o] - ex / W3 * 255) < 2 && Math.abs(out[o + 1] - ey / H3 * 255) < 2, `크기 ${sz.w}×${sz.h}`);
}

// 펴기: 테두리 직선으로 박스 찾기 (안에 무늬가 많고, 위쪽 모서리가 기울어진 박스 사진)
{
  const W4 = 2000, H4 = 1500, Q = [{ x: 60, y: 160 }, { x: 1950, y: 110 }, { x: 1975, y: 1440 }, { x: 40, y: 1420 }];
  const inside = (x, y) => { for (let i = 0; i < 4; i++) { const a = Q[i], b = Q[(i + 1) % 4]; if ((b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x) < 0) return false; } return true; };
  const im = new Uint8ClampedArray(W4 * H4 * 4);
  for (let y = 0; y < H4; y++) for (let x = 0; x < W4; x++) {
    const i = (y * W4 + x) * 4, inn = inside(x, y);
    const v = inn ? 90 + 70 * Math.sin(x / 37) * Math.cos(y / 53) + (((x >> 5) ^ (y >> 6)) & 1) * 40 : 225 + rnd() * 8;
    im[i] = im[i + 1] = im[i + 2] = v; im[i + 3] = 255;
  }
  const r = findQuadEdges(im, W4, H4), e = r ? Math.max(...r.q.map((p, i) => Math.hypot(p.x - Q[i].x, p.y - Q[i].y))) : 1e9;
  ok('펴기: 테두리 직선으로 박스 네 모서리 찾기', e < 20, r ? `최대 ${e.toFixed(1)}px, 점수 ${r.score.toFixed(2)}` : '못 찾음');
  const P = edgePrep(im, W4, H4), bad = [{ x: 400, y: 400 }, { x: 1500, y: 380 }, { x: 1600, y: 1200 }, { x: 300, y: 1100 }];
  ok('펴기: 엉뚱한 네 점은 점수가 낮음', scoreQuad(P, bad) < scoreQuad(P, Q) * 0.6, `${scoreQuad(P, bad).toFixed(2)} vs ${scoreQuad(P, Q).toFixed(2)}`);
}

{ // 내 보정으로 배우기: 특징 · 학습 · 원본/보정본 비교
  // 회색 바닥에 점 40개: 어두운 점(먼지) 20개, 밝은 주황 점(그림 무늬, 늘 살림) 20개
  const w = 600, h = 400, img = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) { const v = 120 + ((rnd() * 8) | 0); img[i * 4] = img[i * 4 + 1] = img[i * 4 + 2] = v; img[i * 4 + 3] = 255; }
  const dots = [];
  for (let k = 0; k < 40; k++) {
    const cx = 30 + (k % 10) * 55, cy = 40 + Math.floor(k / 10) * 90, dust = k % 2 === 0;
    dots.push({ cx, cy, dust });
    for (let y = -3; y <= 3; y++) for (let x = -3; x <= 3; x++) if (x * x + y * y <= 9) {
      const i = ((cy + y) * w + cx + x) * 4;
      if (dust) { img[i] = img[i + 1] = img[i + 2] = 40; } else { img[i] = 250; img[i + 1] = 150; img[i + 2] = 40; }
    }
  }
  // 내가 지운 곳 = 먼지 점만
  const er = new Uint8Array(w * h);
  for (const d of dots) if (d.dust) for (let y = -5; y <= 5; y++) for (let x = -5; x <= 5; x++) er[(d.cy + y) * w + d.cx + x] = 1;
  const S = harvest(img, w, h, er, { dust: 6, sens: 55, tex: true, subj: null });
  const pos = S.filter(s => s.y).length, neg = S.length - pos;
  ok('예전 보정 비교: 지운 먼지는 1, 살린 무늬는 0으로 모음', pos >= 18 && neg >= 15 && S.every(s => s.f.length === NF), `지운 ${pos} 살린 ${neg}`);
  const dark = S.find(s => s.y === 1), orange = S.find(s => s.y === 0);
  ok('특징: 먼지는 주변보다 어둡고, 무늬는 색이 진함', dark && orange && dark.f[2] < 0 && orange.f[7] > dark.f[7], `밝기차 ${dark?.f[2]} 색 ${orange?.f[7]} vs ${dark?.f[7]}`);
  const many = [];
  for (let r = 0; r < 3; r++) many.push(...S.map(s => ({ ...s, f: s.f.map(v => v + (rnd() - 0.5) * 0.02) })));
  const info = train(many);
  ok('학습: 먼지/무늬를 나눠 맞히면 사용', info.active && info.bacc > 0.9, `맞힌 비율 ${info.bacc}`);
  ok('학습한 모델: 새 먼지 확률 높고 새 무늬 낮음', predict(info.model, dark.f) > 0.7 && predict(info.model, orange.f) < 0.3);
  const noise = many.map(s => ({ ...s, y: rnd() < 0.5 ? 1 : 0 }));
  ok('학습: 마구잡이 정답이면 안 씀', !train(noise).active, `맞힌 비율 ${train(noise).bacc}`);
  ok('학습: 자료가 적으면 안 씀', !train(many.slice(0, 20)).active);
  const b2 = img.slice(); for (let i = 0; i < b2.length; i += 4) b2[i] = b2[i] > 128 ? 0 : 255;
  ok('원본/보정본 비교: 많이 바뀐 사진(회전·배경 등)은 건너뜀', diffMask(img, b2, w, h) === null);
  const b3 = img.slice(); for (let y = 100; y < 106; y++) for (let x = 100; x < 106; x++) b3[(y * w + x) * 4] = 0;
  const dm = diffMask(img, b3, w, h);
  ok('원본/보정본 비교: 지운 곳을 찾음', dm && dm.mask[103 * w + 103] === 1 && dm.mask[300 * w + 300] === 0);
}

// 먼지 AI 보조: 반 크기, 확률→구멍, 구멍 메우기
{
  const W = 64, H = 48, b = new Uint8ClampedArray(W * H * 4);
  for (let q = 0; q < W * H; q++) { b[q * 4] = 100 + (q % W); b[q * 4 + 1] = 80; b[q * 4 + 2] = 60; b[q * 4 + 3] = 255; }
  const hv = halfRGBA(b, W, H);
  ok('먼지AI 반 크기', hv.w === 32 && hv.h === 24 && hv.d[0] === 101 && hv.d[4] === 103, `${hv.d[0]},${hv.d[4]}`);
  const p = new Uint8Array(32 * 24); p[10 * 32 + 10] = 200; p[5 * 32 + 5] = 40;
  const sel = holesFromProb(p, 32, 24, W, H, 0.5, 1);
  let cnt = 0; for (const v of sel) cnt += v;
  ok('먼지AI 구멍 (0.5 넘는 곳만, 1칸 넓힘)', cnt === 16 && sel[20 * W + 20] && !sel[10 * W + 10], 'n=' + cnt);
  const dirty = b.slice(); for (let y = 19; y < 23; y++) for (let x = 19; x < 23; x++) { const i = (y * W + x) * 4; dirty[i] = 255; dirty[i + 1] = 255; dirty[i + 2] = 255; }
  fillHoles(dirty, W, H, sel);
  let err = 0, outside = 0;
  for (let q = 0; q < W * H; q++) { const i = q * 4; if (sel[q]) err = Math.max(err, Math.abs(dirty[i] - b[i]), Math.abs(dirty[i + 1] - 80)); else if (dirty[i] !== b[i]) outside++; }
  ok('먼지AI 구멍 메우기 (주변 색, 밖은 그대로)', err <= 3 && outside === 0, `err=${err} outside=${outside}`);
}
console.log(fail ? `\n실패 ${fail}개` : '\n모두 통과');
process.exit(fail ? 1 : 0);
