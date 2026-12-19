// 이미지 처리 알고리즘 (브라우저/Node 공용, 외부 라이브러리 없음)
// buf: RGBA Uint8ClampedArray, W×H

/* ---------------- 먼지 제거 (힐링) ----------------
   1) 대상 원 주변 고리(ring)와 가장 비슷한 고리를 가진 근처 위치를 찾고
   2) 그 위치의 무늬를 복사한 뒤
   3) 경계에서의 색 차이를 원 안쪽으로 부드럽게 퍼뜨려(라플라스 방정식) 이음새 없이 맞춘다 */

function ringOffsets(r, bw, maxN) {
  const pts = [];
  const R = Math.ceil(r + bw);
  for (let y = -R; y <= R; y++) for (let x = -R; x <= R; x++) {
    const d = Math.hypot(x, y);
    if (d > r + 0.5 && d <= r + bw) pts.push(x, y);
  }
  return subsample(pts, maxN);
}
function diskOffsets(r, maxN) {
  const pts = [];
  const R = Math.ceil(r);
  for (let y = -R; y <= R; y++) for (let x = -R; x <= R; x++) if (Math.hypot(x, y) <= r) pts.push(x, y);
  return subsample(pts, maxN);
}
function subsample(pts, maxN) {
  const n = pts.length / 2;
  if (n <= maxN) return pts;
  const out = [], step = n / maxN;
  for (let k = 0; k < maxN; k++) { const i = Math.floor(k * step); out.push(pts[2 * i], pts[2 * i + 1]); }
  return out;
}

/* 초점(선명도) 재기: 가는 무늬(1~3px)와 굵은 무늬(3~7px) 에너지.
   선명도 = √(가는/굵은) — 밝기·대비와 상관없이 초점이 맞을수록 커요. */
