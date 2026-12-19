import { healSpot, refineMask, estimateForeground, alphaLUT, composeInto, stampBrush, removeDust, changedSpots, setSpot, releaseCaches } from './imgproc.js';
import { stainCore, stainSpots } from './stain.js';
import { runIsnet, aiDevice } from './ai.js';

const $ = s => document.querySelector(s);
const ui = {};

/* ---------- 도구별 설정 (도구마다 따로 기억) ---------- */
const BG_TOOLS = ['rect', 'keep', 'erase', 'lassoErase', 'lassoKeep'];
const topOf = t => BG_TOOLS.includes(t) ? 'bg' : t;
const CFG_KEY = 'gpt.toolcfg.v1';
const CFG = (() => {
  const d = { dust: { size: 55, dust: 6, sens: 55, tex: true }, heal: { size: 23 }, stain: { size: 60, scale: 35, str: 100, mode: 'both', tex: true, sens: 50, floor: true }, keep: { size: 35, hard: 50, smart: false }, erase: { size: 35, hard: 50, smart: false }, lastBgSub: 'rect', lastTool: 'dust', split: false };
  try { const v = JSON.parse(localStorage.getItem(CFG_KEY) || 'null'); if (v) for (const k of Object.keys(d)) d[k] = typeof d[k] === 'object' ? { ...d[k], ...(v[k] || {}) } : (v[k] ?? d[k]); } catch { }
  return d;
})();
const saveCfg = () => { try { localStorage.setItem(CFG_KEY, JSON.stringify(CFG)); } catch { } };
// 슬라이더 값(1~100) ↔ 실제 반지름(사진 px). 사진 짧은 변의 0.3%~21%
const rOf = v => Math.max(1, Math.min(E.W, E.H) * 0.003 * Math.exp(v / 100 * Math.log(70)));
const vOf = r => Math.max(1, Math.min(100, Math.round(100 * Math.log(r / (Math.min(E.W, E.H) * 0.003)) / Math.log(70))));
const SUB_HELP = {
  rect: '사진 위에 <b>건프라만 감싸게 사각형</b>을 그리면 그 안에서 AI가 피사체를 찾아요. <b>Shift</b>를 누른 채 그리면 영역이 추가돼요.',
  keep: '칠한 곳이 <b>남아요</b>. AI가 놓친 부분(빔 사벨, 안테나 등)을 칠해서 살려요.',
  erase: '칠한 곳이 <b>배경</b>이 돼요. 함께 잡힌 박스 그림 같은 걸 지워요.',
  lassoErase: '테두리를 그리면 <b>안쪽이 한 번에 배경</b>이 돼요. 넓은 박스 그림을 지울 때 편해요.',
  lassoKeep: '테두리를 그리면 <b>안쪽을 한 번에 남겨요</b>.',
};
let E = null;      // 편집 상태
let done = null;   // openEditor의 resolve

export function openEditor(opts) {
  return new Promise(resolve => { done = resolve; start(opts, opts.url, false).catch(err => { opts.toast('사진을 열지 못했어요: ' + err.message, 4000); close(null); }); });
}

function close(result) {
  $('#editor').hidden = true;
  clearTimeout(fgTimer);
  if (E?.review) { E.review.beforeCv.width = 1; E.review = null; }
  $('#editor').classList.remove('reviewing'); $('#dustReview').hidden = true;
  if (E) { E.buf = E.src = E.mask = E.fg = E.subj = null; E.base.width = E.out.width = 1; if (E.cmp) E.cmp.width = 1; }
  releaseCaches();
  E = null;
  const d = done; done = null;
  if (d) d(result);
}

async function start(opts, url, fromOrig) {
  Object.assign(ui, opts);
  $('#editor').hidden = false;
  $('#edName').textContent = opts.item.name;
  const nv = opts.nav;
  $('#edNavPos').hidden = !nv; if (nv) $('#edNavPos').textContent = `${nv.label} ${nv.i + 1} / ${nv.n}`;
  $('#edPrev').hidden = !nv || nv.i <= 0; $('#edNext').hidden = !nv || nv.i >= nv.n - 1;
  if (nv) { $('#edPrev').title = `이전 사진: ${nv.prevName || ''} (PageUp) — 보정한 내용은 적용하고 넘어가요`; $('#edNext').title = `다음 사진: ${nv.nextName || ''} (PageDown) — 보정한 내용은 적용하고 넘어가요`; }
  $('#edFromOrig').hidden = !(opts.hasEdit && !fromOrig);
  $('#edState').textContent = opts.hasEdit && !fromOrig ? '이전에 보정한 상태에서 이어서 해요' : '';
  busy('사진 불러오는 중…');
  const blob = await (await fetch(url)).blob();
  const bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' });
  const W = bmp.width, H = bmp.height;
  const base = document.createElement('canvas'); base.width = W; base.height = H;
  const bctx = base.getContext('2d', { willReadFrequently: true });
  bctx.drawImage(bmp, 0, 0); bmp.close();
  const id = bctx.getImageData(0, 0, W, H);
  const out = document.createElement('canvas'); out.width = W; out.height = H;
  const octx = out.getContext('2d');
  octx.putImageData(id, 0, 0);
  const prevBg = E?.lastBg;
  E = {
    W, H, base, bctx, out, octx, buf: id.data, src: new Uint8ClampedArray(id.data), cmp: null,
    mask: null, fg: null, fgDirty: false, bg: 'none', lastBg: prevBg || localStorage.getItem('gpt.lastBg') || 'black',
    lut: alphaLUT(+$('#edgeSoft').value, +$('#edgeShift').value), showMask: false,
    tool: 'heal', view: { s: 1, tx: 0, ty: 0 }, undo: [], redo: [], active: null, lastR: Math.max(6, Math.round(Math.min(W, H) * 0.008)),
    dirty: fromOrig, fromOrig, geom: null, ptr: null, op: null, compare: false, space: false, split: !!CFG.split,
  };
  $('#edSplit').classList.toggle('on', E.split);
  E.lastR = rOf(CFG.heal.size);
  setTool(CFG.lastTool === 'crop' ? 'dust' : (CFG.lastTool || 'dust')); setBg('none', true);
  $('#showMask').checked = false;
  resize(); fit(); unbusy(); updateButtons();
}

/* ---------- 화면 ---------- */
const cv = $('#edCanvas'), stage = $('#edStage');
const vctx = cv.getContext('2d');
let raf = 0;
function requestDraw() { if (!raf) raf = requestAnimationFrame(draw); }
function resize() {
  const r = stage.getBoundingClientRect(), dpr = devicePixelRatio || 1;
  cv.width = Math.max(1, Math.round(r.width * dpr)); cv.height = Math.max(1, Math.round(r.height * dpr));
  requestDraw();
}
new ResizeObserver(() => { if (E) resize(); }).observe(stage);
// 그림이 보이는 칸: 평소엔 전체, 먼지 검토 중엔 왼쪽/오른쪽 절반(위 안내줄 아래)
function panel() {
  const r = stage.getBoundingClientRect();
  if (!E?.review && !E?.split) return { w: r.width, h: r.height, top: 0 };
  const top = E.review ? $('#dustReview').offsetHeight + 12 : 40;
  return { w: r.width / 2, h: Math.max(50, r.height - top), top };
}
function fit() {
  const p = panel();
  const s = Math.min(p.w / E.W, p.h / E.H) * 0.96;
  E.view = { s, tx: (p.w - E.W * s) / 2, ty: p.top + (p.h - E.H * s) / 2 };
  requestDraw();
}
function zoomCenter(ns) { if (!E) return; const p = panel(); zoomAt(p.w / 2, p.top + p.h / 2, ns); }
function zoomAt(mx, my, ns) {
  const pn = panel(), v = E.view, fitS = Math.min(pn.w / E.W, pn.h / E.H);
  ns = Math.max(fitS * 0.3, Math.min(16, ns));
  v.tx = mx - (mx - v.tx) * ns / v.s; v.ty = my - (my - v.ty) * ns / v.s; v.s = ns;
  requestDraw();
}
function toImg(e) {
  const r = cv.getBoundingClientRect();
  const rx = e.clientX - r.left, my = e.clientY - r.top;
  const mx = (E.review || E.split) && rx > r.width / 2 ? rx - r.width / 2 : rx;
  return { x: (mx - E.view.tx) / E.view.s, y: (my - E.view.ty) / E.view.s, mx, my, rx };
}
function brushR(tool = E.tool) {
  const v = tool === 'dust' ? CFG.dust.size : tool === 'stain' ? CFG.stain.size : (CFG[tool]?.size ?? 35);
  return rOf(v);
}

