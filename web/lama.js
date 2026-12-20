// AI 지우개(LaMa)용 준비·붙이기 — 화면·AI와 상관없는 계산만 (테스트하기 쉽게)
// LaMa 입력은 512×512 고정. 칠한 곳 둘레를 512 창으로 잘라 원래 크기 그대로 넣고(작은 먼지),
// 칠한 곳이 크면 넉넉히 잘라 512로 줄여 넣은 뒤 다시 키움. 붙일 때는 칠한 곳(+가장자리 몇 픽셀)만 바꿈.
export const N = 512;
const BAND = 3;                // 칠한 곳 바깥으로 넓히는 폭 (먼지 둘레 번짐까지 덮고, 경계를 부드럽게)
const MIN_CTX = 64;            // 원래 크기로 넣을 때 칠한 곳 둘레에 남길 최소 여백
const MARGIN = 128;            // 줄여 넣을 때 둘레 여백

// 칠한 곳(sel>0)에서 바깥으로 BAND까지의 거리 단계: 0=칠한 곳, 1..BAND=가장자리, 255=밖
function distBand(sel, W, H, r) {
  const w = r.w, h = r.h, d = new Uint8Array(w * h).fill(255);
  for (let y = 0; y < h; y++) { let i = (y + r.y) * W + r.x, j = y * w; for (let x = 0; x < w; x++) if (sel[i + x]) d[j + x] = 0; }
  for (let k = 1; k <= BAND; k++) {
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const j = y * w + x; if (d[j] !== 255) continue;
      const diag = k > 1;   // 첫 단계는 상하좌우, 그다음은 대각까지 → 둥글게 넓어짐
      if ((x > 0 && d[j - 1] === k - 1) || (x < w - 1 && d[j + 1] === k - 1) || (y > 0 && d[j - w] === k - 1) || (y < h - 1 && d[j + w] === k - 1) ||
        (diag && ((x > 0 && y > 0 && d[j - w - 1] === k - 1) || (x < w - 1 && y > 0 && d[j - w + 1] === k - 1) ||
          (x > 0 && y < h - 1 && d[j + w - 1] === k - 1) || (x < w - 1 && y < h - 1 && d[j + w + 1] === k - 1)))) d[j] = 250 + k;
    }
    for (let j = 0; j < d.length; j++) if (d[j] === 250 + k) d[j] = k;
  }
  return d;
}

// 칠한 곳을 덩어리로 나누고, 가까운 덩어리는 한 창에 같이 넣음. 반환: 창 목록과 다룬 범위(되돌리기용)
export function planWindows(sel, W, H, rect) {
  const r = { x: Math.max(0, rect.x - BAND - 1), y: Math.max(0, rect.y - BAND - 1) };
  r.w = Math.min(W, rect.x + rect.w + BAND + 1) - r.x; r.h = Math.min(H, rect.y + rect.h + BAND + 1) - r.y;
  if (r.w <= 0 || r.h <= 0) return { wins: [], rr: null };
  const d = distBand(sel, W, H, r), w = r.w, h = r.h;
  // 덩어리(가장자리 포함) 찾기
  const lab = new Int32Array(w * h), stack = [], boxes = [];
  for (let s = 0; s < d.length; s++) {
    if (d[s] === 255 || lab[s]) continue;
    const b = { x0: w, y0: h, x1: 0, y1: 0 }; lab[s] = boxes.length + 1; stack.push(s);
    while (stack.length) {
      const j = stack.pop(), x = j % w, y = (j - x) / w;
      if (x < b.x0) b.x0 = x; if (x > b.x1) b.x1 = x; if (y < b.y0) b.y0 = y; if (y > b.y1) b.y1 = y;
      for (const q of [x > 0 ? j - 1 : -1, x < w - 1 ? j + 1 : -1, y > 0 ? j - w : -1, y < h - 1 ? j + w : -1]) {
        if (q >= 0 && d[q] !== 255 && !lab[q]) { lab[q] = lab[s]; stack.push(q); }
      }
    }
    boxes.push(b);
  }
  if (!boxes.length) return { wins: [], rr: null };
  // 합쳐도 원래 크기 창(여백 포함)에 들어가는 덩어리끼리 합치기
  const fit = N - 2 * MIN_CTX;
  let merged = true;
  while (merged) {
    merged = false;
    for (let i = 0; i < boxes.length && !merged; i++) for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i], b = boxes[j];
      const u = { x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) };
      if (u.x1 - u.x0 + 1 <= fit && u.y1 - u.y0 + 1 <= fit) { boxes[i] = u; boxes.splice(j, 1); merged = true; break; }
    }
  }
  const wins = boxes.map(b => {
    const bx0 = b.x0 + r.x, by0 = b.y0 + r.y, bw = b.x1 - b.x0 + 1, bh = b.y1 - b.y0 + 1;
    const need = Math.max(bw, bh);
    const side = need <= fit ? N : need + 2 * MARGIN;
    const sw = Math.min(side, W), sh = Math.min(side, H);
    const cx = bx0 + bw / 2, cy = by0 + bh / 2;
    const x0 = Math.max(0, Math.min(W - sw, Math.round(cx - sw / 2))), y0 = Math.max(0, Math.min(H - sh, Math.round(cy - sh / 2)));
    return { x0, y0, w: sw, h: sh, hole: { x: bx0, y: by0, w: bw, h: bh }, native: sw === N && sh === N };
  });
  return { wins, rr: r, d };
}