function bandEnergy(L, w, h) {
  const B1 = boxFilter(L, w, h, 1), B2 = boxFilter(L, w, h, 3), B3 = boxFilter(L, w, h, 7);
  for (let i = 0; i < B1.length; i++) { const a = B1[i] - B2[i], b = B2[i] - B3[i]; B1[i] = a * a; B3[i] = b * b; }
  return { e1: B1, e2: B3 };
}
function lumWin(buf, W, x0, y0, w, h) {
  const L = new Float32Array(w * h);
  for (let y = 0; y < h; y++) { let i = ((y + y0) * W + x0) * 4; for (let x = 0; x < w; x++, i += 4) L[y * w + x] = 0.299 * buf[i] + 0.587 * buf[i + 1] + 0.114 * buf[i + 2]; }
  return L;
}
function gaussBlur(src, w, h, sg) {
  const R = Math.max(1, Math.ceil(sg * 3)), k = new Float32Array(2 * R + 1);
  let ks = 0; for (let i = -R; i <= R; i++) { k[i + R] = Math.exp(-i * i / (2 * sg * sg)); ks += k[i + R]; }
  for (let i = 0; i < k.length; i++) k[i] /= ks;
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let a = 0; for (let i = -R; i <= R; i++) { const xx = x + i < 0 ? 0 : x + i >= w ? w - 1 : x + i; a += k[i + R] * src[y * w + xx]; } tmp[y * w + x] = a; }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let a = 0; for (let i = -R; i <= R; i++) { const yy = y + i < 0 ? 0 : y + i >= h ? h - 1 : y + i; a += k[i + R] * tmp[yy * w + x]; } out[y * w + x] = a; }
  return out;
}
export function findSource(buf, W, H, cx, cy, r) {
  const bw = Math.max(2, Math.round(r * 0.5));
  const ring = ringOffsets(r, bw, 700);
  const disk = diskOffsets(r, 400);
  const icx = Math.round(cx), icy = Math.round(cy);
  // 대상 고리 색
  const T = [];
  let tl = 0, tl2 = 0, tn = 0;
  for (let k = 0; k < ring.length; k += 2) {
    const x = icx + ring[k], y = icy + ring[k + 1];
    if (x < 0 || y < 0 || x >= W || y >= H) { T.push(-1, 0, 0); continue; }
    const i = (y * W + x) * 4;
    T.push(buf[i], buf[i + 1], buf[i + 2]);
    const l = 0.299 * buf[i] + 0.587 * buf[i + 1] + 0.114 * buf[i + 2];
    tl += l; tl2 += l * l; tn++;
  }
  if (tn < 4) return null;
  const tVar = tl2 / tn - (tl / tn) ** 2;
  const margin = Math.ceil(r + bw) + 1;
  let best = null, bestCost = Infinity;
  const dists = [2.15, 2.8, 3.6, 4.6].map(f => Math.round(f * r + bw + 2));
  // 초점 맞추기: 후보 전체를 덮는 창에서 무늬 에너지를 한 번만 계산
  const reach = dists[dists.length - 1] + Math.ceil(r + bw) + 9;
  const fx0 = Math.max(0, icx - reach), fy0 = Math.max(0, icy - reach), fx1 = Math.min(W, icx + reach + 1), fy1 = Math.min(H, icy + reach + 1);
  const fw = fx1 - fx0, fh = fy1 - fy0;
  const FE = fw > 16 && fh > 16 ? bandEnergy(lumWin(buf, W, fx0, fy0, fw, fh), fw, fh) : null;
  const sharpAt = (px, py, offs, skipT) => {          // offs 위치들의 선명도·무늬 세기
    let a = 0, b = 0, c = 0;
    for (let k = 0, t = 0; k < offs.length; k += 2, t += 3) {
      if (skipT && T[t] < 0) continue;
      const x = px + offs[k] - fx0, y = py + offs[k + 1] - fy0;
      if (x < 0 || y < 0 || x >= fw || y >= fh) continue;
      a += FE.e1[y * fw + x]; b += FE.e2[y * fw + x]; c++;
    }
    return c ? { R: Math.sqrt((a / c + 0.01) / (b / c + 0.01)), A: Math.sqrt(b / c + 0.01) } : null;
  };
  // 지울 곳의 선명도는 먼지에서 10px 이상 떨어진 고리에서 (선명도 계산이 7px까지 보므로 먼지 경계가 섞이지 않게)
  const outer = [];
  { const r0 = r + 10, r1 = r + 10 + Math.max(5, r * 0.5), step = Math.max(1, Math.floor((r1 * r1 - r0 * r0) / 900));
    let k = 0;
    for (let dy = -Math.ceil(r1); dy <= r1; dy++) for (let dx = -Math.ceil(r1); dx <= r1; dx++) { const d2 = dx * dx + dy * dy; if (d2 >= r0 * r0 && d2 <= r1 * r1 && (k++ % step) === 0) outer.push(dx, dy); } }
  // 8방향 조각마다 재서 중앙값 (한쪽에 초점 맞은 띠가 걸쳐도 끌려가지 않게)
  let tS = null;
  if (FE) {
    const secs = Array.from({ length: 8 }, () => []);
    for (let k = 0; k < outer.length; k += 2) { const a = Math.atan2(outer[k + 1], outer[k]); secs[Math.min(7, Math.floor((a + Math.PI) / (Math.PI / 4)))].push(outer[k], outer[k + 1]); }
    const vals = secs.map(o2 => o2.length >= 8 ? sharpAt(icx, icy, o2, false) : null).filter(Boolean);
    if (vals.length >= 4) {
      const mid = arr => { const z = [...arr].sort((x, y) => x - y); return z.length % 2 ? z[z.length >> 1] : (z[z.length / 2 - 1] + z[z.length / 2]) / 2; };
      tS = { R: mid(vals.map(v => v.R)), A: mid(vals.map(v => v.A)) };
    }
  }
  for (const d of dists) {
    for (let a = 0; a < 28; a++) {
      const ang = (a / 28) * Math.PI * 2 + d * 0.13;
      const dx = Math.round(Math.cos(ang) * d), dy = Math.round(Math.sin(ang) * d);
      const sx = icx + dx, sy = icy + dy;
      if (sx < margin || sy < margin || sx >= W - margin || sy >= H - margin) continue;
      let ssd = 0, n = 0;
      for (let k = 0, t = 0; k < ring.length; k += 2, t += 3) {
        if (T[t] < 0) continue;
        const i = ((sy + ring[k + 1]) * W + sx + ring[k]) * 4;
        const e0 = T[t] - buf[i], e1 = T[t + 1] - buf[i + 1], e2 = T[t + 2] - buf[i + 2];
        ssd += e0 * e0 + e1 * e1 + e2 * e2; n++;
      }
      ssd /= Math.max(1, n);
      // 복사해 올 안쪽에 다른 먼지·모서리가 있으면 감점
      let sl = 0, sl2 = 0;
      for (let k = 0; k < disk.length; k += 2) {
        const i = ((sy + disk[k + 1]) * W + sx + disk[k]) * 4;
        const l = 0.299 * buf[i] + 0.587 * buf[i + 1] + 0.114 * buf[i + 2];
        sl += l; sl2 += l * l;
      }
      const dn = disk.length / 2;
      const sVar = sl2 / dn - (sl / dn) ** 2;
      let cost = (ssd + 3 * Math.max(0, sVar - tVar * 1.3 - 25)) * (1 + 0.04 * d / Math.max(r, 1));
      // 초점이 다른 곳(더 선명하거나 더 흐린 곳)에서 가져오면 티가 나요 → 선명도·무늬 세기 차이만큼 감점
      if (tS) {
        const sS = sharpAt(sx, sy, disk, false);
        if (sS) { const lr = Math.log(sS.R / tS.R), la = Math.log(sS.A / tS.A); cost *= 1 + 4 * lr * lr + 1.5 * la * la; }
      }
      if (cost < bestCost) { bestCost = cost; best = { dx, dy }; }
    }
  }
  return best;
}