// 확대 비율 글자: 바뀔 때만 써서 그릴 때마다 화면 갱신이 생기지 않게
let zoomEl = null, zoomLast = '';
function zoomText(t) { if (t === zoomLast) return; zoomLast = t; (zoomEl ||= $('#edZoomPct')).textContent = t; }
function draw() {
  raf = 0;
  if (!E) return;
  const dpr = devicePixelRatio || 1, v = E.view;
  vctx.setTransform(1, 0, 0, 1, 0, 0);
  vctx.clearRect(0, 0, cv.width, cv.height);
  if (E.review) { drawReview(dpr, v); return; }
  if (E.split) {
    const half = cv.width / 2;
    vctx.save(); vctx.beginPath(); vctx.rect(0, 0, half, cv.height); vctx.clip(); drawOrig(dpr, v); vctx.restore();
    vctx.save(); vctx.beginPath(); vctx.rect(half, 0, cv.width - half, cv.height); vctx.clip(); drawMain(dpr, v, half); vctx.restore();
    vctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawLabels(['보정 전', '#5b6270'], ['보정 중', '#0f766e'], 6);
    return;
  }
  drawMain(dpr, v, 0);
}
// 나란히 보기 왼쪽: 보정 전 사진 (확대·이동은 오른쪽과 같이)
function drawOrig(dpr, v) {
  vctx.setTransform(dpr * v.s, 0, 0, dpr * v.s, dpr * v.tx, dpr * v.ty);
  vctx.imageSmoothingEnabled = v.s < 2; vctx.imageSmoothingQuality = 'high';
  vctx.fillStyle = '#fff'; vctx.fillRect(0, 0, E.W, E.H);
  vctx.drawImage(cmpCanvas(), 0, 0);
  const rg = ringFor(); if (rg) pointerRing(E.ptr.x, E.ptr.y, rg.r, rg.color, 1 / v.s);
}
// 가운데 구분선 + 왼쪽/오른쪽 이름표 (화면 좌표)
function drawLabels(L, R, top) {
  const W = cv.width / (devicePixelRatio || 1);
  vctx.fillStyle = '#d0d4da'; vctx.fillRect(W / 2 - 1.5, 0, 3, cv.height);
  vctx.font = '700 14px Pretendard, "Malgun Gothic", sans-serif'; vctx.textBaseline = 'middle';
  [[L, 0], [R, W / 2]].forEach(([[t, c], x]) => {
    const tw = vctx.measureText(t).width + 20;
    vctx.fillStyle = 'rgba(255,255,255,.94)'; vctx.strokeStyle = c; vctx.lineWidth = 1.5;
    vctx.beginPath(); vctx.roundRect(x + 10, top + 4, tw, 28, 6); vctx.fill(); vctx.stroke();
    vctx.fillStyle = c; vctx.fillText(t, x + 20, top + 18);
  });
}
// 지금 도구의 마우스 원 (크기·색)
function ringFor() {
  const op = E.op;
  if (!E.ptr || E.space || (op && op.kind !== 'dust' && op.kind !== 'stroke')) return null;
  const t = E.tool;
  const r = t === 'heal' ? E.lastR : (t === 'dust' || t === 'stain' || t === 'keep' || t === 'erase') ? brushR() : 0;
  if (!r) return null;
  return { r, color: t === 'keep' ? '#2ecc71' : t === 'erase' ? '#ff5a5a' : t === 'dust' ? '#ffc83c' : t === 'stain' ? '#5ab4ff' : '#ffffff' };
}
function drawMain(dpr, v, ox) {
  vctx.setTransform(dpr * v.s, 0, 0, dpr * v.s, ox + dpr * v.tx, dpr * v.ty);
  vctx.imageSmoothingEnabled = v.s < 2; vctx.imageSmoothingQuality = 'high';
  vctx.shadowColor = 'rgba(0,0,0,.18)'; vctx.shadowBlur = 12 / v.s;
  const cropMode = E.tool === 'crop' && E.geom && !E.compare;
  if (cropMode) { vctx.save(); vctx.translate(E.W / 2, E.H / 2); vctx.rotate(geomAngle()); vctx.translate(-E.W / 2, -E.H / 2); }
  vctx.fillStyle = '#fff'; vctx.fillRect(0, 0, E.W, E.H);
  vctx.shadowBlur = 0; vctx.shadowColor = 'transparent';
  vctx.drawImage(E.compare ? cmpCanvas() : E.out, 0, 0);
  if (cropMode) vctx.restore();
  const lw = 1 / v.s;
  if (cropMode) { drawCropOverlay(lw); zoomText(Math.round(v.s * 100) + '%'); return; }
  const circle = (x, y, r, dash, color = '#fff') => {
    vctx.setLineDash(dash ? [5 * lw, 4 * lw] : []);
    vctx.lineWidth = 3 * lw; vctx.strokeStyle = 'rgba(0,0,0,.55)'; vctx.beginPath(); vctx.arc(x, y, r, 0, Math.PI * 2); vctx.stroke();
    vctx.lineWidth = 1.5 * lw; vctx.strokeStyle = color; vctx.beginPath(); vctx.arc(x, y, r, 0, Math.PI * 2); vctx.stroke();
    vctx.setLineDash([]);
  };
  if (!E.compare) {
    const a = E.active;
    if (a && a.off) {
      const sx = a.cx + a.off.dx, sy = a.cy + a.off.dy;
      vctx.lineWidth = 1.5 * lw; vctx.strokeStyle = 'rgba(255,255,255,.85)';
      const ang = Math.atan2(sy - a.cy, sx - a.cx);
      vctx.beginPath(); vctx.moveTo(a.cx + Math.cos(ang) * a.r, a.cy + Math.sin(ang) * a.r); vctx.lineTo(sx - Math.cos(ang) * a.r, sy - Math.sin(ang) * a.r); vctx.stroke();
      circle(a.cx, a.cy, a.r, false);
      circle(sx, sy, a.r, true, '#ffd27a');
      // 끌어 옮기는 손잡이 (가운데)
      const hr = Math.max(a.r * 0.35, 9 * lw);
      vctx.fillStyle = 'rgba(255,210,122,.28)'; vctx.beginPath(); vctx.arc(sx, sy, hr, 0, Math.PI * 2); vctx.fill();
      vctx.lineWidth = 1.5 * lw; vctx.strokeStyle = '#ffd27a'; vctx.stroke();
      vctx.beginPath(); vctx.moveTo(sx - hr * 0.6, sy); vctx.lineTo(sx + hr * 0.6, sy); vctx.moveTo(sx, sy - hr * 0.6); vctx.lineTo(sx, sy + hr * 0.6); vctx.stroke();
    }
    const op = E.op;
    if (op?.kind === 'spot') circle(op.cx, op.cy, Math.max(2, op.r || E.lastR), false, op.r ? '#fff' : '#bcd3ff');
    if (op?.kind === 'rect' && op.w) {
      vctx.setLineDash([6 * lw, 4 * lw]); vctx.lineWidth = 2 * lw; vctx.strokeStyle = '#2f6fde';
      vctx.fillStyle = 'rgba(47,111,222,.10)'; vctx.fillRect(op.x, op.y, op.w, op.h); vctx.strokeRect(op.x, op.y, op.w, op.h); vctx.setLineDash([]);
    }
    if (op?.kind === 'lasso' && op.pts.length >= 4) {
      vctx.beginPath(); vctx.moveTo(op.pts[0], op.pts[1]);
      for (let k = 2; k < op.pts.length; k += 2) vctx.lineTo(op.pts[k], op.pts[k + 1]);
      vctx.closePath();
      vctx.fillStyle = E.tool === 'lassoKeep' ? 'rgba(40,180,100,.18)' : 'rgba(230,60,60,.18)'; vctx.fill();
      vctx.setLineDash([6 * lw, 4 * lw]); vctx.lineWidth = 2 * lw; vctx.strokeStyle = E.tool === 'lassoKeep' ? '#1f9d63' : '#d64545'; vctx.stroke(); vctx.setLineDash([]);
    }
    if (op?.kind === 'dust' && op.pts.length >= 2) {
      vctx.lineCap = vctx.lineJoin = 'round'; vctx.lineWidth = brushR() * 2; vctx.strokeStyle = E.tool === 'stain' ? 'rgba(60,150,230,.35)' : 'rgba(255,200,60,.35)';
      vctx.beginPath(); vctx.moveTo(op.pts[0], op.pts[1]); for (let k = 2; k < op.pts.length; k += 2) vctx.lineTo(op.pts[k], op.pts[k + 1]);
      if (op.pts.length === 2) vctx.lineTo(op.pts[0] + 0.01, op.pts[1]);
      vctx.stroke(); vctx.lineCap = vctx.lineJoin = 'butt';
    }
    const rg = ringFor(); if (rg) pointerRing(E.ptr.x, E.ptr.y, rg.r, rg.color, lw);
  }
  zoomText(Math.round(v.s * 100) + '%' + (aiDevice() ? ` · AI: ${aiDevice()}` : ''));
}
const spotR = (sp, cur, lw) => Math.max(sp.r * 2.2 + 5, (cur ? 16 : 9) * lw);
// 얼룩은 크기에 맞춘 타원, 먼지는 원
const spotRR = (sp, cur, lw) => sp.rx ? [Math.max(sp.rx, (cur ? 16 : 9) * lw), Math.max(sp.ry, (cur ? 16 : 9) * lw)] : [spotR(sp, cur, lw), spotR(sp, cur, lw)];
// 먼지 검토: 왼쪽 기존 / 오른쪽 수정본, 지운 곳에 빨간 원
function drawReview(dpr, v) {
  const R = E.review, half = cv.width / 2, lw = 1 / v.s;
  for (let i = 0; i < 2; i++) {
    vctx.save();
    vctx.beginPath(); vctx.rect(i * half, 0, half, cv.height); vctx.clip();
    vctx.setTransform(dpr * v.s, 0, 0, dpr * v.s, i * half + dpr * v.tx, dpr * v.ty);
    vctx.imageSmoothingEnabled = v.s < 2; vctx.imageSmoothingQuality = 'high';
    vctx.fillStyle = '#fff'; vctx.fillRect(0, 0, E.W, E.H);
    vctx.drawImage(i ? E.out : R.beforeCv, 0, 0);
    if (R.marks) {
      for (let k = 0; k < R.spots.length; k++) {
        const sp = R.spots[k], cur = k === R.idx;
        const [ra, rb2] = spotRR(sp, cur, lw);
        vctx.beginPath(); vctx.ellipse(sp.x, sp.y, ra, rb2, 0, 0, Math.PI * 2);
        vctx.lineWidth = (cur ? 6 : 4) * lw; vctx.strokeStyle = cur ? 'rgba(255,255,255,.9)' : 'rgba(0,0,0,.55)'; vctx.setLineDash([]); vctx.stroke();
        if (sp.keep) vctx.setLineDash([4 * lw, 3 * lw]);
        vctx.lineWidth = (cur ? 3 : 2) * lw; vctx.strokeStyle = sp.keep ? '#22d36b' : '#ff2d2d'; vctx.stroke();
      }
      vctx.setLineDash([]);
    }
    const op = E.op;
    if (op?.kind === 'rvRect' && op.w) {
      const c = op.add ? '#ff2d2d' : '#22d36b';
      vctx.fillStyle = op.add ? 'rgba(255,45,45,.12)' : 'rgba(34,211,107,.14)'; vctx.fillRect(op.x, op.y, op.w, op.h);
      vctx.setLineDash([6 * lw, 4 * lw]); vctx.lineWidth = 2.5 * lw; vctx.strokeStyle = c; vctx.strokeRect(op.x, op.y, op.w, op.h); vctx.setLineDash([]);
    }
    vctx.restore();
  }
  // 가운데 구분선과 이름표
  vctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  drawLabels(['기존 (지우기 전)', '#5b6270'], ['수정본 (지운 뒤)', '#0f766e'], panel().top);
  zoomText(Math.round(v.s * 100) + '%');
}
// 마우스 위치에 크게 보이는 원 (어두운/밝은 사진 모두에서 보이도록 검정+흰색 이중선)
function pointerRing(x, y, r, color, lw) {
  const real = r;
  r = Math.max(r, 14 * lw); // 화면에서 최소 지름 28px
  if (real < r) { vctx.setLineDash([3 * lw, 3 * lw]); vctx.lineWidth = 1.5 * lw; vctx.strokeStyle = color; vctx.beginPath(); vctx.arc(x, y, Math.max(real, 2 * lw), 0, Math.PI * 2); vctx.stroke(); vctx.setLineDash([]); }
  vctx.lineWidth = 4 * lw; vctx.strokeStyle = 'rgba(0,0,0,.75)'; vctx.beginPath(); vctx.arc(x, y, r, 0, Math.PI * 2); vctx.stroke();
  vctx.lineWidth = 2 * lw; vctx.strokeStyle = color; vctx.beginPath(); vctx.arc(x, y, r, 0, Math.PI * 2); vctx.stroke();
  vctx.fillStyle = 'rgba(0,0,0,.75)'; vctx.beginPath(); vctx.arc(x, y, 3 * lw, 0, Math.PI * 2); vctx.fill();
  vctx.fillStyle = color; vctx.beginPath(); vctx.arc(x, y, 1.8 * lw, 0, Math.PI * 2); vctx.fill();
}
function cursorFor() { if (E.review) return E.space ? 'grab' : 'crosshair'; return E.space || E.tool === 'pan' ? 'grab' : ['heal', 'dust', 'stain', 'keep', 'erase'].includes(E.tool) ? 'none' : 'crosshair'; }
function cmpCanvas() {
  if (!E.cmp) { E.cmp = document.createElement('canvas'); E.cmp.width = E.W; E.cmp.height = E.H; E.cmp.getContext('2d').putImageData(new ImageData(E.src, E.W, E.H), 0, 0); }
  return E.cmp;
}