// 창 하나를 LaMa 입력(512×512, RGB 0~1, 지울 곳 1)으로
export function prepWindow(buf, W, sel, win, plan) {
  const { x0, y0, w, h } = win, NN = N * N;
  const img = new Float32Array(3 * NN), mask = new Float32Array(NN);
  const r = plan.rr, d = plan.d;
  const holeAt = (x, y) => { // 창 안의 원래 좌표 → 지울 곳인지 (가장자리 포함)
    const lx = x - r.x, ly = y - r.y;
    return lx >= 0 && ly >= 0 && lx < r.w && ly < r.h && d[ly * r.w + lx] !== 255;
  };
  if (win.native) {
    for (let y = 0; y < N; y++) {
      let i = ((y + y0) * W + x0) * 4;
      for (let x = 0; x < N; x++, i += 4) {
        const p = y * N + x;
        img[p] = buf[i] / 255; img[NN + p] = buf[i + 1] / 255; img[2 * NN + p] = buf[i + 2] / 255;
        if (holeAt(x + x0, y + y0)) mask[p] = 1;
      }
    }
    return { img, mask };
  }
  // 줄이기: 출력 한 칸이 덮는 원래 픽셀들의 평균 (적분 영상). 지울 곳이 조금이라도 걸치면 지울 곳
  const fx = w / N, fy = h / N, W1 = w + 1;
  const S = [new Float64Array(W1 * (h + 1)), new Float64Array(W1 * (h + 1)), new Float64Array(W1 * (h + 1))], M = new Float64Array(W1 * (h + 1));
  for (let y = 0; y < h; y++) {
    let i = ((y + y0) * W + x0) * 4, a0 = 0, a1 = 0, a2 = 0, am = 0;
    for (let x = 0; x < w; x++, i += 4) {
      a0 += buf[i]; a1 += buf[i + 1]; a2 += buf[i + 2]; am += holeAt(x + x0, y + y0) ? 1 : 0;
      const q = (y + 1) * W1 + x + 1, u = y * W1 + x + 1;
      S[0][q] = S[0][u] + a0; S[1][q] = S[1][u] + a1; S[2][q] = S[2][u] + a2; M[q] = M[u] + am;
    }
  }
  const box = (A, xa, ya, xb, yb) => A[yb * W1 + xb] - A[ya * W1 + xb] - A[yb * W1 + xa] + A[ya * W1 + xa];
  for (let y = 0; y < N; y++) {
    const ya = Math.floor(y * fy), yb = Math.max(ya + 1, Math.min(h, Math.floor((y + 1) * fy)));
    for (let x = 0; x < N; x++) {
      const xa = Math.floor(x * fx), xb = Math.max(xa + 1, Math.min(w, Math.floor((x + 1) * fx)));
      const n = (xb - xa) * (yb - ya), p = y * N + x;
      img[p] = box(S[0], xa, ya, xb, yb) / n / 255; img[NN + p] = box(S[1], xa, ya, xb, yb) / n / 255; img[2 * NN + p] = box(S[2], xa, ya, xb, yb) / n / 255;
      if (box(M, xa, ya, xb, yb) > 0) mask[p] = 1;
    }
  }
  return { img, mask };
}

// LaMa 출력(512×512, RGB 0~255)을 칠한 곳에만 붙이기. 칠한 곳=그대로, 가장자리는 점점 원래 사진으로
export function compositeWindow(buf, W, win, out, plan) {
  const { x0, y0, w, h } = win, NN = N * N, r = plan.rr, d = plan.d;
  const hx0 = Math.max(x0, win.hole.x), hy0 = Math.max(y0, win.hole.y);
  const hx1 = Math.min(x0 + w, win.hole.x + win.hole.w), hy1 = Math.min(y0 + h, win.hole.y + win.hole.h);
  const fx = w / N, fy = h / N;
  let changed = 0;
  for (let y = hy0; y < hy1; y++) for (let x = hx0; x < hx1; x++) {
    const lx = x - r.x, ly = y - r.y;
    if (lx < 0 || ly < 0 || lx >= r.w || ly >= r.h) continue;
    const k = d[ly * r.w + lx]; if (k === 255) continue;
    const a = 1 - k / (BAND + 1);
    let v0, v1, v2;
    if (win.native) { const p = (y - y0) * N + (x - x0); v0 = out[p]; v1 = out[NN + p]; v2 = out[2 * NN + p]; }
    else {   // 이중선형으로 키우기
      const sx = Math.min(N - 1, Math.max(0, (x - x0 + 0.5) / fx - 0.5)), sy = Math.min(N - 1, Math.max(0, (y - y0 + 0.5) / fy - 0.5));
      const ix = Math.min(N - 2, Math.floor(sx)), iy = Math.min(N - 2, Math.floor(sy)), tx = sx - ix, ty = sy - iy;
      const p = iy * N + ix;
      const bl = c => { const o = c * NN + p; return (out[o] * (1 - tx) + out[o + 1] * tx) * (1 - ty) + (out[o + N] * (1 - tx) + out[o + N + 1] * tx) * ty; };
      v0 = bl(0); v1 = bl(1); v2 = bl(2);
    }
    const i = (y * W + x) * 4;
    buf[i] = buf[i] * (1 - a) + v0 * a; buf[i + 1] = buf[i + 1] * (1 - a) + v1 * a; buf[i + 2] = buf[i + 2] * (1 - a) + v2 * a;
    changed++;
  }
  return changed;
}
