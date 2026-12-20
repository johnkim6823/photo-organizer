// 반듯하게 펴기(원근 보정): 비스듬히 찍힌 박스·종이의 네 모서리를 직사각형으로 펴기
// 점 순서: [왼쪽 위, 오른쪽 위, 오른쪽 아래, 왼쪽 아래], 각 {x, y}

// 직사각형(0..w, 0..h) 좌표 → 사진 속 네 점 으로 보내는 3×3 변환(호모그래피). 8원 연립방정식을 가우스 소거로
export function rectToQuad(w, h, q) {
  const src = [[0, 0], [w, 0], [w, h], [0, h]], A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const [u, v] = src[i], { x, y } = q[i];
    A.push([u, v, 1, 0, 0, 0, -u * x, -v * x]); b.push(x);
    A.push([0, 0, 0, u, v, 1, -u * y, -v * y]); b.push(y);
  }
  for (let c = 0; c < 8; c++) {
    let p = c; for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    [A[c], A[p]] = [A[p], A[c]]; [b[c], b[p]] = [b[p], b[c]];
    if (Math.abs(A[c][c]) < 1e-12) return null;
    for (let r = 0; r < 8; r++) {
      if (r === c) continue;
      const f = A[r][c] / A[c][c];
      for (let k = c; k < 8; k++) A[r][k] -= f * A[c][k];
      b[r] -= f * b[c];
    }
  }
  const m = b.map((v, i) => v / A[i][i]);
  return [m[0], m[1], m[2], m[3], m[4], m[5], m[6], m[7], 1];
}

// 펴진 사진 크기: 마주 보는 변 중 긴 쪽 (원래 화소 수보다 너무 커지지 않게)
export function outSize(q, W, H) {
  const d = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  let w = Math.max(d(q[0], q[1]), d(q[3], q[2])), h = Math.max(d(q[0], q[3]), d(q[1], q[2]));
  const lim = Math.sqrt((W * H * 1.2) / (w * h));
  if (lim < 1) { w *= lim; h *= lim; }
  return { w: Math.max(8, Math.round(w)), h: Math.max(8, Math.round(h)) };
}

// 네 점이 쓸 만한지: 볼록하고, 시계 방향이고, 너무 작지 않음
export function quadOk(q, W, H) {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4], c = q[(i + 2) % 4];
    const cr = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(cr) < 1e-6) return false;
    if (!sign) sign = Math.sign(cr); else if (Math.sign(cr) !== sign) return false;
  }
  let area = 0; for (let i = 0; i < 4; i++) { const a = q[i], b = q[(i + 1) % 4]; area += a.x * b.y - b.x * a.y; }
  return sign > 0 && Math.abs(area) / 2 > W * H * 0.05;
}

// RGBA(ch=4) 또는 한 채널(ch=1) 그림을 펴기. 바깥은 가장자리 색으로 채움. 이중선형 보간
export function warp(src, W, H, ch, q, ow, oh) {
  const m = rectToQuad(ow, oh, q); if (!m) return null;
  const out = ch === 4 ? new Uint8ClampedArray(ow * oh * 4) : new Uint8Array(ow * oh);
  for (let v = 0; v < oh; v++) {
    const vv = v + 0.5;
    let o = v * ow * ch;
    for (let u = 0; u < ow; u++, o += ch) {
      const uu = u + 0.5, z = m[6] * uu + m[7] * vv + 1;
      let x = (m[0] * uu + m[1] * vv + m[2]) / z - 0.5, y = (m[3] * uu + m[4] * vv + m[5]) / z - 0.5;
      x = x < 0 ? 0 : x > W - 1 ? W - 1 : x; y = y < 0 ? 0 : y > H - 1 ? H - 1 : y;
      const x0 = x | 0, y0 = y | 0, x1 = x0 < W - 1 ? x0 + 1 : x0, y1 = y0 < H - 1 ? y0 + 1 : y0, fx = x - x0, fy = y - y0;
      const i00 = (y0 * W + x0) * ch, i10 = (y0 * W + x1) * ch, i01 = (y1 * W + x0) * ch, i11 = (y1 * W + x1) * ch;
      for (let c = 0; c < ch; c++) {
        const a = src[i00 + c] + (src[i10 + c] - src[i00 + c]) * fx, b = src[i01 + c] + (src[i11 + c] - src[i01 + c]) * fx;
        out[o + c] = a + (b - a) * fy + 0.5;
      }
      if (ch === 4) out[o + 3] = 255;
    }
  }
  return out;
}