/* ---------- 합성 ---------- */
function composeRect(x0, y0, x1, y1) {
  x0 = Math.max(0, Math.floor(x0)); y0 = Math.max(0, Math.floor(y0)); x1 = Math.min(E.W, Math.ceil(x1)); y1 = Math.min(E.H, Math.ceil(y1));
  if (x1 <= x0 || y1 <= y0) return;
  const BAND = 256;
  for (let y = y0; y < y1; y += BAND) {
    const ye = Math.min(y1, y + BAND), w = x1 - x0;
    const id = E.octx.createImageData(w, ye - y);
    composeInto(id.data, w, E.buf, E.mask, E.fg, E.W, x0, y, x1, ye, E.lut, E.bg, E.showMask);
    E.octx.putImageData(id, x0, y);
  }
}
function composeAll() { composeRect(0, 0, E.W, E.H); requestDraw(); }
function updateBase(r) { E.bctx.putImageData(new ImageData(E.buf, E.W, E.H), 0, 0, r.x, r.y, r.w, r.h); }
let fgTimer = 0;
function scheduleFG(delay = 250) {
  E.fgDirty = true; clearTimeout(fgTimer);
  fgTimer = setTimeout(() => { if (!E) return; computeFG(); composeAll(); }, delay);
}
function computeFG() {
  if (!E.mask) return;
  E.fg = estimateForeground(E.buf, E.mask, E.W, E.H, E.fg, Math.max(6, Math.round(Math.min(E.W, E.H) / 220)));
  E.fgDirty = false;
}
function invalidateFG(r) {
  if (!E.fg) return;
  for (let y = r.y; y < r.y + r.h; y++) for (let x = r.x; x < r.x + r.w; x++) E.fg[(y * E.W + x) * 4 + 3] = 0;
}

/* ---------- 실행 취소 ---------- */
function getRegion(arr, ch, r) {
  const out = new (arr.constructor)(r.w * r.h * ch);
  for (let y = 0; y < r.h; y++) out.set(arr.subarray(((r.y + y) * E.W + r.x) * ch, ((r.y + y) * E.W + r.x + r.w) * ch), y * r.w * ch);
  return out;
}
function setRegion(arr, ch, r, data) {
  for (let y = 0; y < r.h; y++) arr.set(data.subarray(y * r.w * ch, (y + 1) * r.w * ch), ((r.y + y) * E.W + r.x) * ch);
}
function pushUndo(en) { E.undo.push(en); if (E.undo.length > 40) E.undo.shift(); E.redo = []; E.dirty = true; updateButtons(); }
function swapEntry(en) {
  if (en.kind === 'pix') {
    const cur = getRegion(E.buf, 4, en.r); setRegion(E.buf, 4, en.r, en.data); en.data = cur;
    updateBase(en.r); if (E.mask) invalidateFG(en.r); composeRect(en.r.x, en.r.y, en.r.x + en.r.w, en.r.y + en.r.h);
    if (E.mask) scheduleFG();
  } else if (en.kind === 'mask') {
    const cur = getRegion(E.mask, 1, en.r); setRegion(E.mask, 1, en.r, en.data); en.data = cur;
    invalidateFG(en.r); composeRect(en.r.x, en.r.y, en.r.x + en.r.w, en.r.y + en.r.h); scheduleFG();
  } else if (en.kind === 'geom') {
    const cur = { W: E.W, H: E.H, buf: E.buf, src: E.src, mask: E.mask };
    setImage(en.state); en.state = cur;
  } else if (en.kind === 'maskAll') {
    const cur = E.mask, curBg = E.bg;
    E.mask = en.data; en.data = cur;
    setBg(en.bg, true); en.bg = curBg;
    E.fg = null; if (E.mask) computeFG(); composeAll();
  }
  requestDraw();
}
function undo() { const en = E.undo.pop(); if (!en) return; E.active = null; swapEntry(en); E.redo.push(en); updateButtons(); }
function redo() { const en = E.redo.pop(); if (!en) return; E.active = null; swapEntry(en); E.undo.push(en); updateButtons(); }
function updateButtons() {
  if (!E) return;
  $('#edUndo').disabled = !E.undo.length; $('#edRedo').disabled = !E.redo.length;
  $('#edApply').disabled = !E.dirty;
}

/* ---------- 먼지 제거 ---------- */
function spotRect(cx, cy, r) {
  const R = Math.ceil(r) + 2;
  const x0 = Math.max(0, Math.floor(cx - R)), y0 = Math.max(0, Math.floor(cy - R));
  const x1 = Math.min(E.W, Math.ceil(cx + R) + 1), y1 = Math.min(E.H, Math.ceil(cy + R) + 1);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}
function applyHeal(cx, cy, r, off) {
  const rect = spotRect(cx, cy, r);
  if (rect.w < 3 || rect.h < 3) return null;
  const before = getRegion(E.buf, 4, rect);
  const res = healSpot(E.buf, E.W, E.H, cx, cy, r, off);
  if (!res) { setRegion(E.buf, 4, rect, before); return null; }
  updateBase(rect);
  if (E.mask) { invalidateFG(rect); scheduleFG(); }
  composeRect(rect.x, rect.y, rect.x + rect.w, rect.y + rect.h);
  return { rect, before, off: res.off };
}
function newSpot(cx, cy, r) {
  const res = applyHeal(cx, cy, r, null);
  if (!res) { ui.toast(cx < 0 || cy < 0 || cx >= E.W || cy >= E.H ? '사진 바깥을 눌렀어요. 사진 위에서 지워 주세요' : '여기서는 지울 수 없어요'); return; }
  const en = { kind: 'pix', r: res.rect, data: res.before };
  pushUndo(en);
  E.active = { cx, cy, r, off: res.off, entry: en };
  requestDraw();
}
function moveActiveSource(nx, ny) {
  const a = E.active; if (!a) return;
  const dx = Math.round(nx - a.cx), dy = Math.round(ny - a.cy);
  // 이 점이 마지막 작업일 때만 다시 계산
  if (E.undo[E.undo.length - 1] !== a.entry) return;
  setRegion(E.buf, 4, a.entry.r, a.entry.data);
  const res = healSpot(E.buf, E.W, E.H, a.cx, a.cy, a.r, { dx, dy });
  updateBase(a.entry.r);
  if (E.mask) { invalidateFG(a.entry.r); scheduleFG(); }
  composeRect(a.entry.r.x, a.entry.r.y, a.entry.r.x + a.entry.r.w, a.entry.r.y + a.entry.r.h);
  a.off = res ? res.off : a.off;
  requestDraw();
}

/* ---------- 배경 ---------- */
function setBg(mode, silent) {
  E.bg = mode;
  if (mode !== 'none') { E.lastBg = mode; try { localStorage.setItem('gpt.lastBg', mode); } catch { } }
  document.querySelectorAll('#bgSeg button').forEach(b => b.classList.toggle('on', b.dataset.bg === mode));
  if (!silent) {
    if (mode !== 'none' && !E.mask) { ui.toast('먼저 "AI로 피사체 찾기"를 누르거나 브러시로 남길 부분을 칠해 주세요', 3500); }
    E.dirty = true; updateButtons();
    if (E.mask && E.fgDirty) computeFG();
    composeAll();
  }
}
function ensureMask(fill) {
  if (E.mask) return;
  pushUndo({ kind: 'maskAll', data: null, bg: E.bg });
  E.mask = new Uint8Array(E.W * E.H).fill(fill);
  E.fg = null;
  if (!fill) ui.toast('칠한 부분만 남고 나머지는 배경이 돼요. 보통은 "AI로 피사체 찾기" 후 다듬는 게 빨라요', 4500);
  if (E.bg === 'none') setBg(E.lastBg, true);
  composeAll();
}
async function runAI(rect, add) {
  let region = { x: 0, y: 0, w: E.W, h: E.H };
  if (rect) {
    const px = Math.round(rect.w * 0.03), py = Math.round(rect.h * 0.03);
    const x0 = Math.max(0, Math.round(rect.x - px)), y0 = Math.max(0, Math.round(rect.y - py));
    const x1 = Math.min(E.W, Math.round(rect.x + rect.w + px)), y1 = Math.min(E.H, Math.round(rect.y + rect.h + py));
    region = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    if (region.w < 16 || region.h < 16) return;
  }
  try {
    busy('AI 준비 중…');
    const prob = await runIsnet(E.base, region, { ...ui, busy });
    busy('경계 다듬는 중…');
    await new Promise(r => setTimeout(r, 20));
    const s = Math.max(region.w, region.h) / 1024;
    const lw = s > 1 ? Math.max(8, Math.round(region.w / s)) : region.w, lh = s > 1 ? Math.max(8, Math.round(region.h / s)) : region.h;
    const lc = new OffscreenCanvas(lw, lh), lx = lc.getContext('2d', { willReadFrequently: true });
    lx.imageSmoothingQuality = 'high';
    lx.drawImage(E.base, region.x, region.y, region.w, region.h, 0, 0, lw, lh);
    const low = lx.getImageData(0, 0, lw, lh).data;
    const refined = refineMask(E.buf, E.W, E.H, region, prob, 1024, 1024, low, lw, lh, { r: 3, eps: 2e-3 });
    const prev = E.mask ? E.mask.slice() : null;
    pushUndo({ kind: 'maskAll', data: prev, bg: E.bg });
    const m = (add && E.mask) ? E.mask : new Uint8Array(E.W * E.H);
    for (let y = 0; y < region.h; y++) {
      const o = (y + region.y) * E.W + region.x, ro = y * region.w;
      if (add && E.mask) { for (let x = 0; x < region.w; x++) { const v = refined[ro + x]; if (v > m[o + x]) m[o + x] = v; } }
      else m.set(refined.subarray(ro, ro + region.w), o);
    }
    E.mask = m;
    if (E.bg === 'none') setBg(E.lastBg, true);
    busy('가장자리 색 정리 중…');
    await new Promise(r => setTimeout(r, 20));
    computeFG(); composeAll();
    ui.toast(rect ? '사각형 안에서 피사체를 찾았어요. 남은 부분은 브러시로 다듬어 보세요' : '피사체를 찾았어요. 박스 그림 등이 함께 잡혔다면 사각형으로 범위를 좁혀 보세요', 4000);
  } catch (e) {
    if (e.message !== 'cancel') { console.error(e); ui.toast('AI 처리 실패: ' + e.message, 6000); }
  } finally { unbusy(); }
}