/* 가져올 곳이 지울 곳보다 선명하면(초점이 더 맞으면) 가져올 곳을 살짝 흐려서 초점을 맞춤.
   지울 곳의 선명도는 먼지 바깥 고리에서 재요. 반환: 흐린 원본 창 {x0,y0,w,h,ch[3]} 또는 null(그대로) */
function matchFocus(buf, W, H, cx, cy, r, off, x0, y0, bw, bh) {
  const pad = 12, R = Math.ceil(r) + 2;
  // 지울 곳 주변 고리 (먼지 제외)
  const tx0 = Math.max(0, Math.floor(cx - R - 18)), ty0 = Math.max(0, Math.floor(cy - R - 18));
  const tx1 = Math.min(W, Math.ceil(cx + R + 19)), ty1 = Math.min(H, Math.ceil(cy + R + 19));
  const tw = tx1 - tx0, th = ty1 - ty0;
  if (tw < 16 || th < 16) return null;
  const TE = bandEnergy(lumWin(buf, W, tx0, ty0, tw, th), tw, th);
  const sa = new Float64Array(8), sb = new Float64Array(8), sc = new Int32Array(8);
  for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) {
    const dx = x + tx0 - cx, dy = y + ty0 - cy, d = Math.hypot(dx, dy);
    if (d > r + 10 && d <= r + 17) { const k = Math.min(7, Math.floor((Math.atan2(dy, dx) + Math.PI) / (Math.PI / 4))); sa[k] += TE.e1[y * tw + x]; sb[k] += TE.e2[y * tw + x]; sc[k]++; }
  }
  const secR = []; for (let k = 0; k < 8; k++) if (sc[k] >= 6) secR.push(Math.sqrt((sa[k] / sc[k] + 0.01) / (sb[k] / sc[k] + 0.01)));
  if (secR.length < 4) return null;
  secR.sort((x, y) => x - y);
  const Rt = secR.length % 2 ? secR[secR.length >> 1] : (secR[secR.length / 2 - 1] + secR[secR.length / 2]) / 2;
  // 가져올 곳 창
  const sx0 = Math.max(0, x0 + off.dx - pad), sy0 = Math.max(0, y0 + off.dy - pad);
  const sx1 = Math.min(W, x0 + off.dx + bw + pad), sy1 = Math.min(H, y0 + off.dy + bh + pad);
  const sw = sx1 - sx0, sh = sy1 - sy0;
  if (sw < 16 || sh < 16) return null;
  const Ls = lumWin(buf, W, sx0, sy0, sw, sh);
  const scx = cx + off.dx - sx0, scy = cy + off.dy - sy0;
  const sharpOf = L => {
    const E = bandEnergy(L, sw, sh); let p = 0, q = 0, k = 0;
    for (let y = 8; y < sh - 8; y++) for (let x = 8; x < sw - 8; x++) if (Math.hypot(x - scx, y - scy) <= r + 6) { p += E.e1[y * sw + x]; q += E.e2[y * sw + x]; k++; }
    return k ? Math.sqrt((p / k + 0.01) / (q / k + 0.01)) : Rt;
  };
  const R0 = sharpOf(Ls);
  if (R0 <= Rt * 1.2) return null;                      // 비슷하거나(측정 오차 안) 더 흐리면 그대로
  const e0 = Math.abs(Math.log(R0 / Rt));
  let bestS = 0, bestE = e0;
  for (const sg of [0.6, 0.9, 1.3, 1.8, 2.5]) {
    const e = Math.abs(Math.log(sharpOf(gaussBlur(Ls, sw, sh, sg)) / Rt));
    if (e < bestE) { bestE = e; bestS = sg; }
  }
  if (!bestS || e0 - bestE < 0.08) return null;           // 확실히 나아질 때만
  const ch = [0, 1, 2].map(c2 => {
    const A = new Float32Array(sw * sh);
    for (let y = 0; y < sh; y++) { let i = ((y + sy0) * W + sx0) * 4 + c2; for (let x = 0; x < sw; x++, i += 4) A[y * sw + x] = buf[i]; }
    return gaussBlur(A, sw, sh, bestS);
  });
  return { x0: sx0, y0: sy0, w: sw, h: sh, ch, sigma: bestS };
}