// AI(ISNet)가 찾은 물체 영역(0~255)에서 네 모서리 찾기:
// 가장 큰 덩어리의 테두리 → 대각 방향으로 가장 먼 점 4개 → 각 변의 테두리 점들로 직선을 맞춰 교점으로 다듬기
export function findQuad(mask, W, H) {
  const st = Math.max(1, Math.round(Math.max(W, H) / 1000));      // 성기게 훑기 (1000칸 정도)
  const gw = Math.ceil(W / st), gh = Math.ceil(H / st), g = new Uint8Array(gw * gh);
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) g[y * gw + x] = mask[Math.min(H - 1, y * st) * W + Math.min(W - 1, x * st)] > 127 ? 1 : 0;
  // 가장 큰 덩어리
  const lab = new Int32Array(gw * gh); let best = 0, bestN = 0, id = 0; const stack = [];
  for (let s = 0; s < g.length; s++) {
    if (!g[s] || lab[s]) continue;
    id++; let n = 0; lab[s] = id; stack.push(s);
    while (stack.length) {
      const j = stack.pop(); n++; const x = j % gw, y = (j - x) / gw;
      if (x > 0 && g[j - 1] && !lab[j - 1]) { lab[j - 1] = id; stack.push(j - 1); }
      if (x < gw - 1 && g[j + 1] && !lab[j + 1]) { lab[j + 1] = id; stack.push(j + 1); }
      if (y > 0 && g[j - gw] && !lab[j - gw]) { lab[j - gw] = id; stack.push(j - gw); }
      if (y < gh - 1 && g[j + gw] && !lab[j + gw]) { lab[j + gw] = id; stack.push(j + gw); }
    }
    if (n > bestN) { bestN = n; best = id; }
  }
  if (bestN < gw * gh * 0.05) return null;
  const pts = [];
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
    const j = y * gw + x; if (lab[j] !== best) continue;
    if (x === 0 || y === 0 || x === gw - 1 || y === gh - 1 || lab[j - 1] !== best || lab[j + 1] !== best || lab[j - gw] !== best || lab[j + gw] !== best) pts.push([x * st, y * st]);
  }
  const ext = f => pts.reduce((a, p) => (f(p) > f(a) ? p : a), pts[0]);
  let q = [ext(p => -p[0] - p[1]), ext(p => p[0] - p[1]), ext(p => p[0] + p[1]), ext(p => p[1] - p[0])].map(([x, y]) => ({ x, y }));
  // 변마다 직선 맞추기 (모서리 근처 15%는 빼고) → 교점
  const lines = [];
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4], L = Math.hypot(b.x - a.x, b.y - a.y); if (L < 10) return null;
    const ux = (b.x - a.x) / L, uy = (b.y - a.y) / L, nx = -uy, ny = ux, tol = Math.max(6 * st, L * 0.04);
    let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, n = 0;
    for (const [x, y] of pts) {
      const t = (x - a.x) * ux + (y - a.y) * uy, d = (x - a.x) * nx + (y - a.y) * ny;
      if (t < L * 0.15 || t > L * 0.85 || Math.abs(d) > tol) continue;
      sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y; n++;
    }
    if (n < 8) { lines.push({ px: a.x, py: a.y, dx: ux, dy: uy }); continue; }
    const mx = sx / n, my = sy / n, cxx = sxx / n - mx * mx, cyy = syy / n - my * my, cxy = sxy / n - mx * my;
    const th = 0.5 * Math.atan2(2 * cxy, cxx - cyy);             // 주성분 방향
    lines.push({ px: mx, py: my, dx: Math.cos(th), dy: Math.sin(th) });
  }
  const meet = (l1, l2) => {
    const den = l1.dx * l2.dy - l1.dy * l2.dx; if (Math.abs(den) < 1e-6) return null;
    const t = ((l2.px - l1.px) * l2.dy - (l2.py - l1.py) * l2.dx) / den;
    return { x: l1.px + l1.dx * t, y: l1.py + l1.dy * t };
  };
  const r = [meet(lines[3], lines[0]), meet(lines[0], lines[1]), meet(lines[1], lines[2]), meet(lines[2], lines[3])];
  if (r.every(p => p && p.x > -W * 0.1 && p.x < W * 1.1 && p.y > -H * 0.1 && p.y < H * 1.1) && quadOk(r, W, H)) q = r;
  return quadOk(q, W, H) ? q : null;
}