/* ---------- 브러시 ---------- */
function dab(p) {
  const c = CFG[E.tool] || CFG.keep;
  const r = stampBrush(E.mask, E.W, E.H, p.x, p.y, brushR(), c.hard / 100, E.tool === 'keep', E.buf, c.smart);
  if (r.w <= 0 || r.h <= 0) return;
  const st = E.op;
  st.bx0 = Math.min(st.bx0, r.x); st.by0 = Math.min(st.by0, r.y); st.bx1 = Math.max(st.bx1, r.x + r.w); st.by1 = Math.max(st.by1, r.y + r.h);
  invalidateFG(r);
  composeRect(r.x, r.y, r.x + r.w, r.y + r.h);
}

// 올가미 안쪽을 한 번에 지우기/남기기 (테두리는 부드럽게)
function applyLasso(pts, keep) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let k = 0; k < pts.length; k += 2) { x0 = Math.min(x0, pts[k]); x1 = Math.max(x1, pts[k]); y0 = Math.min(y0, pts[k + 1]); y1 = Math.max(y1, pts[k + 1]); }
  x0 = Math.max(0, Math.floor(x0) - 1); y0 = Math.max(0, Math.floor(y0) - 1);
  x1 = Math.min(E.W, Math.ceil(x1) + 1); y1 = Math.min(E.H, Math.ceil(y1) + 1);
  const w = x1 - x0, h = y1 - y0;
  if (w < 2 || h < 2) return;
  ensureMask(keep ? 0 : 255);
  const c = new OffscreenCanvas(w, h), x = c.getContext('2d', { willReadFrequently: true });
  x.fillStyle = '#fff'; x.beginPath(); x.moveTo(pts[0] - x0, pts[1] - y0);
  for (let k = 2; k < pts.length; k += 2) x.lineTo(pts[k] - x0, pts[k + 1] - y0);
  x.closePath(); x.fill();
  const a = x.getImageData(0, 0, w, h).data;
  const r = { x: x0, y: y0, w, h };
  pushUndo({ kind: 'mask', r, data: getRegion(E.mask, 1, r) });
  for (let yy = 0; yy < h; yy++) for (let xx = 0; xx < w; xx++) {
    const v = a[(yy * w + xx) * 4 + 3]; if (!v) continue;
    const i = (yy + y0) * E.W + xx + x0;
    if (keep) { if (v > E.mask[i]) E.mask[i] = v; } else { const q = 255 - v; if (q < E.mask[i]) E.mask[i] = q; }
  }
  invalidateFG(r); composeRect(x0, y0, x1, y1); scheduleFG(); requestDraw();
}

/* ---------- 먼지 자동 제거 ---------- */
function dustDab(p) {
  const r = stampBrush(E.op.sel, E.W, E.H, p.x, p.y, brushR(E.op.tool), 1, true, E.buf, false);
  const op = E.op;
  op.bx0 = Math.min(op.bx0, r.x); op.by0 = Math.min(op.by0, r.y); op.bx1 = Math.max(op.bx1, r.x + r.w); op.by1 = Math.max(op.by1, r.y + r.h);
}
// 얼룩 크기 슬라이더(1~100) → 사진 px (짧은 변의 0.6%~8.5%)
const stainS = v => Math.round(Math.min(E.W, E.H) * (0.005 + v / 100 * 0.08));
async function runStain(sel, rect) {
  const S = stainS(CFG.stain.scale);
  const big = (rect.w + 4 * S) * (rect.h + 4 * S) > 1.5e6;
  if (big) { busy('얼룩 펴는 중…'); await new Promise(res => setTimeout(res, 30)); }
  const pad = 2 * S + 4, rr = { x: Math.max(0, rect.x - pad), y: Math.max(0, rect.y - pad) };   // stainCore가 다루는 범위와 같게
  rr.w = Math.min(E.W, rect.x + rect.w + pad) - rr.x; rr.h = Math.min(E.H, rect.y + rect.h + pad) - rr.y;
  const before = getRegion(E.buf, 4, rr);
  let n = 0;
  try { n = stainCore(E.buf, E.W, E.H, { rect, sel, S, strength: CFG.stain.str / 100, mode: CFG.stain.mode, texMatch: CFG.stain.tex }).changed; }
  catch (e) { setRegion(E.buf, 4, rr, before); ui.toast('얼룩을 펴다가 문제가 생겼어요: ' + e.message, 4000); n = 0; }
  finally { if (big) unbusy(); }
  if (!n) { setRegion(E.buf, 4, rr, before); ui.toast('여기는 바꿀 얼룩이 없어요. 얼룩 크기를 키우거나 지울 얼룩 종류를 바꿔 보세요', 3500); return; }
  pushUndo({ kind: 'pix', r: rr, data: before });
  E.active = null;
  updateBase(rr); if (E.mask) { invalidateFG(rr); scheduleFG(); }
  composeRect(rr.x, rr.y, rr.x + rr.w, rr.y + rr.h); requestDraw();
  ui.toast('얼룩을 폈어요. 덜 지워졌으면 한 번 더 칠하세요 (되돌리기 Ctrl+Z)', 2500);
}
async function runDust(sel, rect, review = false) {
  const r = CFG.dust.dust, sens = CFG.dust.sens, tex = CFG.dust.tex;
  const big = rect.w * rect.h > 2.5e6;
  if (big) { busy('먼지 찾는 중…'); await new Promise(res => setTimeout(res, 30)); }
  const rr = { x: rect.x, y: rect.y, w: rect.w, h: rect.h };
  let beforeCv = null;
  if (review) { beforeCv = document.createElement('canvas'); beforeCv.width = E.W; beforeCv.height = E.H; beforeCv.getContext('2d').drawImage(E.out, 0, 0); }
  const before = getRegion(E.buf, 4, rr);
  const n = removeDust(E.buf, E.W, E.H, sel, rr, r, sens, tex);
  if (big) unbusy();
  if (!n) { setRegion(E.buf, 4, rr, before); ui.toast('지울 먼지를 못 찾았어요. 민감도를 올리거나 먼지 크기를 키워 보세요', 3500); return; }
  if (review) {
    updateBase(rr); if (E.mask) { invalidateFG(rr); scheduleFG(); }
    composeRect(rr.x, rr.y, rr.x + rr.w, rr.y + rr.h);
    const spots = changedSpots(E.buf, E.W, before, rr);
    // 위에서 아래로, 같은 줄은 왼쪽부터
    const band = Math.max(40, E.H / 12);
    spots.sort((a, b) => Math.floor(a.y / band) - Math.floor(b.y / band) || a.x - b.x);
    startReview({ rr, before, beforeCv, spots, n });
    return;
  }
  pushUndo({ kind: 'pix', r: rr, data: before });
  E.active = null;
  updateBase(rr); if (E.mask) { invalidateFG(rr); scheduleFG(); }
  composeRect(rr.x, rr.y, rr.x + rr.w, rr.y + rr.h); requestDraw();
  ui.toast(`먼지를 정리했어요 (${n.toLocaleString()}픽셀). 마음에 안 들면 Ctrl+Z`, 2500);
}
$('#btnDustAll').onclick = () => {
  if (!E) return;
  let sel = null;
  if (E.mask) { sel = new Uint8Array(E.W * E.H); for (let i = 0; i < sel.length; i++) sel[i] = E.mask[i] < 128 ? 1 : 0; }
  runDust(sel, { x: 0, y: 0, w: E.W, h: E.H }, true);
};