// 반환: 바뀐 영역 {x,y,w,h} 와 사용한 원본 위치
export function healSpot(buf, W, H, cx, cy, r, srcOff) {
  r = Math.max(1.5, r);
  const R = Math.ceil(r) + 2;
  const x0 = Math.max(0, Math.floor(cx - R)), y0 = Math.max(0, Math.floor(cy - R));
  const x1 = Math.min(W, Math.ceil(cx + R) + 1), y1 = Math.min(H, Math.ceil(cy + R) + 1);
  const bw = x1 - x0, bh = y1 - y0, n = bw * bh;
  if (bw < 3 || bh < 3) return null;
  const cls = new Uint8Array(n); // 1=안쪽, 2=경계
  for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
    const d = Math.hypot(x + x0 - cx, y + y0 - cy);
    if (d <= r) cls[y * bw + x] = 1; else if (d <= r + 1.6) cls[y * bw + x] = 2;
  }
  const off = srcOff || findSource(buf, W, H, cx, cy, r);
  const S = new Float32Array(n * 3), D = new Float32Array(n * 3);
  const src = off ? matchFocus(buf, W, H, cx, cy, r, off, x0, y0, bw, bh) : null;   // 초점 맞춘 원본(흐림 적용)
  let bsum0 = 0, bsum1 = 0, bsum2 = 0, bn = 0;
  for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
    const j = y * bw + x; if (!cls[j]) continue;
    const px = x + x0, py = y + y0;
    if (off) {
      let sx = px + off.dx, sy = py + off.dy;
      sx = sx < 0 ? -sx : sx >= W ? 2 * W - sx - 2 : sx;
      sy = sy < 0 ? -sy : sy >= H ? 2 * H - sy - 2 : sy;
      if (src && sx >= src.x0 && sy >= src.y0 && sx < src.x0 + src.w && sy < src.y0 + src.h) {
        const t = (sy - src.y0) * src.w + (sx - src.x0);
        S[j * 3] = src.ch[0][t]; S[j * 3 + 1] = src.ch[1][t]; S[j * 3 + 2] = src.ch[2][t];
      } else {
        const si = (sy * W + sx) * 4;
        S[j * 3] = buf[si]; S[j * 3 + 1] = buf[si + 1]; S[j * 3 + 2] = buf[si + 2];
      }
    }
    if (cls[j] === 2) {
      const i = (py * W + px) * 4;
      D[j * 3] = buf[i] - S[j * 3]; D[j * 3 + 1] = buf[i + 1] - S[j * 3 + 1]; D[j * 3 + 2] = buf[i + 2] - S[j * 3 + 2];
      bsum0 += D[j * 3]; bsum1 += D[j * 3 + 1]; bsum2 += D[j * 3 + 2]; bn++;
    }
  }
  if (!bn) return null;
  for (let j = 0; j < n; j++) if (cls[j] === 1) { D[j * 3] = bsum0 / bn; D[j * 3 + 1] = bsum1 / bn; D[j * 3 + 2] = bsum2 / bn; }
  const ins = solveMembrane(D, cls, bw, bh);
  for (let k = 0; k < ins.length; k++) {
    const j = ins[k], x = j % bw, y = (j - x) / bw;
    const i = ((y + y0) * W + x + x0) * 4;
    buf[i] = S[j * 3] + D[j * 3]; buf[i + 1] = S[j * 3 + 1] + D[j * 3 + 1]; buf[i + 2] = S[j * 3 + 2] + D[j * 3 + 2];
  }
  return { x: x0, y: y0, w: bw, h: bh, src: off ? { x: cx + off.dx, y: cy + off.dy } : null, off };
}