/* ---------- 테두리 직선으로 네 모서리 찾기 (박스·종이처럼 곧은 테두리) ----------
   작게 줄인 밝기 그림 → 기울기 → 허프 변환으로 굵은 직선들 → 가로 2개·세로 2개 조합 중
   네 변이 모두 진짜 테두리 위에 놓이는(기울기가 큰) 것을 고름. 사진 밖으로 나간 변은 사진 가장자리로 */
export function edgePrep(buf, W, H, maxDim = 640) {
  const s = Math.min(1, maxDim / Math.max(W, H)), w = Math.max(8, Math.round(W * s)), h = Math.max(8, Math.round(H * s));
  const g = new Float32Array(w * h), fx = W / w, fy = H / h;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const x0 = Math.floor(x * fx), y0 = Math.floor(y * fy), x1 = Math.max(x0 + 1, Math.floor((x + 1) * fx)), y1 = Math.max(y0 + 1, Math.floor((y + 1) * fy));
    let a = 0, n = 0;
    for (let yy = y0; yy < y1; yy += Math.max(1, (y1 - y0) >> 1)) for (let xx = x0; xx < x1; xx += Math.max(1, (x1 - x0) >> 1)) { const i = (yy * W + xx) * 4; a += buf[i] * 0.299 + buf[i + 1] * 0.587 + buf[i + 2] * 0.114; n++; }
    g[y * w + x] = a / n;
  }
  const gx = new Float32Array(w * h), gy = new Float32Array(w * h), mag = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x;
    gx[i] = (g[i - w + 1] + 2 * g[i + 1] + g[i + w + 1] - g[i - w - 1] - 2 * g[i - 1] - g[i + w - 1]) / 8;
    gy[i] = (g[i + w - 1] + 2 * g[i + w] + g[i + w + 1] - g[i - w - 1] - 2 * g[i - w] - g[i - w + 1]) / 8;
    mag[i] = Math.hypot(gx[i], gy[i]);
  }
  const sorted = Float32Array.from(mag).sort();
  const thr = Math.max(3, sorted[Math.floor(sorted.length * 0.9)]);
  // 강한 테두리 점 표본 (네 점 바깥에 무늬가 많이 남으면 진짜 바깥 테두리가 아님)
  const ep = []; let seed = 1;
  for (let i = 0; i < mag.length; i++) if (mag[i] >= thr && ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) % 8) === 0) ep.push(i % w, (i / w) | 0);
  return { w, h, s, gx, gy, mag, ep: Float32Array.from(ep), hi: Math.max(4, sorted[Math.floor(sorted.length * 0.97)]), thr };
}

// 네 변이 테두리 위에 있는 정도 (0~1쯤). 사진 가장자리에 붙은 변은 중간 점수
export function scoreQuad(P, qFull) {
  const q = qFull.map(p => ({ x: p.x * P.s, y: p.y * P.s })), { w, h } = P;
  const sup = [];
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4], L = Math.hypot(b.x - a.x, b.y - a.y); if (L < 4) return 0;
    const nx = -(b.y - a.y) / L, ny = (b.x - a.x) / L;
    const onBorder = [a, b].every(p => p.x < 3 || p.y < 3 || p.x > w - 4 || p.y > h - 4) && (Math.abs(a.x - b.x) < 3 || Math.abs(a.y - b.y) < 3);
    if (onBorder) { sup.push(0.4); continue; }
    let acc = 0, n = 0;
    for (let k = 1; k < 60; k++) {
      const t = k / 60, x = a.x + (b.x - a.x) * t, y = a.y + (b.y - a.y) * t;
      let best = 0;
      for (let d = -2; d <= 2; d++) {                         // 살짝 어긋나도 잡게
        const xx = Math.round(x + nx * d), yy = Math.round(y + ny * d);
        if (xx < 1 || yy < 1 || xx >= w - 1 || yy >= h - 1) continue;
        const j = yy * w + xx, v = Math.abs(P.gx[j] * nx + P.gy[j] * ny);
        if (v > best) best = v;
      }
      acc += Math.min(1, best / P.hi); n++;
    }
    sup.push(n ? acc / n : 0);
  }
  let area = 0; for (let i = 0; i < 4; i++) { const a = q[i], b = q[(i + 1) % 4]; area += a.x * b.y - b.x * a.y; }
  const ar = Math.abs(area) / 2 / (w * h);
  let out = 0; const E = P.ep, ne = E.length / 2;
  for (let k = 0; k < E.length; k += 2) {
    const x = E[k], y = E[k + 1];
    for (let i = 0; i < 4; i++) { const a = q[i], b = q[(i + 1) % 4]; if ((b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x) < -1) { out++; break; } }
  }
  const keep = ne ? 1 - out / ne : 1;
  return (Math.min(...sup) + 0.5 * sup.reduce((x, y) => x + y, 0) / 4) * Math.sqrt(Math.min(1, ar)) * keep * keep;
}