/* ---------- AI 얼룩 자동 찾기 ---------- */
// 건프라 영역: 배경 바꾸기로 이미 고른 게 있으면 그것, 없으면 AI로 한 번 찾아 기억 (사진이 바뀌면 다시)
async function subjectMask() {
  if (E.mask) return E.mask;
  if (E.subj) return E.subj;
  const prob = await runIsnet(E.base, { x: 0, y: 0, w: E.W, h: E.H }, { ...ui, busy });
  const S = 1024, W = E.W, H = E.H, out = new Uint8Array(W * H);
  // 가로 위치·비율은 한 번만 계산
  const X0 = new Int32Array(W), X1 = new Int32Array(W), FX = new Float64Array(W);
  for (let x = 0; x < W; x++) { const gx = Math.fround(Math.min(S - 1, Math.max(0, (x + 0.5) * S / W - 0.5))), x0 = gx | 0; X0[x] = x0; X1[x] = Math.min(S - 1, x0 + 1); FX[x] = gx - x0; }   // (예전과 같은 값이 나오도록 Float32 반올림 유지)
  for (let y = 0; y < H; y++) {
    const gy = Math.min(S - 1, Math.max(0, (y + 0.5) * S / H - 0.5)), y0 = gy | 0, r0 = y0 * S, r1 = Math.min(S - 1, y0 + 1) * S, fy = gy - y0, o = y * W;
    for (let x = 0; x < W; x++) {
      const x0 = X0[x], x1 = X1[x], fx = FX[x];
      const a = prob[r0 + x0], b = prob[r0 + x1], c = prob[r1 + x0], d = prob[r1 + x1];
      out[o + x] = (255 * ((a + (b - a) * fx) * (1 - fy) + (c + (d - c) * fx) * fy) + 0.5) | 0;
    }
  }
  E.subj = out;
  return out;
}
$('#btnStainAuto').onclick = async () => {
  if (!E || isBusy() || E.review) return;
  let subj = null;
  try { busy('AI가 건프라를 찾는 중…'); subj = await subjectMask(); }
  catch (e) { ui.toast('AI를 쓸 수 없어서 건프라 구분 없이 찾아요 (' + e.message + ')', 4000); subj = null; }
  if (!E) return;
  busy('얼룩 찾는 중…'); await new Promise(r => setTimeout(r, 30));
  const full = { x: 0, y: 0, w: E.W, h: E.H };
  const beforeCv = document.createElement('canvas'); beforeCv.width = E.W; beforeCv.height = E.H; beforeCv.getContext('2d').drawImage(E.out, 0, 0);
  const all = getRegion(E.buf, 4, full);
  let res;
  try {
    res = stainCore(E.buf, E.W, E.H, { rect: full, sel: null, subj, S: stainS(CFG.stain.scale), strength: CFG.stain.str / 100, mode: CFG.stain.mode, auto: true, sens: CFG.stain.sens, texMatch: CFG.stain.tex, floorOnly: CFG.stain.floor });
  } catch (e) { res = null; ui.toast('얼룩을 찾다가 문제가 생겼어요: ' + e.message, 4000); }
  unbusy();
  if (!res || !res.changed || !res.comps.length) {
    setRegion(E.buf, 4, full, all); beforeCv.width = 1;
    if (res) ui.toast(CFG.stain.floor ? '바닥에서 눈에 띄는 얼룩을 못 찾았어요. 민감도를 올리거나 "바닥에서만 찾기"를 끄거나, 브러시로 직접 칠해 보세요' : '눈에 띄는 얼룩을 못 찾았어요. 민감도를 올리거나 브러시로 직접 칠해 보세요', 4500);
    return;
  }
  const rr = res.rect, before = getRegion(all, 4, rr);
  updateBase(rr); if (E.mask) { invalidateFG(rr); scheduleFG(); }
  composeRect(rr.x, rr.y, rr.x + rr.w, rr.y + rr.h);
  const spots = stainSpots(E.buf, E.W, before, rr, res);
  const band = Math.max(40, E.H / 12);
  spots.sort((a, b) => Math.floor(a.y / band) - Math.floor(b.y / band) || a.x - b.x);
  startReview({ rr, before, beforeCv, spots, n: res.changed, noun: '얼룩' });
};

/* ---------- 먼지 검토 (반영하기 / 되돌리기) ---------- */
function startReview(R) {
  E.review = { noun: '먼지', ...R, idx: -1, marks: $('#rvMarks').checked, ops: [], redo: [] };
  $('#rvNoun').textContent = E.review.noun;
  E.active = null; E.op = null;
  $('#editor').classList.add('reviewing');
  $('#dustReview').hidden = false;
  $('#rvCount').textContent = R.spots.length.toLocaleString();
  cv.style.cursor = 'crosshair';
  rvUpdate(); fit();
}
function endReview() {
  E.review.beforeCv.width = 1; E.review = null;
  $('#editor').classList.remove('reviewing');
  $('#dustReview').hidden = true;
  cv.style.cursor = cursorFor();
  fit(); updateButtons();
}
function rvUpdate() {
  const R = E.review, n = R.spots.length, kept = R.spots.reduce((a, sp) => a + (sp.keep ? 1 : 0), 0);
  $('#rvPos').textContent = R.idx < 0 ? `전체 ${n}곳` : `${R.idx + 1} / ${n}`;
  $('#rvPrev').disabled = $('#rvNext').disabled = !n;
  $('#rvCount').textContent = (n - kept).toLocaleString();
  $('#rvKept').textContent = kept ? ` · 그대로 둘 곳 ${kept.toLocaleString()}곳` : '';
  $('#rvAccept').disabled = kept === n;
}
// 여러 덩어리를 살리기/다시 지우기 (검토 안에서 Ctrl+Z / Ctrl+Y 가능)
function rvSet(idxs, keep, record = true) {
  const R = E.review;
  idxs = idxs.filter(k => R.spots[k].keep !== keep);
  if (!idxs.length) return 0;
  let x0 = E.W, y0 = E.H, x1 = 0, y1 = 0;
  for (const k of idxs) {
    const sp = R.spots[k];
    setSpot(E.buf, E.W, R.before, R.rr, sp, keep);
    x0 = Math.min(x0, sp.bx); y0 = Math.min(y0, sp.by); x1 = Math.max(x1, sp.bx + sp.bw); y1 = Math.max(y1, sp.by + sp.bh);
  }
  const r = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  updateBase(r); if (E.mask) { invalidateFG(r); scheduleFG(); }
  composeRect(r.x, r.y, r.x + r.w, r.y + r.h);
  if (record) { R.ops.push({ idxs, keep }); R.redo = []; }
  rvUpdate(); requestDraw();
  return idxs.length;
}
function rvUndoOp() { const R = E.review, o = R.ops.pop(); if (!o) return false; rvSet(o.idxs, !o.keep, false); R.redo.push(o); return true; }
function rvRedoOp() { const R = E.review, o = R.redo.pop(); if (!o) return false; rvSet(o.idxs, o.keep, false); R.ops.push(o); return true; }
// 네모 안(원이 걸치면 포함)의 덩어리 번호
function rvInRect(x, y, w, h) {
  const out = [];
  E.review.spots.forEach((sp, k) => { if (sp.x >= x && sp.x <= x + w && sp.y >= y && sp.y <= y + h) out.push(k); });
  return out;
}
function rvHit(p) {
  const R = E.review, lw = 1 / E.view.s;
  let best = -1, bd = Infinity;
  R.spots.forEach((sp, k) => {
    const [ra, rb2] = spotRR(sp, false, lw), e = Math.hypot((p.x - sp.x) / (ra + 4 * lw), (p.y - sp.y) / (rb2 + 4 * lw));
    if (e <= 1 && e < bd) { bd = e; best = k; }
  });
  return best;
}
function rvGo(d) {
  const R = E?.review; if (!R || !R.spots.length) return;
  const n = R.spots.length;
  R.idx = R.idx < 0 ? (d > 0 ? 0 : n - 1) : (R.idx + d + n) % n;
  const sp = R.spots[R.idx], p = panel();
  const size = sp.rx ? Math.max(sp.rx, sp.ry) * 2 * 3 : Math.max(sp.r, 3) * 2 * 10;   // 얼룩은 전체가 보이게, 먼지는 크게
  const fitS = Math.min(p.w / E.W, p.h / E.H);
  const s = Math.max(sp.rx ? fitS : 1, Math.min(4, Math.min(p.w, p.h) / size));
  E.view = { s, tx: p.w / 2 - sp.x * s, ty: p.top + p.h / 2 - sp.y * s };
  rvUpdate(); requestDraw();
}
function rvAccept() {
  const R = E?.review; if (!R) return;
  const n = R.spots.filter(sp => !sp.keep).length, kept = R.spots.length - n;
  if (!n) return rvRevert();
  pushUndo({ kind: 'pix', r: R.rr, data: R.before });
  endReview();
  ui.toast(`${R.noun} ${n.toLocaleString()}곳을 지웠어요${kept ? ` (${kept.toLocaleString()}곳은 그대로 둠)` : ''}. 마음이 바뀌면 Ctrl+Z`, 3000);
}
function rvRevert() {
  const R = E?.review; if (!R) return;
  setRegion(E.buf, 4, R.rr, R.before);
  updateBase(R.rr); if (E.mask) { invalidateFG(R.rr); scheduleFG(); }
  composeRect(R.rr.x, R.rr.y, R.rr.x + R.rr.w, R.rr.y + R.rr.h);
  endReview();
  ui.toast(`${R.noun} 정리를 되돌렸어요. 사진은 그대로예요`, 2200);
}
$('#rvAccept').onclick = rvAccept;
$('#rvRevert').onclick = rvRevert;
$('#rvPrev').onclick = () => rvGo(-1);
$('#rvNext').onclick = () => rvGo(1);
$('#rvAll').onclick = () => { if (!E?.review) return; E.review.idx = -1; rvUpdate(); fit(); };
$('#rvMarks').onchange = e => { if (E?.review) { E.review.marks = e.target.checked; requestDraw(); } };