/* 경계값이 정해진 라플라스 방정식(막 보간)을 3채널로 풀기 — 멀티그리드(V-사이클).
   큰 원은 한 격자에서만 풀면 수백 번 반복해야 해서, 남은 오차를 2배씩 줄인 격자에서 풀어 고쳐 넣음.
   cls: 1=안쪽(구할 곳), 2=경계(고정), 0=밖. D: 3채널 값(안쪽은 시작값). 반환: 안쪽 번호들 */
function mgLevel(inMask, w, h) {          // 한 단계 격자: 이웃 번호와 대각 항(c)
  const n = w * h, idx = [];
  for (let j = 0; j < n; j++) if (inMask[j]) idx.push(j);
  const ins = Int32Array.from(idx), c = new Float32Array(ins.length);
  for (let k = 0; k < ins.length; k++) {
    c[k] = 4;   // 오차 방정식: 안쪽이 아닌 이웃(격자 밖 포함)은 모두 0으로 고정된 경계
  }
  return { w, h, ins, c };
}
// 가우스-자이델: c·e_j − Σ(안쪽 이웃 e) = r_j  (안쪽이 아닌 이웃은 값 V로 고정: 맨 위 단계는 경계값, 아래 단계는 0)
function gsSweep(L, E, Rr, V, omega) {
  const { w, h, ins, c } = L, n = w * h;
  for (let k = 0; k < ins.length; k++) {
    const j = ins[k], x = j % w;
    let s0 = Rr ? Rr[k * 3] : 0, s1 = Rr ? Rr[k * 3 + 1] : 0, s2 = Rr ? Rr[k * 3 + 2] : 0, q;
    if (x > 0) { q = j - 1; s0 += V[q * 3]; s1 += V[q * 3 + 1]; s2 += V[q * 3 + 2]; }
    if (x < w - 1) { q = j + 1; s0 += V[q * 3]; s1 += V[q * 3 + 1]; s2 += V[q * 3 + 2]; }
    if (j >= w) { q = j - w; s0 += V[q * 3]; s1 += V[q * 3 + 1]; s2 += V[q * 3 + 2]; }
    if (j + w < n) { q = j + w; s0 += V[q * 3]; s1 += V[q * 3 + 1]; s2 += V[q * 3 + 2]; }
    const ic = 1 / c[k], j3 = j * 3;
    E[j3] += omega * (s0 * ic - E[j3]); E[j3 + 1] += omega * (s1 * ic - E[j3 + 1]); E[j3 + 2] += omega * (s2 * ic - E[j3 + 2]);
  }
}
function residual(L, E, Rr, out) {     // out_k = r_k + Σ이웃 e − c·e_j
  const { w, h, ins, c } = L, n = w * h;
  for (let k = 0; k < ins.length; k++) {
    const j = ins[k], x = j % w;
    let s0 = Rr ? Rr[k * 3] : 0, s1 = Rr ? Rr[k * 3 + 1] : 0, s2 = Rr ? Rr[k * 3 + 2] : 0, q;
    if (x > 0) { q = j - 1; s0 += E[q * 3]; s1 += E[q * 3 + 1]; s2 += E[q * 3 + 2]; }
    if (x < w - 1) { q = j + 1; s0 += E[q * 3]; s1 += E[q * 3 + 1]; s2 += E[q * 3 + 2]; }
    if (j >= w) { q = j - w; s0 += E[q * 3]; s1 += E[q * 3 + 1]; s2 += E[q * 3 + 2]; }
    if (j + w < n) { q = j + w; s0 += E[q * 3]; s1 += E[q * 3 + 1]; s2 += E[q * 3 + 2]; }
    const j3 = j * 3;
    out[k * 3] = s0 - c[k] * E[j3]; out[k * 3 + 1] = s1 - c[k] * E[j3 + 1]; out[k * 3 + 2] = s2 - c[k] * E[j3 + 2];
  }
}
// 잔차를 한 단계 아래로 (2×2 합: 격자 간격 2배 → 연산자 4배와 맞음)
function restrict(L, res, C, out) {
  out.fill(0);
  for (let k = 0; k < L.ins.length; k++) {
    const q = L.down[k]; if (q < 0) continue;
    out[q * 3] += res[k * 3]; out[q * 3 + 1] += res[k * 3 + 1]; out[q * 3 + 2] += res[k * 3 + 2];
  }
}
// 오차 방정식을 이 단계(li)에서 풀기. 결과는 levels[li].E
function vCycle(levels, li, Rr) {
  const L = levels[li], E = L.E;
  E.fill(0);
  if (li === levels.length - 1) {
    const om = 2 / (1 + Math.sin(Math.PI / Math.max(L.w, L.h)));
    for (let it = 0; it < 60 + 4 * Math.max(L.w, L.h); it++) gsSweep(L, E, Rr, E, om);
    return E;
  }
  for (let s = 0; s < 3; s++) gsSweep(L, E, Rr, E, 1);
  residual(L, E, Rr, L.res);
  const C = levels[li + 1];
  restrict(L, L.res, C, C.rhs);
  prolongAdd(C, vCycle(levels, li + 1, C.rhs), L, E);
  for (let s = 0; s < 3; s++) gsSweep(L, E, Rr, E, 1);
  return E;
}
// 거친 오차를 양선형으로 고운 격자에 더하기 (안쪽이 아닌 거친 칸은 0)
function prolongAdd(C, Ec, L, E) {
  for (let k = 0; k < L.ins.length; k++) {
    const j = L.ins[k], x = j % L.w, y = (j - x) / L.w;
    const gx = (x - 0.5) / 2, gy = (y - 0.5) / 2, X0 = Math.floor(gx), Y0 = Math.floor(gy), fx = gx - X0, fy = gy - Y0;
    const Xa = X0 < 0 ? 0 : X0, Xb = X0 + 1 >= C.w ? C.w - 1 : X0 + 1, Ya = Y0 < 0 ? 0 : Y0, Yb = Y0 + 1 >= C.h ? C.h - 1 : Y0 + 1;
    const q00 = (Ya * C.w + Xa) * 3, q01 = (Ya * C.w + Xb) * 3, q10 = (Yb * C.w + Xa) * 3, q11 = (Yb * C.w + Xb) * 3;
    const w00 = (1 - fx) * (1 - fy), w01 = fx * (1 - fy), w10 = (1 - fx) * fy, w11 = fx * fy;
    E[j * 3] += w00 * Ec[q00] + w01 * Ec[q01] + w10 * Ec[q10] + w11 * Ec[q11];
    E[j * 3 + 1] += w00 * Ec[q00 + 1] + w01 * Ec[q01 + 1] + w10 * Ec[q10 + 1] + w11 * Ec[q11 + 1];
    E[j * 3 + 2] += w00 * Ec[q00 + 2] + w01 * Ec[q01 + 2] + w10 * Ec[q10 + 2] + w11 * Ec[q11 + 2];
  }
}
function solveMembrane(D, cls, bw, bh, tol = 0.05) {
  const n = bw * bh;
  const ins0 = []; for (let j = 0; j < n; j++) if (cls[j] === 1) ins0.push(j);
  const ins = Int32Array.from(ins0);
  if (!ins.length) return ins;
  // 맨 위 단계: 안쪽만 미지수, 경계(2)는 값 고정, 밖(0)은 이웃에서 빠짐 (경계가 안쪽을 감싸므로 실제론 사진 끝에서만)
  const c0 = new Float32Array(ins.length);
  for (let k = 0; k < ins.length; k++) {
    const j = ins[k], x = j % bw;
    c0[k] = (x > 0 && cls[j - 1] ? 1 : 0) + (x < bw - 1 && cls[j + 1] ? 1 : 0) + (j >= bw && cls[j - bw] ? 1 : 0) + (j + bw < n && cls[j + bw] ? 1 : 0);
  }
  const top = (omega) => {
    let maxd = 0;
    for (let k = 0; k < ins.length; k++) {
      const j = ins[k], x = j % bw; if (!c0[k]) continue;
      let s0 = 0, s1 = 0, s2 = 0, q;
      if (x > 0 && cls[q = j - 1]) { s0 += D[q * 3]; s1 += D[q * 3 + 1]; s2 += D[q * 3 + 2]; }
      if (x < bw - 1 && cls[q = j + 1]) { s0 += D[q * 3]; s1 += D[q * 3 + 1]; s2 += D[q * 3 + 2]; }
      if (j >= bw && cls[q = j - bw]) { s0 += D[q * 3]; s1 += D[q * 3 + 1]; s2 += D[q * 3 + 2]; }
      if (j + bw < n && cls[q = j + bw]) { s0 += D[q * 3]; s1 += D[q * 3 + 1]; s2 += D[q * 3 + 2]; }
      const ic = 1 / c0[k], j3 = j * 3;
      const d0 = s0 * ic - D[j3], d1 = s1 * ic - D[j3 + 1], d2 = s2 * ic - D[j3 + 2];
      D[j3] += omega * d0; D[j3 + 1] += omega * d1; D[j3 + 2] += omega * d2;
      const m = Math.abs(d0) + Math.abs(d1) + Math.abs(d2); if (m > maxd) maxd = m;
    }
    return maxd;
  };
  const N = Math.max(bw, bh);
  if (N <= MG_MIN) {     // 작은 원: SOR로 충분히 빠름
    const omega = 2 / (1 + Math.sin(Math.PI / N)), iters = Math.min(1500, 30 + N * 3);
    for (let it = 0; it < iters; it++) if (top(omega) < tol) break;
    return ins;
  }
  // 아래 단계들 (오차 방정식): 고운 4칸 중 3칸 이상이 안쪽인 칸만 안쪽
  // (영역이 단계마다 넓어지면 보정이 지나치게 커져 느려지거나 발산함)
  const levels = [{ w: bw, h: bh, ins, c: c0 }];
  let mask = new Uint8Array(n); for (const j of ins) mask[j] = 1;
  let w = bw, h = bh;
  while (Math.max(w, h) > 12) {
    const cw = Math.ceil(w / 2), ch = Math.ceil(h / 2), cnt = new Uint8Array(cw * ch), cm = new Uint8Array(cw * ch);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (mask[y * w + x]) cnt[(y >> 1) * cw + (x >> 1)]++;
    for (let q = 0; q < cnt.length; q++) cm[q] = cnt[q] >= 3 ? 1 : 0;
    const L = mgLevel(cm, cw, ch);
    if (!L.ins.length) break;
    L.E = new Float32Array(cw * ch * 3); L.res = new Float32Array(L.ins.length * 3); L.rhs = new Float32Array(L.ins.length * 3);
    levels.push(L);
    mask = cm; w = cw; h = ch;
  }
  // 위 단계 칸 → 아래 단계 안쪽 번호
  for (let li = 0; li < levels.length - 1; li++) {
    const L = levels[li], C = levels[li + 1], pos = new Int32Array(C.w * C.h).fill(-1);
    for (let k = 0; k < C.ins.length; k++) pos[C.ins[k]] = k;
    L.down = new Int32Array(L.ins.length);
    for (let k = 0; k < L.ins.length; k++) { const j = L.ins[k], x = j % L.w, y = (j - x) / L.w; L.down[k] = pos[(y >> 1) * C.w + (x >> 1)]; }
  }
  if (levels.length < 2) { const omega = 2 / (1 + Math.sin(Math.PI / N)); for (let it = 0; it < 30 + N * 3; it++) if (top(omega) < tol) break; return ins; }
  const res = new Float32Array(ins.length * 3);
  for (let cyc = 0; cyc < 12; cyc++) {
    for (let s = 0; s < 2; s++) top(1);
    // 맨 위 잔차 (경계값 포함). 가장 큰 '한 번 고칠 양'이 충분히 작으면 끝
    let maxr = 0;
    for (let k = 0; k < ins.length; k++) {
      const j = ins[k], x = j % bw; let s0 = 0, s1 = 0, s2 = 0, q;
      if (x > 0 && cls[q = j - 1]) { s0 += D[q * 3]; s1 += D[q * 3 + 1]; s2 += D[q * 3 + 2]; }
      if (x < bw - 1 && cls[q = j + 1]) { s0 += D[q * 3]; s1 += D[q * 3 + 1]; s2 += D[q * 3 + 2]; }
      if (j >= bw && cls[q = j - bw]) { s0 += D[q * 3]; s1 += D[q * 3 + 1]; s2 += D[q * 3 + 2]; }
      if (j + bw < n && cls[q = j + bw]) { s0 += D[q * 3]; s1 += D[q * 3 + 1]; s2 += D[q * 3 + 2]; }
      const j3 = j * 3, a0 = s0 - c0[k] * D[j3], a1 = s1 - c0[k] * D[j3 + 1], a2 = s2 - c0[k] * D[j3 + 2];
      res[k * 3] = a0; res[k * 3 + 1] = a1; res[k * 3 + 2] = a2;
      if (c0[k]) { const m = (Math.abs(a0) + Math.abs(a1) + Math.abs(a2)) / c0[k]; if (m > maxr) maxr = m; }
    }
    if (maxr < tol * 0.1) break;
    const C = levels[1];
    restrict(levels[0], res, C, C.rhs);
    prolongAdd(C, vCycle(levels, 1, C.rhs), levels[0], D);
    for (let s = 0; s < 2; s++) top(1);
  }
  return ins;
}
const MG_MIN = 80;   // 이보다 큰 원(지름 약 80px 넘음)만 멀티그리드
export { solveMembrane as _solveMembrane };   // 테스트용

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
export function composeInto(out, ow, buf, mask, fg, W, x0, y0, x1, y1, lut, mode, showMask) {
  const C = mode === 'white' ? 255 : 0;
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
          if (fg && fg[k + 3]) { r = fg[k]; g = fg[k + 1]; b = fg[k + 2]; }
          r = r * a + C * (1 - a); g = g * a + C * (1 - a); b = b * a + C * (1 - a);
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