export function findQuadEdges(buf, W, H, P = edgePrep(buf, W, H)) {
  const { w, h, gx, gy, mag, thr } = P, diag = Math.ceil(Math.hypot(w, h)), NT = 180, NR = 2 * diag + 1;
  const acc = new Float32Array(NT * NR), cs = new Float32Array(NT), sn = new Float32Array(NT);
  for (let t = 0; t < NT; t++) { cs[t] = Math.cos(t * Math.PI / NT); sn[t] = Math.sin(t * Math.PI / NT); }
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x; if (mag[i] < thr) continue;
    let th = Math.atan2(gy[i], gx[i]); if (th < 0) th += Math.PI;   // 기울기 방향 = 직선의 법선
    const tc = Math.round(th / Math.PI * NT);
    for (let dt = -6; dt <= 6; dt++) {
      const t = ((tc + dt) % NT + NT) % NT, r = Math.round(x * cs[t] + y * sn[t]) + diag;
      acc[t * NR + r] += Math.min(1, mag[i] / P.hi);
    }
  }
  // 봉우리 고르기
  const lines = [];
  for (let k = 0; k < 24; k++) {
    let bi = -1, bv = 0; for (let i = 0; i < acc.length; i++) if (acc[i] > bv) { bv = acc[i]; bi = i; }
    if (bi < 0 || bv < Math.min(w, h) * 0.12) break;
    const t = (bi / NR) | 0, r = bi % NR - diag;
    lines.push({ t, r });
    for (let dt = -8; dt <= 8; dt++) for (let dr = -10; dr <= 10; dr++) {
      let tt = t + dt, rr = r + dr; if (tt < 0) { tt += NT; rr = -rr; } else if (tt >= NT) { tt -= NT; rr = -rr; }
      const j = rr + diag; if (j >= 0 && j < NR) acc[tt * NR + j] = 0;
    }
  }
  // 직선 → 점+방향. 가로(법선이 세로쪽)·세로로 나누고 사진 가장자리도 후보로
  const L = lines.map(({ t, r }) => ({ nx: cs[t], ny: sn[t], r }));
  L.push({ nx: 0, ny: 1, r: 0 }, { nx: 0, ny: 1, r: h - 1 }, { nx: 1, ny: 0, r: 0 }, { nx: 1, ny: 0, r: w - 1 });
  const hor = L.filter(l => Math.abs(l.ny) > 0.7), ver = L.filter(l => Math.abs(l.nx) > 0.7);
  const meet = (a, b) => { const d = a.nx * b.ny - a.ny * b.nx; if (Math.abs(d) < 1e-6) return null; return { x: (a.r * b.ny - b.r * a.ny) / d, y: (a.nx * b.r - b.nx * a.r) / d }; };
  const yAt = (l, x) => (l.r - l.nx * x) / l.ny, xAt = (l, y) => (l.r - l.ny * y) / l.nx;
  let best = null, bestS = 0;
  for (let i = 0; i < hor.length; i++) for (let j = 0; j < hor.length; j++) {
    const T = hor[i], B = hor[j]; if (yAt(B, w / 2) - yAt(T, w / 2) < h * 0.25) continue;
    for (let k = 0; k < ver.length; k++) for (let m = 0; m < ver.length; m++) {
      const Lf = ver[k], R = ver[m]; if (xAt(R, h / 2) - xAt(Lf, h / 2) < w * 0.25) continue;
      const q = [meet(T, Lf), meet(T, R), meet(B, R), meet(B, Lf)];
      if (q.some(p => !p || p.x < -w * 0.05 || p.y < -h * 0.05 || p.x > w * 1.05 || p.y > h * 1.05)) continue;
      const qf = q.map(p => ({ x: p.x / P.s, y: p.y / P.s }));
      if (!quadOk(qf, W, H)) continue;
      const sc = scoreQuad(P, qf);
      if (sc > bestS) { bestS = sc; best = qf; }
    }
  }
  return best ? { q: best, score: bestS } : null;
}