/* ---------- 자르기·회전 ---------- */
function geomAngle() { return (E.geom.rot * 90 + E.geom.straight) * Math.PI / 180; }
function rotatedBox() {
  const a = geomAngle(), c = Math.abs(Math.cos(a)), s = Math.abs(Math.sin(a));
  const w = E.W * c + E.H * s, h = E.W * s + E.H * c;
  return { x: E.W / 2 - w / 2, y: E.H / 2 - h / 2, w, h };
}
// 기울인 사진 안에 빈 곳 없이 들어가는 가장 큰 사각형
function inscribed() {
  const odd = E.geom.rot % 2 !== 0;
  const w = odd ? E.H : E.W, h = odd ? E.W : E.H;
  const a = Math.abs(E.geom.straight * Math.PI / 180), c = Math.cos(a), s = Math.sin(a);
  const k = Math.min(w / (w * c + h * s), h / (w * s + h * c));
  return { x: E.W / 2 - w * k / 2, y: E.H / 2 - h * k / 2, w: w * k, h: h * k };
}
function ratioValue() {
  const r = E.geom.ratio;
  if (r === 'free') return 0;
  if (r === 'orig') return E.geom.rot % 2 ? E.H / E.W : E.W / E.H;
  return +r;
}
function fitRatio(box) {
  const r = ratioValue(); if (!r) return { ...box };
  let w = box.w, h = box.h;
  if (w / h > r) w = h * r; else h = w / r;
  return { x: box.x + (box.w - w) / 2, y: box.y + (box.h - h) / 2, w, h };
}
// 자르기 화면에서 아직 적용 안 한 변경이 있는지
function geomChanged() {
  const g = E.geom; if (!g) return false;
  const r = g.rect;
  return (g.rot % 360) !== 0 || Math.abs(g.straight) > 0.01 || r.x > 0.5 || r.y > 0.5 || Math.abs(r.w - E.W) > 1 || Math.abs(r.h - E.H) > 1;
}
function resetGeom() {
  E.geom = { rot: 0, straight: 0, ratio: E.geom?.ratio || 'free' };
  E.geom.rect = fitRatio(inscribed());
}
function drawCropOverlay(lw) {
  const r = E.geom.rect, b = rotatedBox();
  const pad = Math.max(b.w, b.h);
  vctx.fillStyle = 'rgba(30,30,30,.55)';
  vctx.beginPath(); vctx.rect(b.x - pad, b.y - pad, b.w + pad * 2, b.h + pad * 2); vctx.rect(r.x, r.y, r.w, r.h); vctx.fill('evenodd');
  vctx.lineWidth = 1 * lw; vctx.strokeStyle = 'rgba(255,255,255,.6)';
  vctx.beginPath();
  for (let k = 1; k < 3; k++) { vctx.moveTo(r.x + r.w * k / 3, r.y); vctx.lineTo(r.x + r.w * k / 3, r.y + r.h); vctx.moveTo(r.x, r.y + r.h * k / 3); vctx.lineTo(r.x + r.w, r.y + r.h * k / 3); }
  if (E.op?.kind === 'crop' || Math.abs(E.geom.straight) > 0) { for (let k = 1; k < 12; k++) { vctx.moveTo(r.x + r.w * k / 12, r.y); vctx.lineTo(r.x + r.w * k / 12, r.y + r.h); vctx.moveTo(r.x, r.y + r.h * k / 12); vctx.lineTo(r.x + r.w, r.y + r.h * k / 12); } }
  vctx.stroke();
  vctx.lineWidth = 2 * lw; vctx.strokeStyle = '#fff'; vctx.strokeRect(r.x, r.y, r.w, r.h);
  const L = 22 * lw; vctx.lineWidth = 5 * lw;
  for (const [x, y, dx, dy] of [[r.x, r.y, 1, 1], [r.x + r.w, r.y, -1, 1], [r.x, r.y + r.h, 1, -1], [r.x + r.w, r.y + r.h, -1, -1]]) {
    vctx.beginPath(); vctx.moveTo(x + dx * L, y); vctx.lineTo(x, y); vctx.lineTo(x, y + dy * L); vctx.stroke();
  }
  vctx.fillStyle = 'rgba(0,0,0,.6)'; vctx.font = `${13 * lw}px "Segoe UI","Malgun Gothic",sans-serif`;
  const label = `${Math.round(r.w)} × ${Math.round(r.h)}`;
  vctx.fillRect(r.x + 6 * lw, r.y + 6 * lw, (label.length * 7.5 + 10) * lw, 20 * lw);
  vctx.fillStyle = '#fff'; vctx.fillText(label, r.x + 11 * lw, r.y + 21 * lw);
}
function cropHit(p) {
  const r = E.geom.rect, tol = 16 / E.view.s;
  const corners = { nw: [r.x, r.y], ne: [r.x + r.w, r.y], sw: [r.x, r.y + r.h], se: [r.x + r.w, r.y + r.h] };
  for (const [k, [x, y]] of Object.entries(corners)) if (Math.abs(p.x - x) < tol && Math.abs(p.y - y) < tol) return { kind: 'crop', mode: k, r0: { ...r }, sx: p.x, sy: p.y };
  if (p.x > r.x && p.x < r.x + r.w && p.y > r.y && p.y < r.y + r.h) return { kind: 'crop', mode: 'move', r0: { ...r }, sx: p.x, sy: p.y };
  return { kind: 'crop', mode: 'new', r0: { ...r }, sx: p.x, sy: p.y };
}
function cropMove(op, p) {
  const b = rotatedBox(), r0 = op.r0, min = 32;
  if (op.mode === 'move') {
    const nx = Math.max(b.x, Math.min(b.x + b.w - r0.w, r0.x + p.x - op.sx));
    const ny = Math.max(b.y, Math.min(b.y + b.h - r0.h, r0.y + p.y - op.sy));
    E.geom.rect = { ...r0, x: nx, y: ny }; return;
  }
  let ax, ay;
  if (op.mode === 'new') { ax = op.sx; ay = op.sy; }
  else { ax = op.mode.includes('w') ? r0.x + r0.w : r0.x; ay = op.mode.includes('n') ? r0.y + r0.h : r0.y; }
  const px = Math.max(b.x, Math.min(b.x + b.w, p.x)), py = Math.max(b.y, Math.min(b.y + b.h, p.y));
  let w = Math.max(min, Math.abs(px - ax)), h = Math.max(min, Math.abs(py - ay));
  const rv = ratioValue();
  if (rv) { if (w / h > rv) w = h * rv; else h = w / rv; }
  const sx = px < ax ? -1 : 1, sy = py < ay ? -1 : 1;
  if (op.mode === 'new' && Math.hypot(p.x - op.sx, p.y - op.sy) * E.view.s < 6) return;
  E.geom.rect = { x: sx < 0 ? ax - w : ax, y: sy < 0 ? ay - h : ay, w, h };
}
function setImage(st) {
  E.W = st.W; E.H = st.H; E.buf = st.buf; E.src = st.src; E.mask = st.mask;
  E.base.width = E.W; E.base.height = E.H; E.bctx.putImageData(new ImageData(E.buf, E.W, E.H), 0, 0);
  E.out.width = E.W; E.out.height = E.H;
  E.cmp = null; E.fg = null; E.active = null; E.geom = null; E.subj = null;
  if (E.mask) computeFG();
  composeAll();
  if (E.tool === 'crop') { resetGeom(); }
  fit();
}
function applyGeom() {
  const g = E.geom; if (!g) return;
  const r = { x: Math.round(g.rect.x), y: Math.round(g.rect.y), w: Math.round(g.rect.w), h: Math.round(g.rect.h) };
  const ang = geomAngle();
  if (!ang && r.x <= 0 && r.y <= 0 && r.w >= E.W && r.h >= E.H) { ui.toast('바뀐 게 없어요'); return; }
  const xform = (srcCanvas, bg) => {
    const c = document.createElement('canvas'); c.width = r.w; c.height = r.h;
    const x = c.getContext('2d', { willReadFrequently: true });
    x.fillStyle = bg; x.fillRect(0, 0, r.w, r.h);
    x.imageSmoothingEnabled = true; x.imageSmoothingQuality = 'high';
    x.translate(-r.x, -r.y); x.translate(E.W / 2, E.H / 2); x.rotate(ang); x.translate(-E.W / 2, -E.H / 2);
    x.drawImage(srcCanvas, 0, 0);
    return x.getImageData(0, 0, r.w, r.h).data;
  };
  const buf = xform(E.base, '#fff');
  const src = xform(cmpCanvas(), '#fff');
  let mask = null;
  if (E.mask) {
    const mc = document.createElement('canvas'); mc.width = E.W; mc.height = E.H;
    const id = new ImageData(E.W, E.H);
    for (let i = 0, k = 0; i < E.mask.length; i++, k += 4) { id.data[k] = id.data[k + 1] = id.data[k + 2] = E.mask[i]; id.data[k + 3] = 255; }
    mc.getContext('2d').putImageData(id, 0, 0);
    const d = xform(mc, '#000');
    mask = new Uint8Array(r.w * r.h);
    for (let i = 0; i < mask.length; i++) mask[i] = d[i * 4];
  }
  pushUndo({ kind: 'geom', state: { W: E.W, H: E.H, buf: E.buf, src: E.src, mask: E.mask } });
  setImage({ W: r.w, H: r.h, buf, src, mask });
  E.lastR = rOf(CFG.heal.size);
  setTool(E.prevTool && E.prevTool !== 'crop' ? E.prevTool : 'dust');
  ui.toast(`잘랐어요 (${r.w} × ${r.h}). 되돌리려면 Ctrl+Z`);
}
$('#rotL').onclick = () => { if (!E?.geom) return; E.geom.rot = (E.geom.rot + 3) % 4; E.geom.rect = fitRatio(inscribed()); requestDraw(); };
$('#rotR').onclick = () => { if (!E?.geom) return; E.geom.rot = (E.geom.rot + 1) % 4; E.geom.rect = fitRatio(inscribed()); requestDraw(); };
$('#straight').oninput = e => { if (!E?.geom) return; E.geom.straight = +e.target.value; $('#straightVal').textContent = E.geom.straight.toFixed(1) + '°'; E.geom.rect = fitRatio(inscribed()); requestDraw(); };
$('#cropRatio').onchange = e => { if (!E?.geom) return; E.geom.ratio = e.target.value; E.geom.rect = fitRatio(E.geom.ratio === 'free' ? inscribed() : E.geom.rect.w > 0 ? inscribed() : inscribed()); requestDraw(); };
$('#cropReset').onclick = () => { if (!E) return; resetGeom(); setTool('crop'); requestDraw(); };
$('#cropApply').onclick = () => E && applyGeom();

/* ---------- 마우스 ---------- */
cv.addEventListener('contextmenu', e => e.preventDefault());
cv.addEventListener('wheel', e => {
  if (!E) return; e.preventDefault();
  const p = toImg(e); zoomAt(p.mx, p.my, E.view.s * Math.exp(-e.deltaY * 0.0015));
}, { passive: false });
cv.addEventListener('pointerdown', e => {
  if (!E || isBusy()) return;
  cv.setPointerCapture(e.pointerId);
  const p = toImg(e);
  if (E.review && e.button === 0 && !E.space) { E.op = { kind: 'rvRect', x0: p.x, y0: p.y, x: p.x, y: p.y, w: 0, h: 0, mx: p.rx, my: p.my, add: e.shiftKey }; return; }
  if (E.review || e.button === 1 || e.button === 2 || E.space || E.tool === 'pan') { E.op = { kind: 'pan', mx: p.rx, my: p.my, tx: E.view.tx, ty: E.view.ty }; cv.style.cursor = 'grabbing'; return; }
  if (e.button !== 0) return;
  if (E.tool === 'crop') { E.op = cropHit(p); requestDraw(); return; }
  if (E.tool === 'dust' || E.tool === 'stain') {
    E.op = { kind: 'dust', tool: E.tool, sel: new Uint8Array(E.W * E.H), last: p, pts: [p.x, p.y], bx0: E.W, by0: E.H, bx1: 0, by1: 0 };
    dustDab(p); requestDraw(); return;
  }
  if (E.tool === 'heal') {
    const a = E.active;
    // 점선 원(가져온 곳)은 가운데를 잡을 때만 옮김 → 그 근처 먼지 클릭과 헷갈리지 않게
    if (a?.off && Math.hypot(p.x - (a.cx + a.off.dx), p.y - (a.cy + a.off.dy)) <= Math.max(a.r * 0.35, 9 / E.view.s)) {
      E.op = { kind: 'src', sx: p.x, sy: p.y, ox: a.off.dx, oy: a.off.dy }; return;
    }
    // 클릭 = 마우스 원 크기 그대로 지우기. Shift를 누른 채 끌 때만 크기 바꾸기
    E.op = { kind: 'spot', cx: p.x, cy: p.y, r: 0, sizing: e.shiftKey };
  } else if (E.tool === 'rect') {
    E.op = { kind: 'rect', x0: p.x, y0: p.y, x: p.x, y: p.y, w: 0, h: 0, add: e.shiftKey };
  } else if (E.tool === 'lassoErase' || E.tool === 'lassoKeep') {
    E.op = { kind: 'lasso', pts: [p.x, p.y], last: p };
  } else if (E.tool === 'keep' || E.tool === 'erase') {
    ensureMask(E.tool === 'keep' ? 0 : 255);
    E.op = { kind: 'stroke', snap: E.mask.slice(), last: p, bx0: E.W, by0: E.H, bx1: 0, by1: 0 };
    dab(p);
  }
  requestDraw();
});
cv.addEventListener('pointermove', e => {
  if (!E) return;
  const p = toImg(e); E.ptr = p;
  const op = E.op;
  if (!op) { cv.style.cursor = cursorFor(); requestDraw(); return; }
  if (op.kind === 'crop') { cropMove(op, p); requestDraw(); return; }
  if (op.kind === 'dust') {
    const R = brushR(), step = Math.max(1, R * 0.25), dx = p.x - op.last.x, dy = p.y - op.last.y, dist = Math.hypot(dx, dy);
    if (dist >= step) { const n = Math.floor(dist / step); for (let k = 1; k <= n; k++) dustDab({ x: op.last.x + dx * k / n, y: op.last.y + dy * k / n }); op.last = p; op.pts.push(p.x, p.y); }
    requestDraw(); return;
  }
  if (op.kind === 'pan') { E.view.tx = op.tx + p.rx - op.mx; E.view.ty = op.ty + p.my - op.my; }
  else if (op.kind === 'spot') { if (op.sizing || e.shiftKey) { op.sizing = true; op.r = Math.hypot(p.x - op.cx, p.y - op.cy); if (op.r * E.view.s < 3) op.r = 0; } }
  else if (op.kind === 'src') { const a = E.active; a.off = { dx: Math.round(op.ox + p.x - op.sx), dy: Math.round(op.oy + p.y - op.sy) }; }
  else if (op.kind === 'rvRect') {
    op.x = Math.min(op.x0, p.x); op.y = Math.min(op.y0, p.y); op.w = Math.abs(p.x - op.x0); op.h = Math.abs(p.y - op.y0);
    op.moved = op.moved || Math.hypot(p.rx - op.mx, p.my - op.my) > 4;
  }
  else if (op.kind === 'rect') {
    op.x = Math.max(0, Math.min(op.x0, p.x)); op.y = Math.max(0, Math.min(op.y0, p.y));
    op.w = Math.min(E.W, Math.max(op.x0, p.x)) - op.x; op.h = Math.min(E.H, Math.max(op.y0, p.y)) - op.y;
  } else if (op.kind === 'lasso') {
    if (Math.hypot(p.x - op.last.x, p.y - op.last.y) * E.view.s >= 3) { op.pts.push(p.x, p.y); op.last = p; }
  } else if (op.kind === 'stroke') {
    const R = brushR(), step = Math.max(1, R * 0.25);
    const dx = p.x - op.last.x, dy = p.y - op.last.y, dist = Math.hypot(dx, dy);
    if (dist >= step) {
      const n = Math.floor(dist / step);
      for (let k = 1; k <= n; k++) dab({ x: op.last.x + dx * k / n, y: op.last.y + dy * k / n });
      op.last = p;
    }
  }
  requestDraw();
});
const endPointer = () => {
  if (!E) return;
  const op = E.op; E.op = null;
  cv.style.cursor = cursorFor();
  if (!op) return;
  if (op.kind === 'crop') { requestDraw(); return; }
  if (op.kind === 'rvRect') {
    if (!E.review) return;
    if (!op.moved) {               // 클릭: 그 원 하나만 살리기 ↔ 다시 지우기
      const k = rvHit({ x: op.x0, y: op.y0 });
      if (k >= 0) { const sp = E.review.spots[k]; rvSet([k], !sp.keep); ui.toast(sp.keep ? '이 곳은 그대로 둬요 (초록 점선)' : '이 곳은 다시 지워요', 1400); }
    } else {
      const ks = rvInRect(op.x, op.y, op.w, op.h);
      const c = rvSet(ks, !op.add);
      ui.toast(!ks.length ? '네모 안에 지운 곳이 없어요' : op.add ? `${c}곳을 다시 지워요` : `${c}곳은 그대로 둬요 (초록 점선)`, 1600);
    }
    requestDraw(); return;
  }
  if (op.kind === 'dust') {
    if (op.bx1 > op.bx0) (op.tool === 'stain' ? runStain : runDust)(op.sel, { x: op.bx0, y: op.by0, w: op.bx1 - op.bx0, h: op.by1 - op.by0 });
    requestDraw(); return;
  }
  if (op.kind === 'spot') {
    let r = op.r || E.lastR;
    r = Math.max(2, Math.min(Math.min(E.W, E.H) / 4, r));
    if (op.r) { E.lastR = r; CFG.heal.size = vOf(r); saveCfg(); syncOpts(); }
    newSpot(op.cx, op.cy, r);
  } else if (op.kind === 'src') {
    const a = E.active;
    if (Math.hypot(a.off.dx, a.off.dy) < a.r * 2 + 1) { a.off = { dx: op.ox, dy: op.oy }; ui.toast('가져올 곳이 지울 곳과 겹쳐요. 조금 더 멀리 옮겨 주세요'); }
    else moveActiveSource(a.cx + a.off.dx, a.cy + a.off.dy);
  } else if (op.kind === 'rect') {
    if (op.w * E.view.s > 12 && op.h * E.view.s > 12) runAI({ x: op.x, y: op.y, w: op.w, h: op.h }, op.add);
  } else if (op.kind === 'lasso') {
    if (op.pts.length >= 6) applyLasso(op.pts, E.tool === 'lassoKeep');
  } else if (op.kind === 'stroke') {
    if (op.bx1 > op.bx0) {
      const r = { x: op.bx0, y: op.by0, w: op.bx1 - op.bx0, h: op.by1 - op.by0 };
      pushUndo({ kind: 'mask', r, data: getRegion(op.snap, 1, r) });
      scheduleFG();
    }
  }
  requestDraw();
};
cv.addEventListener('pointerup', endPointer);
cv.addEventListener('pointercancel', endPointer);
cv.addEventListener('pointerleave', () => { if (E) { E.ptr = null; requestDraw(); } });

// 한글 입력 상태에서도 단축키가 먹도록 글자 대신 자판 위치(code)로 판단
const keyOf = e => { const c = e.code || ''; if (c.startsWith('Key')) return c.slice(3).toLowerCase(); if (c.startsWith('Digit')) return c.slice(5);
  return { BracketLeft: '[', BracketRight: ']', Backslash: '\\', Space: ' ' }[c] || (e.key || '').toLowerCase(); };

/* ---------- 패널 ---------- */
function setTool(t) {
  if (t === 'bg') t = CFG.lastBgSub || 'rect';
  if (t === 'crop' && E.tool !== 'crop') E.prevTool = E.tool;
  E.tool = t; E.active = t === 'heal' ? E.active : null;
  const top = topOf(t);
  if (BG_TOOLS.includes(t)) CFG.lastBgSub = t;
  CFG.lastTool = t; saveCfg();
  document.querySelectorAll('#mainTools button').forEach(b => b.classList.toggle('on', b.dataset.top === top));
  document.querySelectorAll('.optPanel').forEach(p => { p.hidden = p.dataset.opt !== top; });
  document.querySelectorAll('#subTools button').forEach(b => b.classList.toggle('on', b.dataset.tool === t));
  $('#subHelp').innerHTML = SUB_HELP[t] || '';
  $('#bgBrushOpts').hidden = !(t === 'keep' || t === 'erase');
  if (t === 'crop') { if (!E.geom) resetGeom(); $('#straight').value = E.geom.straight; $('#straightVal').textContent = E.geom.straight.toFixed(1) + '°'; $('#cropRatio').value = E.geom.ratio; }
  syncOpts();
  cv.style.cursor = cursorFor();
  requestDraw();
}
// 설정 칸의 슬라이더를 지금 도구의 값으로 맞추고 크기(px) 표시
function syncOpts() {
  if (!E) return;
  const px = v => `지름 ${Math.round(rOf(v) * 2)}px`;
  $('#dustBrush').value = CFG.dust.size; $('#dustBrushVal').textContent = px(CFG.dust.size);
  $('#dustSize').value = CFG.dust.dust; $('#dustSizeVal').textContent = `지름 ${CFG.dust.dust * 2}px 이하`;
  $('#dustSens').value = CFG.dust.sens; $('#dustSensVal').textContent = CFG.dust.sens;
  $('#dustTexture').checked = CFG.dust.tex;
  $('#stainBrush').value = CFG.stain.size; $('#stainBrushVal').textContent = px(CFG.stain.size);
  $('#stainScale').value = CFG.stain.scale; $('#stainScaleVal').textContent = `지름 ${stainS(CFG.stain.scale) * 2}px`;
  $('#stainStr').value = CFG.stain.str; $('#stainStrVal').textContent = CFG.stain.str + '%';
  $('#stainTex').checked = CFG.stain.tex; $('#stainFloor').checked = CFG.stain.floor;
  $('#stainSens').value = CFG.stain.sens; $('#stainSensVal').textContent = CFG.stain.sens;
  document.querySelectorAll('#stainMode button').forEach(b => b.classList.toggle('on', b.dataset.v === CFG.stain.mode));
  $('#healSize').value = vOf(E.lastR); $('#healSizeVal').textContent = `지름 ${Math.round(E.lastR * 2)}px`;
  const b = CFG[E.tool === 'erase' ? 'erase' : 'keep'];
  $('#bgBrush').value = b.size; $('#bgBrushVal').textContent = px(b.size);
  $('#bgHard').value = b.hard; $('#bgHardVal').textContent = b.hard + '%';
  $('#bgSmart').checked = b.smart;
}
const brushCfg = () => CFG[E.tool === 'erase' ? 'erase' : 'keep'];
$('#dustBrush').oninput = e => { if (!E) return; CFG.dust.size = +e.target.value; saveCfg(); syncOpts(); requestDraw(); };
$('#dustSize').oninput = e => { if (!E) return; CFG.dust.dust = +e.target.value; saveCfg(); syncOpts(); };
$('#dustSens').oninput = e => { if (!E) return; CFG.dust.sens = +e.target.value; saveCfg(); syncOpts(); };
$('#dustTexture').onchange = e => { CFG.dust.tex = e.target.checked; saveCfg(); };
$('#stainBrush').oninput = e => { if (!E) return; CFG.stain.size = +e.target.value; saveCfg(); syncOpts(); requestDraw(); };
$('#stainScale').oninput = e => { if (!E) return; CFG.stain.scale = +e.target.value; saveCfg(); syncOpts(); };
$('#stainStr').oninput = e => { if (!E) return; CFG.stain.str = +e.target.value; saveCfg(); syncOpts(); };
$('#stainSens').oninput = e => { if (!E) return; CFG.stain.sens = +e.target.value; saveCfg(); syncOpts(); };
$('#stainTex').onchange = e => { CFG.stain.tex = e.target.checked; saveCfg(); };
$('#stainFloor').onchange = e => { CFG.stain.floor = e.target.checked; saveCfg(); };
document.querySelectorAll('#stainMode button').forEach(b => b.onclick = () => { if (!E) return; CFG.stain.mode = b.dataset.v; saveCfg(); syncOpts(); });
$('#healSize').oninput = e => { if (!E) return; CFG.heal.size = +e.target.value; E.lastR = rOf(CFG.heal.size); saveCfg(); syncOpts(); requestDraw(); };
$('#bgBrush').oninput = e => { if (!E) return; brushCfg().size = +e.target.value; saveCfg(); syncOpts(); requestDraw(); };
$('#bgHard').oninput = e => { if (!E) return; brushCfg().hard = +e.target.value; saveCfg(); syncOpts(); };
$('#bgSmart').onchange = e => { if (!E) return; brushCfg().smart = e.target.checked; saveCfg(); };
document.querySelectorAll('#mainTools button').forEach(b => b.onclick = () => E && setTool(b.dataset.top));
document.querySelectorAll('#subTools button').forEach(b => b.onclick = () => E && setTool(b.dataset.tool));
$('#btnHealUndo').onclick = () => {
  if (!E) return;
  if (E.active && E.undo[E.undo.length - 1] === E.active.entry) { undo(); E.redo.pop(); updateButtons(); }
  else ui.toast('취소할 최근 먼지 제거가 없어요');
};
$('#panFit').onclick = () => E && fit();
$('#pan100').onclick = () => zoomCenter(1);
$('#pan200').onclick = () => zoomCenter(2);
document.querySelectorAll('#bgSeg button').forEach(b => b.onclick = () => E && setBg(b.dataset.bg));
$('#btnAiAll').onclick = () => E && runAI(null, false);
$('#btnMaskClear').onclick = () => {
  if (!E || !E.mask) return;
  pushUndo({ kind: 'maskAll', data: E.mask, bg: E.bg });
  E.mask = null; E.fg = null; setBg('none', true); composeAll();
};
let lutRaf = 0;
const onEdge = () => {
  if (!E) return;
  E.lut = alphaLUT(+$('#edgeSoft').value, +$('#edgeShift').value);
  if (E.mask) { E.dirty = true; updateButtons(); }
  if (!lutRaf) lutRaf = requestAnimationFrame(() => { lutRaf = 0; if (E) composeAll(); });
};
$('#edgeSoft').oninput = onEdge; $('#edgeShift').oninput = onEdge;
$('#showMask').onchange = e => { if (!E) return; E.showMask = e.target.checked; composeAll(); };
$('#edFit').onclick = () => E && fit();
$('#ed100').onclick = () => { if (E) zoomCenter(1); };
$('#edUndo').onclick = () => E && undo();
$('#edRedo').onclick = () => E && redo();
const cmpOn = () => { if (E) { E.compare = true; requestDraw(); } }, cmpOff = () => { if (E) { E.compare = false; requestDraw(); } };
$('#edCompare').addEventListener('pointerdown', cmpOn);
$('#edCompare').addEventListener('pointerup', cmpOff);
$('#edCompare').addEventListener('pointerleave', cmpOff);
$('#edCancel').onclick = async () => {
  if (!E) return;
  if ((E.undo.length || E.review) && !(await ui.confirmDlg('보정 취소', '이번에 보정한 내용을 버릴까요?', [['계속 보정', false], ['버리기', true, 'primary']]))) return;
  close(null);
};
$('#edFromOrig').onclick = async () => {
  if (!E) return;
  if (!(await ui.confirmDlg('원본에서 다시', '이전에 보정한 내용을 버리고 원본 사진에서 다시 시작할까요?<br><span class="note">적용을 눌러야 실제로 바뀌어요.</span>'))) return;
  start(ui, ui.origUrl, true).catch(e => ui.toast(e.message));
};
$('#edApply').onclick = async () => {
  if (!E || !E.dirty) return;
  const r = await makeResult();
  if (r) close(r);
};
// 이전/다음 사진으로: 보정한 게 있으면 적용하고 넘어감
async function edNavigate(d) {
  if (!E || isBusy() || !ui.nav) return;
  const j = ui.nav.i + d;
  if (j < 0 || j >= ui.nav.n) return ui.toast(d < 0 ? '첫 사진이에요' : '마지막 사진이에요', 1400);
  if (E.review) return ui.toast('먼저 먼지 검토에서 반영하기나 되돌리기를 눌러 주세요', 2500);
  if (E.tool === 'crop' && E.geom && geomChanged()) return ui.toast('자르기를 적용(Enter)하거나 초기화한 뒤 넘어가 주세요', 2500);
  if (!E.dirty) return close({ nav: d });
  const r = await makeResult();
  if (r) close({ ...r, nav: d });
}
function toggleSplit() {
  if (!E || E.review) return;
  E.split = CFG.split = !E.split; saveCfg();
  $('#edSplit').classList.toggle('on', E.split);
  fit();
}
$('#edSplit').onclick = toggleSplit;
$('#edPrev').onclick = () => edNavigate(-1);
$('#edNext').onclick = () => edNavigate(1);
async function makeResult() {
  if (E.fromOrig && !E.undo.length) return { discard: true };
  busy('보정본 만드는 중…');
  await new Promise(r => setTimeout(r, 30));
  try {
    if (E.mask && E.bg !== 'none' && E.fgDirty) computeFG();
    const c = document.createElement('canvas'); c.width = E.W; c.height = E.H;
    const cx = c.getContext('2d');
    const BAND = 256;
    for (let y = 0; y < E.H; y += BAND) {
      const ye = Math.min(E.H, y + BAND), id = cx.createImageData(E.W, ye - y);
      composeInto(id.data, E.W, E.buf, E.mask, E.fg, E.W, 0, y, E.W, ye, E.lut, E.bg, false);
      cx.putImageData(id, 0, y);
    }
    const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.95));
    unbusy();
    return { blob };
  } catch (e) { unbusy(); ui.toast('보정본을 만들지 못했어요: ' + e.message, 5000); return null; }
}

document.addEventListener('keydown', e => {
  if (!E || $('#editor').hidden || !$('#dialog').hidden) return;
  if (e.target.tagName === 'INPUT' && e.target.type !== 'range' && e.target.type !== 'checkbox') return;
  const k = keyOf(e);
  if (E.review) {
    if (e.key === ' ') { e.preventDefault(); return; }
    if (e.key === 'Enter') { e.preventDefault(); rvAccept(); }
    else if ((e.ctrlKey || e.metaKey) && (k === 'y' || (k === 'z' && e.shiftKey))) { e.preventDefault(); if (!rvRedoOp()) ui.toast('다시 할 것이 없어요', 1200); }
    else if ((e.ctrlKey || e.metaKey) && k === 'z') { e.preventDefault(); if (!rvUndoOp()) rvRevert(); }
    else if (e.key === 'Escape') { e.preventDefault(); rvRevert(); }
    else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') { e.preventDefault(); rvGo(1); }
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') { e.preventDefault(); rvGo(-1); }
    else if (k === 'f') $('#rvAll').click();
    else if (k === '1') zoomCenter(1);
    return;
  }
  if ((e.ctrlKey || e.metaKey) && k === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
  if ((e.ctrlKey || e.metaKey) && k === 'y') { e.preventDefault(); redo(); return; }
  if (e.key === ' ') { e.preventDefault(); document.activeElement?.blur?.(); if (!E.space) { E.space = true; cv.style.cursor = 'grab'; requestDraw(); } return; }
  if (k === '\\') { cmpOn(); return; }
  if (e.key === 'PageUp' || e.key === 'PageDown') { e.preventDefault(); edNavigate(e.key === 'PageUp' ? -1 : 1); return; }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (k === 'c') { setTool('crop'); return; }
  if (k === 'd') { setTool('dust'); return; }
  if (k === 's') { setTool('stain'); return; }
  if (k === 'v') { toggleSplit(); return; }
  if (k === 'g') { setTool('bg'); return; }
  if (e.key === 'Enter' && E.tool === 'crop') { applyGeom(); return; }
  if (k === 'l') setTool('lassoErase'); else if (k === 'k') setTool('lassoKeep'); else
  if (k === 'h') setTool('heal'); else if (k === 'b') setTool('keep'); else if (k === 'e') setTool('erase'); else if (k === 'r') setTool('rect');
  else if (k === 'f') fit(); else if (k === '1') zoomCenter(1);
  else if (k === '[' || k === ']') {
    const d = k === ']' ? 5 : -5, cl = v => Math.max(1, Math.min(100, v + d));
    if (E.tool === 'dust') CFG.dust.size = cl(CFG.dust.size);
    else if (E.tool === 'stain') CFG.stain.size = cl(CFG.stain.size);
    else if (E.tool === 'keep' || E.tool === 'erase') CFG[E.tool].size = cl(CFG[E.tool].size);
    else if (E.tool === 'heal') { CFG.heal.size = cl(vOf(E.lastR)); E.lastR = rOf(CFG.heal.size); }
    saveCfg(); syncOpts(); requestDraw();
  }
  else if ((e.key === 'Delete' || e.key === 'Backspace') && E.active && E.undo[E.undo.length - 1] === E.active.entry) { undo(); E.redo.pop(); updateButtons(); }
  else if (e.key === 'Escape') $('#edCancel').click();
});
document.addEventListener('keyup', e => {
  if (!E) return;
  if (e.key === ' ') { E.space = false; cv.style.cursor = cursorFor(); requestDraw(); }
  if (keyOf(e) === '\\') cmpOff();
});

/* ---------- 진행 표시 ---------- */
function busy(msg, pct) {
  $('#edBusy').hidden = false; $('#edBusyMsg').textContent = msg;
  const p = $('#edBusyProg');
  if (pct == null) p.hidden = true; else { p.hidden = false; p.firstElementChild.style.width = pct + '%'; }
}
function unbusy() { $('#edBusy').hidden = true; }
function isBusy() { return !$('#edBusy').hidden; }
