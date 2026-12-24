import { toJpeg } from './jpeg.js';
import { refineMask, alphaLUT, composeInto, mosaicBlocks, stampBrush, removeDust, changedSpots, setSpot, releaseCaches } from './imgproc.js';
import { stainCore, dilate, boxCut } from './stain.js';
import { spotFeatures, dustCandidates, harvest, diffMask, train, predict, upsampleProb, P_DROP, P_KEEP, LEARN_MIN } from './learn.js';
import { runIsnet, runLamaMany, runDustNet, lamaBatch, warmup, aiDevice, aiIdle, aiShutdown } from './ai.js';
import { halfRGBA, holesFromProb, fillHoles } from './dustnet.js';
import { planWindows, prepWindow, compositeWindow } from './lama.js';
import { findQuad, findQuadEdges, edgePrep, scoreQuad, quadOk, outSize, warp, rectToQuad } from './persp.js';

const $ = s => document.querySelector(s);
const ui = {};

/* ---------- 도구별 설정 (도구마다 따로 기억) ---------- */
const BG_TOOLS = ['rect', 'keep', 'erase', 'lassoErase', 'lassoKeep'];
const topOf = t => BG_TOOLS.includes(t) ? 'bg' : t;
const CFG_KEY = 'gpt.toolcfg.v1';
const CFG = (() => {
  const d = { dust: { size: 55, dust: 6, sens: 55, tex: true, ai: true }, auto: { dust: true, stain: true, ai: true, noBox: true, learn: true, net: false }, ai: { size: 18, instant: true }, stain: { scale: 35, mode: 'both', sens: 50 }, keep: { size: 35, hard: 50, smart: false }, erase: { size: 35, hard: 50, smart: false }, mos: { size: 25 }, lastBgSub: 'erase', lastTool: 'dust', split: false, v23: false, v26: false };
  try { const v = JSON.parse(localStorage.getItem(CFG_KEY) || 'null'); if (v) for (const k of Object.keys(d)) d[k] = typeof d[k] === 'object' ? { ...d[k], ...(v[k] || {}) } : (v[k] ?? d[k]); } catch { }
  // v2.3: 먼지 제거(H)·얼룩 브러시가 빠지고 '자동 찾아 지우기'로 합쳐짐. 얼룩은 바닥만이 아니라 건프라 빼고 전체에서
  if (!d.v23) { d.v23 = true; if (['heal', 'stain'].includes(d.lastTool)) d.lastTool = d.lastTool === 'heal' ? 'ai' : 'auto'; }
  if (!d.v26) { d.v26 = true; d.auto.noBox = true; }
  if (d.auto.learn === undefined) d.auto.learn = true;
  return d;
})();
const saveCfg = () => { try { localStorage.setItem(CFG_KEY, JSON.stringify(CFG)); } catch { } };
// 슬라이더 값(1~100) ↔ 실제 반지름(사진 px). 사진 짧은 변의 0.3%~21%
const rOf = v => Math.max(1, Math.min(E.W, E.H) * 0.003 * Math.exp(v / 100 * Math.log(70)));
const SUB_HELP = {
  rect: '<b>건프라만 감싸게 사각형</b>을 그리면 그 안에서 AI가 건프라를 찾고, <b>나머지(배경)를 모자이크</b>해요. <b>Shift</b>를 누른 채 그리면 남길 곳이 추가돼요.',
  keep: '칠한 곳의 <b>모자이크가 없어져요</b>. AI가 배경으로 잘못 잡은 건프라 부분(빔 사벨, 안테나 등)을 살려요.',
  erase: '칠한 곳이 <b>모자이크</b>돼요. 가리고 싶은 글씨·얼굴·박스 그림 등을 칠해요.',
  lassoErase: '테두리를 그리면 <b>안쪽이 한 번에 모자이크</b>돼요. 넓은 곳을 가릴 때 편해요.',
  lassoKeep: '테두리를 그리면 <b>안쪽 모자이크가 한 번에 없어져요</b>.',
};
let E = null;      // 편집 상태
let done = null;   // openEditor의 resolve

export function openEditor(opts) {
  return new Promise(resolve => { done = resolve; start(opts, opts.url, false).catch(err => { opts.toast('사진을 열지 못했어요: ' + err.message, 4000); close(null); }); });
}

// 사진 불러오기: 다른 사진으로 넘어가면 앞의 것은 그만 받음
let loading = null;
function stopLoading() { loading?.stop.abort(); clearTimeout(loading?.slow); loading = null; $('#editor').classList.remove('loading'); }

function close(result) {
  stopLoading();
  $('#editor').hidden = true;
  if (E?.review) { E.review.beforeCv.width = 1; E.review = null; }
  $('#editor').classList.remove('reviewing'); $('#dustReview').hidden = true;
  if (E) { E.buf = E.src = E.mask = E.subj = E.mos = null; E.undo = E.redo = []; E.base.width = E.out.width = 1; if (E.cmp) E.cmp.width = 1; }
  releaseCaches(); aiIdle();
  E = null;
  const d = done; done = null;
  if (d) d(result);
}

async function start(opts, url, fromOrig) {
  Object.assign(ui, opts);
  setTimeout(() => { if (E && ui.api) warmup({ ...ui, busy }); }, 1500);
  learnLoad();   // 배운 기록 불러오기 (자동 찾기에서 씀)
  try { if (localStorage.getItem('gpt.test')) window.__gpt = { get E() { return E; }, get LEARN() { return LEARN; }, aiShutdown }; } catch { /* 시험용 */ }   // AI를 뒤에서 미리 준비 (GPU·모델 있을 때만)
  $('#editor').hidden = false;
  $('#edName').textContent = opts.item.name;
  const nv = opts.nav;
  $('#edNavPos').hidden = !nv; if (nv) $('#edNavPos').textContent = `${nv.label} ${nv.i + 1} / ${nv.n}`;
  $('#edPrev').hidden = !nv || nv.i <= 0; $('#edNext').hidden = !nv || nv.i >= nv.n - 1;
  if (nv) { $('#edPrev').title = `이전 사진: ${nv.prevName || ''} (PageUp) — 보정한 내용은 적용하고 넘어가요`; $('#edNext').title = `다음 사진: ${nv.nextName || ''} (PageDown) — 보정한 내용은 적용하고 넘어가요`; }
  $('#edFromOrig').hidden = !(opts.hasEdit && !fromOrig);
  $('#edState').textContent = opts.hasEdit && !fromOrig ? '이전에 보정한 상태에서 이어서 해요' : '';
  busy('사진 불러오는 중…');
  stopLoading();
  const me = loading = { stop: new AbortController(), slow: 0 };
  $('#editor').classList.add('loading');
  me.slow = setTimeout(() => busy('사진 불러오는 중… 백신이 이 사진을 검사하고 있으면 30초쯤 걸릴 수 있어요.' + (nv && nv.n > 1 ? ' 기다리지 않고 다른 사진으로 넘어가도 돼요.' : '')), 1500);
  let bmp;
  try {
    const r = await fetch(url, { signal: me.stop.signal });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || '오류 ' + r.status);
    bmp = await createImageBitmap(await r.blob(), { imageOrientation: 'from-image' });
  } catch (e) { if (loading !== me) return; throw e; }
  if (loading !== me) return bmp.close();   // 그 사이에 다른 사진으로 넘어감
  stopLoading();
  const W = bmp.width, H = bmp.height;
  const base = document.createElement('canvas'); base.width = W; base.height = H;
  const bctx = base.getContext('2d', { willReadFrequently: true });
  bctx.drawImage(bmp, 0, 0); bmp.close();
  const id = bctx.getImageData(0, 0, W, H);
  const out = document.createElement('canvas'); out.width = W; out.height = H;
  const octx = out.getContext('2d');
  octx.putImageData(id, 0, 0);
  E = {
    W, H, base, bctx, out, octx, buf: id.data, src: new Uint8ClampedArray(id.data), cmp: null,
    mask: null, bg: 'none', mos: null,
    lut: alphaLUT(+$('#edgeSoft').value, +$('#edgeShift').value), showMask: false,
    tool: 'dust', view: { s: 1, tx: 0, ty: 0 }, undo: [], redo: [],
    dirty: fromOrig, fromOrig, geom: null, ptr: null, op: null, compare: false, space: false, split: !!CFG.split,
  };
  $('#edSplit').classList.toggle('on', E.split);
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
  const v = tool === 'dust' ? CFG.dust.size : tool === 'ai' ? CFG.ai.size : (CFG[tool]?.size ?? 35);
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
  const r = (t === 'dust' || t === 'ai' || t === 'keep' || t === 'erase') ? brushR() : 0;
  if (!r) return null;
  return { r, color: t === 'keep' ? '#2ecc71' : t === 'erase' ? '#ff5a5a' : t === 'dust' ? '#ffc83c' : t === 'ai' ? '#ff6ad5' : '#ffffff' };
}
function drawMain(dpr, v, ox) {
  vctx.setTransform(dpr * v.s, 0, 0, dpr * v.s, ox + dpr * v.tx, dpr * v.ty);
  vctx.imageSmoothingEnabled = v.s < 2; vctx.imageSmoothingQuality = 'high';
  vctx.shadowColor = 'rgba(0,0,0,.18)'; vctx.shadowBlur = 12 / v.s;
  const cropMode = E.tool === 'crop' && E.geom && !E.compare && !E.persp;
  if (cropMode) { vctx.save(); vctx.translate(E.W / 2, E.H / 2); vctx.rotate(geomAngle()); vctx.translate(-E.W / 2, -E.H / 2); }
  vctx.fillStyle = '#fff'; vctx.fillRect(0, 0, E.W, E.H);
  vctx.shadowBlur = 0; vctx.shadowColor = 'transparent';
  if (cropMode && E.geom.vert && vertPreview()) vctx.drawImage(E.geom.vpv, 0, 0, E.W, E.H);
  else vctx.drawImage(E.compare ? cmpCanvas() : E.out, 0, 0);
  if (cropMode) vctx.restore();
  const lw = 1 / v.s;
  if (cropMode) { drawCropOverlay(lw); zoomText(Math.round(v.s * 100) + '%'); return; }

  if (!E.compare) {
    const op = E.op;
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
    const strokePath = (pts, R, color) => {
      vctx.lineCap = vctx.lineJoin = 'round'; vctx.lineWidth = R * 2; vctx.strokeStyle = color;
      vctx.beginPath(); vctx.moveTo(pts[0], pts[1]); for (let k = 2; k < pts.length; k += 2) vctx.lineTo(pts[k], pts[k + 1]);
      if (pts.length === 2) vctx.lineTo(pts[0] + 0.01, pts[1]);
      vctx.stroke(); vctx.lineCap = vctx.lineJoin = 'butt';
    };
    if (E.aiPend) for (const pp of E.aiPend.paths) strokePath(pp.pts, pp.R, 'rgba(255,90,200,.38)');
    if (op?.kind === 'dust' && op.pts.length >= 2) {
      strokePath(op.pts, brushR(), op.tool === 'ai' ? 'rgba(255,90,200,.38)' : 'rgba(255,200,60,.35)');
    }
    if (E.persp) drawPersp(lw);
    if (E.sizePv && performance.now() - E.sizePv.t < 2200) drawSizePreview(lw);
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
        vctx.lineWidth = (cur ? 3 : 2) * lw; vctx.strokeStyle = sp.keep ? '#22d36b' : sp.kind === 'stain' ? '#3aa0ff' : '#ff2d2d'; vctx.stroke();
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
function cursorFor() { if (E.review) return E.space ? 'grab' : 'crosshair'; return E.space || E.tool === 'pan' ? 'grab' : ['dust', 'ai', 'keep', 'erase'].includes(E.tool) ? 'none' : E.tool === 'auto' ? 'default' : 'crosshair'; }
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
    composeInto(id.data, w, E.buf, E.mask, E.W, x0, y, x1, ye, E.lut, E.bg === 'mosaic' ? mosOf() : null, E.showMask);
    E.octx.putImageData(id, x0, y);
  }
}
function composeAll() { composeRect(0, 0, E.W, E.H); requestDraw(); }
function updateBase(r) { E.bctx.putImageData(new ImageData(E.buf, E.W, E.H), 0, 0, r.x, r.y, r.w, r.h); if (E.mos) E.mos = mosaicBlocks(E.buf, E.W, E.H, E.mos.B, E.mos, r); }
// 모자이크 칸 크기: 슬라이더 1~100 → 사진 짧은 변의 0.5%~5.5%
const mosB = () => Math.max(4, Math.round(Math.min(E.W, E.H) * (0.005 + CFG.mos.size / 100 * 0.05)));
function mosOf() { const B = mosB(); if (!E.mos || E.mos.B !== B || E.mos.bw !== Math.ceil(E.W / B) || E.mos.bh !== Math.ceil(E.H / B)) E.mos = mosaicBlocks(E.buf, E.W, E.H, B); return E.mos; }

/* ---------- 실행 취소 ---------- */
function getRegion(arr, ch, r) {
  const out = new (arr.constructor)(r.w * r.h * ch);
  for (let y = 0; y < r.h; y++) out.set(arr.subarray(((r.y + y) * E.W + r.x) * ch, ((r.y + y) * E.W + r.x + r.w) * ch), y * r.w * ch);
  return out;
}
function setRegion(arr, ch, r, data) {
  for (let y = 0; y < r.h; y++) arr.set(data.subarray(y * r.w * ch, (y + 1) * r.w * ch), ((r.y + y) * E.W + r.x) * ch);
}
/* 되돌리기 기록: 보정은 바뀐 픽셀만 남기고(먼지 수백 곳을 지워도 사진 전체를 복사하지 않게),
   전체 크기에 한도를 둬서 오래된 것부터 버림 (가장 최근 것은 늘 남김) */
const UNDO_BUDGET = 400e6;
function undoSize(en) {
  if (en.kind === 'geom') { const st = en.state; return (st.buf?.byteLength || 0) + (st.src?.byteLength || 0) + (st.mask?.byteLength || 0); }
  return (en.data?.byteLength || 0) + (en.idx?.byteLength || 0);
}
function sparsePix(en) {
  const { r, data } = en, b = E.buf, W = E.W;
  let n = 0;
  for (let y = 0, k = 0; y < r.h; y++) for (let x = 0, i = ((y + r.y) * W + r.x) * 4; x < r.w; x++, i += 4, k += 4)
    if (b[i] !== data[k] || b[i + 1] !== data[k + 1] || b[i + 2] !== data[k + 2]) n++;
  if (n * 8 > data.length * 0.5) return en;   // 많이 바뀌었으면 그대로가 더 작음
  const idx = new Uint32Array(n), old = new Uint8Array(n * 4);
  let t = 0;
  for (let y = 0, k = 0; y < r.h; y++) for (let x = 0, i = ((y + r.y) * W + r.x) * 4; x < r.w; x++, i += 4, k += 4)
    if (b[i] !== data[k] || b[i + 1] !== data[k + 1] || b[i + 2] !== data[k + 2]) { idx[t] = i; old.set(data.subarray(k, k + 4), t * 4); t++; }
  return { kind: 'pixs', r, idx, data: old };
}
function pushUndo(en) {
  if (en.kind === 'pix' && en.data) en = sparsePix(en);
  E.undo.push(en); E.redo = [];
  let total = 0; for (const u of E.undo) total += undoSize(u);
  while (E.undo.length > 1 && (total > UNDO_BUDGET || E.undo.length > 40)) total -= undoSize(E.undo.shift());
  E.dirty = true; updateButtons();
}
function swapEntry(en) {
  if (en.kind === 'pixs') {
    const b = E.buf, d = en.data, idx = en.idx;
    for (let t = 0, k = 0; t < idx.length; t++, k += 4) {
      const i = idx[t];
      for (let c = 0; c < 4; c++) { const v = b[i + c]; b[i + c] = d[k + c]; d[k + c] = v; }
    }
    updateBase(en.r); composeRect(en.r.x, en.r.y, en.r.x + en.r.w, en.r.y + en.r.h);
  } else if (en.kind === 'pix') {
    const cur = getRegion(E.buf, 4, en.r); setRegion(E.buf, 4, en.r, en.data); en.data = cur;
    updateBase(en.r); composeRect(en.r.x, en.r.y, en.r.x + en.r.w, en.r.y + en.r.h);
  } else if (en.kind === 'mask') {
    const cur = getRegion(E.mask, 1, en.r); setRegion(E.mask, 1, en.r, en.data); en.data = cur;
    composeRect(en.r.x, en.r.y, en.r.x + en.r.w, en.r.y + en.r.h);
  } else if (en.kind === 'geom') {
    const cur = { W: E.W, H: E.H, buf: E.buf, src: E.src, mask: E.mask };
    setImage(en.state); en.state = cur;
  } else if (en.kind === 'maskAll') {
    const cur = E.mask, curBg = E.bg;
    E.mask = en.data; en.data = cur;
    setBg(en.bg, true); en.bg = curBg;
    composeAll();
  }
  requestDraw();
}
function undo() { const en = E.undo.pop(); if (!en) return; swapEntry(en); E.redo.push(en); updateButtons(); }
function redo() { const en = E.redo.pop(); if (!en) return; swapEntry(en); E.undo.push(en); updateButtons(); }
function updateButtons() {
  if (!E) return;
  $('#edUndo').disabled = !E.undo.length; $('#edRedo').disabled = !E.redo.length;
  $('#edApply').disabled = !E.dirty;
}

/* ---------- 배경 ---------- */
function setBg(mode, silent) {
  E.bg = mode;
  if (!silent) {
    E.dirty = true; updateButtons();
    composeAll();
  }
}
function ensureMask(fill) {
  if (E.mask) return;
  pushUndo({ kind: 'maskAll', data: null, bg: E.bg });
  E.mask = new Uint8Array(E.W * E.H).fill(fill);
  if (E.bg === 'none') setBg('mosaic', true);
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
    if (E.bg === 'none') setBg('mosaic', true);
    composeAll();
    ui.toast(rect ? '사각형 안에서 건프라를 찾고 나머지를 모자이크했어요. 잘못된 곳은 브러시로 다듬어 보세요' : '건프라를 찾고 배경을 모자이크했어요. 박스 그림 등이 건프라로 잡혔다면 사각형으로 범위를 좁히거나 🔲 칠하기로 가려 보세요', 4500);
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
  ensureMask(255);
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
  composeRect(x0, y0, x1, y1); requestDraw();
}

/* ---------- 먼지 자동 제거 ---------- */
function dustDab(p) {
  const r = stampBrush(E.op.sel, E.W, E.H, p.x, p.y, brushR(E.op.tool), 1, true, E.buf, false);
  const op = E.op;
  op.bx0 = Math.min(op.bx0, r.x); op.by0 = Math.min(op.by0, r.y); op.bx1 = Math.max(op.bx1, r.x + r.w); op.by1 = Math.max(op.by1, r.y + r.h);
}
// 얼룩 크기 슬라이더(1~100) → 사진 px (짧은 변의 0.6%~8.5%)
const stainS = v => Math.round(Math.min(E.W, E.H) * (0.005 + v / 100 * 0.08));
async function runDust(sel, rect, review = false) {
  const r = CFG.dust.dust, sens = CFG.dust.sens, tex = CFG.dust.tex;
  const big = rect.w * rect.h > 2.5e6;
  if (big) { busy('먼지 찾는 중…'); await new Promise(res => setTimeout(res, 30)); }
  const rr = { x: Math.max(0, rect.x - 4), y: Math.max(0, rect.y - 4) };   // AI로 채울 때 가장자리까지 담기게
  rr.w = Math.min(E.W, rect.x + rect.w + 4) - rr.x; rr.h = Math.min(E.H, rect.y + rect.h + 4) - rr.y;
  let beforeCv = null;
  if (review) { beforeCv = document.createElement('canvas'); beforeCv.width = E.W; beforeCv.height = E.H; beforeCv.getContext('2d').drawImage(E.out, 0, 0); }
  const before = getRegion(E.buf, 4, rr);
  const n = removeDust(E.buf, E.W, E.H, sel, rect, r, sens, tex);
  if (big) unbusy();
  if (!n) { setRegion(E.buf, 4, rr, before); ui.toast('지울 먼지를 못 찾았어요. 민감도를 올리거나 먼지 크기를 키워 보세요', 3500); return; }
  let viaAi = false;
  if (CFG.dust.ai && !review) {
    try { const res = await aiRefill(before, rr, '🪄 찾은 먼지를 AI로 채우는 중…'); viaAi = res.done > 0; }
    catch (e) { if (e.message !== 'cancel') ui.toast('AI를 쓰지 못해서 예전 방식으로 지웠어요: ' + e.message, 5000); }
    unbusy();
  }
  if (review) {
    updateBase(rr);
    composeRect(rr.x, rr.y, rr.x + rr.w, rr.y + rr.h);
    const spots = changedSpots(E.buf, E.W, before, rr);
    // 위에서 아래로, 같은 줄은 왼쪽부터
    const band = Math.max(40, E.H / 12);
    spots.sort((a, b) => Math.floor(a.y / band) - Math.floor(b.y / band) || a.x - b.x);
    startReview({ rr, before, beforeCv, spots, n });
    return;
  }
  pushUndo({ kind: 'pix', r: rr, data: before });
  updateBase(rr);
  composeRect(rr.x, rr.y, rr.x + rr.w, rr.y + rr.h); requestDraw();
  ui.toast(`먼지를 정리했어요${viaAi ? ' (AI로 채움)' : ''}. 마음에 안 들면 Ctrl+Z`, 2500);
}


/* ---------- 🪄 AI 지우개 (LaMa) ---------- */
// 칠한 곳을 AI가 주변 모양(패널 라인·모서리·무늬)을 이어서 새로 그려 채움. 칠한 곳 밖은 그대로
async function runAiErase(sel, rect) {
  const plan = planWindows(sel, E.W, E.H, rect);
  if (!plan.wins.length) return false;
  const rr = plan.rr, before = getRegion(E.buf, 4, rr), n = plan.wins.length;
  try {
    for (let k = 0; k < n;) {
      const B = Math.min(lamaBatch(), n - k), wins = plan.wins.slice(k, k + B);
      const outs = await runLamaMany(wins.map(win => prepWindow(E.buf, E.W, sel, win, plan)), { ...ui, busy }, n > 1 ? `🪄 AI가 지우는 중… ${k + B}/${n}` : '🪄 AI가 지우는 중…');
      wins.forEach((win, b) => compositeWindow(E.buf, E.W, win, outs[b], plan));
      k += B;
    }
  } catch (e) {
    setRegion(E.buf, 4, rr, before); unbusy();
    if (e.message !== 'cancel') ui.toast('AI 지우개를 쓰지 못했어요: ' + e.message, 6000);
    return false;
  }
  unbusy();
  pushUndo({ kind: 'pix', r: rr, data: before });
  updateBase(rr);
  composeRect(rr.x, rr.y, rr.x + rr.w, rr.y + rr.h); requestDraw();
  learnMiss(before, rr, sel);
  const big = plan.wins.some(w => !w.native);
  ui.toast(big ? 'AI로 지웠어요. 넓게 칠한 곳은 조금 흐릴 수 있어요 — 작게 나눠 칠하면 더 선명해요 (되돌리기 Ctrl+Z)' : 'AI로 지웠어요. 어색하면 Ctrl+Z 후 조금 더 넉넉히 칠해 보세요', 3000);
  return true;
}
function aiStroke(op, rect) {
  if (CFG.ai.instant) { runAiErase(op.sel, rect).then(() => requestDraw()); return; }
  const P = E.aiPend ||= { sel: op.sel, x0: E.W, y0: E.H, x1: 0, y1: 0, paths: [] };
  P.x0 = Math.min(P.x0, rect.x); P.y0 = Math.min(P.y0, rect.y); P.x1 = Math.max(P.x1, rect.x + rect.w); P.y1 = Math.max(P.y1, rect.y + rect.h);
  P.paths.push({ pts: op.pts, R: brushR('ai') });
  syncOpts();
}
async function aiRunPending() {
  const P = E?.aiPend; if (!P || isBusy()) return;
  const ok = await runAiErase(P.sel, { x: P.x0, y: P.y0, w: P.x1 - P.x0, h: P.y1 - P.y0 });
  if (ok && E) { E.aiPend = null; syncOpts(); requestDraw(); }
}
function aiClearPending() { if (!E?.aiPend) return; E.aiPend = null; syncOpts(); requestDraw(); }

/* ---------- AI 얼룩 자동 찾기 ---------- */
// 건프라 영역: AI로 한 번 찾아 기억 (사진이 바뀌면 다시). 모자이크용 칠한 범위(E.mask)는 건프라 영역이 아니라서 안 씀
async function subjectMask() {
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
/* 박스 그림 제외: 박스 아래 모서리(가로로 곧은 경계)가 보이고 그 위가 그림이면
   찾을 곳 = 모서리 아래(바닥·매트) + AI가 찾은 건프라(조금 넓게).
   모서리를 못 찾거나(가까이 찍은 사진 등) 위쪽이 평평한 배경지면 null = 예전처럼 전체에서 찾음
   (AI의 건프라 구분은 가까이 찍으면 일부만 잡을 때가 있어서, 그것만 믿고 좁히지 않음) */
function searchArea(subj) {
  const W = E.W, H = E.H;
  const r = stainCore(E.buf, W, H, { rect: { x: 0, y: 0, w: W, h: H }, sel: null, subj, S: stainS(CFG.stain.scale), strength: 1, mode: 'both', auto: true, sens: 50, floorOnly: true, floorOut: true });
  if (!r.floor) return null;
  const { qw, qh, f } = r, n = qw * qh;
  const cut = cutAtBoxEdge(r.floor, qw, qh, f, subj, true);
  if (!cut) return null;
  const ok = new Uint8Array(n);
  for (let y = 0; y < qh; y++) for (let x = 0; x < qw; x++) if (y >= cut.lineY(x) + 2) ok[y * qw + x] = 1;
  if (cut.sb) { const sd = dilate(cut.sb, qw, qh, Math.max(2, Math.round(12 / f))); for (let q = 0; q < n; q++) if (sd[q]) ok[q] = 1; }
  const sel = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    const qy = Math.min(qh - 1, (y / f) | 0) * qw, o = y * W;
    for (let x = 0; x < W; x++) sel[o + x] = ok[qy + Math.min(qw - 1, (x / f) | 0)];
  }
  return { sel };
}
/* 박스 아래 모서리(가로로 길게 곧은 경계) 찾기 → 그 위쪽이 그림(무늬·색이 많은 곳)이면 바닥에서 뺌
   어두운 박스와 검은 매트처럼 차이가 작아도, 한 방향으로 곧게 이어진 경계는 잘 보임 */
function cutAtBoxEdge(floor, qw, qh, f, subj, info) {
  const c = boxCut(E.buf, E.W, E.H, floor, qw, qh, f, subj);
  if (!c) return false;
  if (info) return c;
  for (let y = 0; y < qh; y++) for (let x = 0; x < qw; x++) if (y < c.lineY(x) + 2) floor[y * qw + x] = 0;
  return true;
}
/* ---------- 내 보정으로 배우기 ---------- */
const LEARN = { samples: null, info: null, loading: null };
function learnOn() { return CFG.auto.learn && !!LEARN.info?.active; }
async function learnLoad() {
  if (LEARN.samples) return;
  LEARN.loading ||= (async () => {
    try { const r = await ui.api('learn'); LEARN.samples = r.samples || []; LEARN.past = r.past || []; LEARN.info = train(LEARN.samples); }
    catch { LEARN.samples = []; LEARN.past = []; LEARN.info = train([]); }
    learnUI();
  })();
  return LEARN.loading;
}
async function learnAdd(add, past) {
  await learnLoad();
  LEARN.samples.push(...add); if (past) LEARN.past.push(...past);
  LEARN.info = train(LEARN.samples);
  learnUI();
  try { await ui.api('learn', { body: { add, past: past || [], model: LEARN.info.model ? { ...LEARN.info.model, bacc: LEARN.info.bacc } : null } }); }
  catch (e) { ui.toast('학습 기록을 저장하지 못했어요: ' + e.message, 4000); }
}
// AI 지우개로 직접 지운 곳 안의 작은 먼지 = 자동 찾기가 놓친 먼지 (넓게 지운 곳은 먼지가 아니라 물건일 수 있어서 뺌)
function learnMiss(before, rr, sel) {
  if (E.review || rr.w * rr.h > E.W * E.H * 0.04) return;
  try {
    const sm = new Uint8Array(rr.w * rr.h); let on = 0;
    for (let y = 0; y < rr.h; y++) for (let x = 0; x < rr.w; x++) if (sel[(y + rr.y) * E.W + x + rr.x]) { sm[y * rr.w + x] = 1; on++; }
    if (!on || on > E.W * E.H * 0.01) return;
    let subj = null;
    if (E.subj) { subj = new Uint8Array(rr.w * rr.h); for (let y = 0; y < rr.h; y++) subj.set(E.subj.subarray((y + rr.y) * E.W + rr.x, (y + rr.y) * E.W + rr.x + rr.w), y * rr.w); }
    const rect = { x: 0, y: 0, w: rr.w, h: rr.h };
    const c = dustCandidates(before, rr.w, rr.h, sm, rect, CFG.dust.dust, 95, CFG.dust.tex);
    if (!c.length || c.length > 30) return;
    learnAdd(c.map(sp => ({ f: spotFeatures(before, rr.w, rr.h, sp, rect, { subj, ox: rr.x, oy: rr.y, fullW: E.W, fullH: E.H, kind: 'dust' }), y: 1, src: 'miss' })));
  } catch (e) { console.warn('learnMiss', e); }
}
function learnUI() {
  const el = $('#learnInfo'); if (!el || !LEARN.info) return;
  const i = LEARN.info, srcN = k => LEARN.samples.filter(s => s.src === k).length;
  const need = [];
  if (i.n < LEARN_MIN.total) need.push(`찾은 곳 ${LEARN_MIN.total - i.n}곳 더`);
  if (i.neg < LEARN_MIN.each) need.push(`살린 곳 ${LEARN_MIN.each - i.neg}곳 더`);
  if (i.pos < LEARN_MIN.each) need.push(`지운 곳 ${LEARN_MIN.each - i.pos}곳 더`);
  el.innerHTML = `배운 곳 <b>${i.n.toLocaleString()}</b> (지운 곳 ${i.pos.toLocaleString()} · 살린 곳 ${i.neg.toLocaleString()}` +
    `${srcN('miss') ? ` · 직접 지운 먼지 ${srcN('miss')}` : ''}${srcN('past') ? ` · 예전 보정에서 ${srcN('past').toLocaleString()}` : ''})<br>` +
    (need.length ? `아직 배우는 중 — ${need.join(', ')} 필요` : i.active ? `✅ 사용 중 · 처음 보는 곳 맞힌 비율 ${Math.round(i.bacc * 100)}%` : `맞힌 비율이 ${Math.round(i.bacc * 100)}%라 아직 안 써요 (${Math.round(LEARN_MIN.bacc * 100)}% 넘으면 사용)`);
}
// 예전에 보정해 저장한 사진(원본 폴더의 원본 ↔ 보정본)으로 배우기
async function learnPast() {
  if (!E || isBusy() || E.review) return;
  await learnLoad();
  let pairs;
  try { pairs = (await ui.api('learn/pairs')).pairs; } catch (e) { return ui.toast(e.message, 4000); }
  const done = new Set(LEARN.past), todo = pairs.filter(p => !done.has(p.edited));
  if (!todo.length) return ui.toast(pairs.length ? '예전에 보정한 사진은 이미 다 배웠어요' : '이 폴더 아래에서 예전에 보정해 저장한 사진(원본 폴더의 원본)을 못 찾았어요', 4000);
  const ok = await ui.confirmDlg('예전 보정으로 배우기', `보정해서 저장한 사진 <b>${todo.length}장</b>의 원본과 보정본을 비교해, 어디를 지웠는지 배워요.<br>사진마다 AI로 건프라를 찾고 먼지 후보를 다시 찾아서 시간이 걸려요 (중간에 멈출 수 있어요).<br>자르기·회전·모자이크로 많이 바뀐 사진은 건너뛰어요.`, [['취소', false], ['배우기', true, 'primary']]);
  if (!ok) return;
  E.aiStop = false;
  const stop = $('#edBusyStop'); stop.hidden = false; stop.onclick = () => { E.aiStop = true; stop.hidden = true; };
  const load = async p => {
    const blob = await (await fetch(`/api/file?path=${encodeURIComponent(p)}&orig=1&t=${ui.TOKEN}`)).blob();
    const bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' });
    const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height;
    const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(bmp, 0, 0); bmp.close();
    return { c, W: c.width, H: c.height, d: x.getImageData(0, 0, c.width, c.height).data };
  };
  let learned = 0, skipped = 0, k = 0;
  const add = [], past = [];
  try {
    for (const p of todo) {
      if (E.aiStop) break;
      busy(`📚 예전 보정으로 배우는 중… ${++k}/${todo.length}`); await new Promise(r => setTimeout(r, 20));
      try {
        const a = await load(p.orig), b = await load(p.edited);
        past.push(p.edited);
        const dm = a.W === b.W && a.H === b.H ? diffMask(a.d, b.d, a.W, a.H) : null;
        if (!dm) { skipped++; continue; }
        let subj = null;
        try { subj = upsampleProb(await runIsnet(a.c, { x: 0, y: 0, w: a.W, h: a.H }, { ...ui, busy: () => { } }), a.W, a.H); } catch { subj = null; }
        add.push(...harvest(a.d, a.W, a.H, dm.mask, { dust: CFG.dust.dust, sens: CFG.dust.sens, tex: CFG.dust.tex, subj }));
        learned++;
      } catch (e) { skipped++; console.warn('learnPast', p, e); }
    }
  } finally { stop.hidden = true; unbusy(); }
  if (add.length || past.length) await learnAdd(add, past);
  ui.toast(`예전 보정 사진 ${learned}장에서 ${add.length.toLocaleString()}곳을 배웠어요${skipped ? ` (많이 바뀌었거나 못 읽은 ${skipped}장은 건너뜀)` : ''}`, 5000);
}
async function learnReset() {
  const ok = await ui.confirmDlg('학습 기록 지우기', '지금까지 배운 기록을 모두 지우고 처음부터 다시 배워요.', [['취소', false], ['지우기', true, 'primary']]);
  if (!ok) return;
  try { await ui.api('learn', { body: { reset: true } }); LEARN.samples = []; LEARN.past = []; LEARN.info = train([]); learnUI(); ui.toast('학습 기록을 지웠어요', 2000); }
  catch (e) { ui.toast(e.message, 4000); }
}
$('#learnPast').onclick = () => learnPast();
$('#learnReset').onclick = () => learnReset();
$('#autoLearn').onchange = e => { CFG.auto.learn = e.target.checked; saveCfg(); };

/* ---------- 🔍 자동 찾아 지우기: 먼지·얼룩을 찾고, 찾은 곳을 AI 지우개로 채움 ---------- */
// 예전 방식으로 고친 곳(before와 달라진 픽셀)을 AI로 다시 채움. 멈추면 남은 곳은 예전 방식 그대로 둠
async function aiRefill(before, rr, label) {
  const W = E.W, H = E.H, buf = E.buf, sel = new Uint8Array(W * H);
  let x0 = W, y0 = H, x1 = -1, y1 = -1;
  for (let y = 0; y < rr.h; y++) {
    let i = ((y + rr.y) * W + rr.x) * 4, j = y * rr.w * 4;
    for (let x = 0; x < rr.w; x++, i += 4, j += 4) {
      if (buf[i] === before[j] && buf[i + 1] === before[j + 1] && buf[i + 2] === before[j + 2]) continue;
      const gx = x + rr.x, gy = y + rr.y; sel[gy * W + gx] = 1;
      if (gx < x0) x0 = gx; if (gx > x1) x1 = gx; if (gy < y0) y0 = gy; if (gy > y1) y1 = gy;
    }
  }
  if (x1 < 0) return { done: 0, total: 0 };
  // 다루는 범위가 rr 밖으로 나가지 않게 (되돌리기·검토가 rr 기준)
  const inner = { x: Math.max(rr.x + 4, x0), y: Math.max(rr.y + 4, y0) };
  inner.w = Math.min(rr.x + rr.w - 4, x1 + 1) - inner.x; inner.h = Math.min(rr.y + rr.h - 4, y1 + 1) - inner.y;
  const plan = planWindows(sel, W, H, inner.w > 0 && inner.h > 0 ? inner : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 });
  const n = plan.wins.length, stop = $('#edBusyStop');
  E.aiStop = false; stop.disabled = false; stop.hidden = n < 2;
  let k = 0;
  try {
    while (k < n) {
      if (E.aiStop) break;
      const B = Math.min(lamaBatch(), n - k), wins = plan.wins.slice(k, k + B);
      const list = wins.map(win => prepWindow(buf, W, sel, win, plan));
      const pos = B > 1 ? `${k + 1}~${k + B}/${n}` : `${k + 1}/${n}`;
      const outs = await runLamaMany(list, { ...ui, busy }, n > 1 ? `${label} ${pos}` : label);
      wins.forEach((win, b) => compositeWindow(buf, W, win, outs[b], plan));
      k += B;
    }
  } finally { stop.hidden = true; }
  return { done: k, total: n };
}
// 먼지 AI 기준: 민감도(1~100)가 높을수록 낮은 확률도 지움. 기본 55 → 0.3
// (학습에 안 쓴 폴더에서 맞춘 값: 이때 예전 방식만큼 눈에 띄는 먼지를 찾으면서 잘못 찾는 곳은 약 12% 적음)
function netThr() { return Math.max(0.05, Math.min(0.8, 0.3 + (55 - CFG.dust.sens) * 0.004)); }
/* 🧠 먼지 AI: ① 예전 방식으로 후보를 넉넉히 찾고(배울 때와 같은 설정) ② AI가 사진+후보를 보고 진짜 지울 곳을 고름
   → AI가 고른 곳만 남기고(예전 방식이 채운 값 그대로), 후보에 없던 곳은 주변 색으로 메움. all = 손대기 전 RGBA */
async function netDust(all) {
  const W = E.W, H = E.H, buf = E.buf, n = W * H;
  removeDust(buf, W, H, null, { x: 0, y: 0, w: W, h: H }, 6, 65, true);
  const w = W >> 1, h = H >> 1, cls = new Uint8Array(w * h), chg = new Uint8Array(n);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const q = y * W + x, i = q * 4;
    if (buf[i] !== all[i] || buf[i + 1] !== all[i + 1] || buf[i + 2] !== all[i + 2]) {
      chg[q] = 1; if ((y >> 1) < h && (x >> 1) < w) cls[(y >> 1) * w + (x >> 1)] = 1;
    }
  }
  const { d } = halfRGBA(all, W, H);
  const prob = await runDustNet(d, window.__gpt ? cls.slice() : cls, w, h, { ...ui, busy });
  if (E?.buf !== buf) throw new Error('cancel');
  if (window.__gpt) window.__gpt.dust = { prob, cls, w, h, d: halfRGBA(all, W, H).d };   // 시험용
  const holes = holesFromProb(prob, w, h, W, H, netThr(), 2), fill = new Uint8Array(n);
  for (let q = 0, i = 0; q < n; q++, i += 4) {
    if (!holes[q]) { if (chg[q]) { buf[i] = all[i]; buf[i + 1] = all[i + 1]; buf[i + 2] = all[i + 2]; } }
    else if (!chg[q]) fill[q] = 1;
  }
  fillHoles(buf, W, H, fill);
  let k = 0;
  for (let i = 0; i < buf.length; i += 4) if (buf[i] !== all[i] || buf[i + 1] !== all[i + 1] || buf[i + 2] !== all[i + 2]) k++;
  return k;
}
async function autoAll() {
  if (!E || isBusy() || E.review) return;
  if (!CFG.auto.dust && !CFG.auto.stain) return ui.toast('먼지 찾기나 얼룩 찾기 중 하나는 켜 주세요', 2500);
  const full = { x: 0, y: 0, w: E.W, h: E.H };
  let subj = null;
  const T = { t0: performance.now() }, sec = (a, b) => ((b - a) / 1000).toFixed(1);
  const useNet = CFG.auto.dust && CFG.auto.net;
  if (CFG.auto.stain || (CFG.auto.noBox && !useNet) || (useNet && learnOn())) {   // 배운 판별 모델은 '건프라 위인지'도 봄
    try { busy('AI가 건프라를 찾는 중…'); subj = await subjectMask(); }
    catch (e) { if (e.message === 'cancel') { unbusy(); return; } ui.toast('AI를 쓸 수 없어서 건프라 구분 없이 찾아요 (' + e.message + ')', 4000); subj = null; }
    if (!E) return;
  }
  T.t1 = performance.now();
  busy('먼지·얼룩 찾는 중…'); await new Promise(r => setTimeout(r, 30));
  let area = null;
  if (CFG.auto.noBox && CFG.auto.dust && !useNet) {
    try { area = searchArea(subj); } catch (e) { area = null; console.warn(e); }
  }
  const beforeCv = document.createElement('canvas'); beforeCv.width = E.W; beforeCv.height = E.H; beforeCv.getContext('2d').drawImage(E.out, 0, 0);
  const all = getRegion(E.buf, 4, full);
  let nd = 0, ns = 0, netOk = false;
  try {
    if (useNet) {
      try { nd = await netDust(all); netOk = true; }
      catch (e) {
        if (e.message === 'cancel') { if (E) setRegion(E.buf, 4, full, all); unbusy(); return; }
        E.buf.set(all); ui.toast('먼지 AI를 쓰지 못해서 예전 방식으로 찾아요 (' + e.message + ')', 4000);
      }
      if (!E) return;
      busy('먼지·얼룩 찾는 중…');
    }
    if (CFG.auto.dust && !netOk) nd = removeDust(E.buf, E.W, E.H, area?.sel || null, full, CFG.dust.dust, learnOn() ? Math.min(100, CFG.dust.sens + 10) : CFG.dust.sens, CFG.dust.tex);
    area = null;
    var afterDust = CFG.auto.stain ? E.buf.slice() : null;   // 얼룩이 바꾼 곳을 따로 알아 두려고 (원 색 구분)
    if (CFG.auto.stain) {
      const res = stainCore(E.buf, E.W, E.H, { rect: full, sel: null, subj, S: stainS(CFG.stain.scale), strength: 1, mode: CFG.stain.mode, auto: true, sens: CFG.stain.sens, texMatch: true, floorOnly: CFG.auto.noBox, floorHook: CFG.auto.noBox ? (fl, qw, qh, f) => cutAtBoxEdge(fl, qw, qh, f, subj) : null });
      ns = res?.changed ? res.comps.length : 0;
    }
  } catch (e) { setRegion(E.buf, 4, full, all); unbusy(); ui.toast('찾다가 문제가 생겼어요: ' + e.message, 4000); return; }
  let stainSel = null;
  if (afterDust && ns) {
    stainSel = new Uint8Array(E.W * E.H); const b = E.buf;
    for (let q = 0, i = 0; q < stainSel.length; q++, i += 4) if (b[i] !== afterDust[i] || b[i + 1] !== afterDust[i + 1] || b[i + 2] !== afterDust[i + 2]) stainSel[q] = 1;
  }
  afterDust = null;
  // 학습: 찾은 곳(후보)마다 특징을 재 두고, 모델이 있으면 살릴 것 같은 곳은 빼거나 검토에서 미리 '그대로 둠'
  let cands = [], dropped = 0;
  if (nd || ns) {
    busy('찾은 곳 살펴보는 중…'); await new Promise(r => setTimeout(r, 20));
    cands = changedSpots(E.buf, E.W, all, full);
    // 배운 판별 모델(검토에서 살린 곳 등)은 먼지 AI가 찾은 곳에도 씀 — 먼지 AI는 예전 보정 사진으로, 판별 모델은 검토 결과로 배움
    const m = learnOn() ? LEARN.info.model : null;
    for (const sp of cands) {
      let k = 0; if (stainSel) for (let t = 0; t < sp.px.length; t++) k += stainSel[sp.px[t]];
      sp.kind = stainSel && k > sp.px.length * 0.4 ? 'stain' : 'dust';
      sp.f = spotFeatures(all, E.W, E.H, sp, full, { subj, kind: sp.kind });
      sp.p = m ? predict(m, sp.f) : 1;
      if (sp.p < P_DROP) { setSpot(E.buf, E.W, all, full, sp, true); dropped++; }
      sp.px = null; sp.after = null;   // 위치(상자)와 특징만 남김
    }
    if (dropped && dropped === cands.length) { nd = 0; ns = 0; }
  }
  if (!nd && !ns) {
    setRegion(E.buf, 4, full, all); unbusy(); beforeCv.width = 1;
    ui.toast(dropped ? `찾은 ${dropped}곳이 모두 그동안 살려 두던 것과 비슷해서 그대로 뒀어요` : '눈에 띄는 먼지·얼룩을 못 찾았어요. 민감도를 올리거나 🪄 AI 지우개(A)로 직접 칠해 보세요', 4500); return;
  }
  let how = '', aiN = 0;
  T.t2 = performance.now();
  if (CFG.auto.ai) {
    try {
      const r = await aiRefill(all, full, '🪄 찾은 곳을 AI로 채우는 중…'); aiN = r.done;
      how = r.done < r.total ? ` — AI로 채운 묶음 ${r.done}/${r.total}, 나머지는 예전 방식` : ' — AI로 채웠어요';
    } catch (e) { if (e.message !== 'cancel') ui.toast('AI를 쓰지 못해서 예전 방식으로 고쳤어요: ' + e.message, 5000); how = ' — 예전 방식'; }
  }
  T.t3 = performance.now();
  const dev = aiDevice() ? ` (${aiDevice()})` : '';
  E.lastTiming = `⏱ ${subj ? `건프라 찾기 ${sec(T.t0, T.t1)}초 · ` : ''}${netOk ? '🧠 먼지 AI' : '먼지'}·얼룩 찾기 ${sec(T.t1, T.t2)}초` + (CFG.auto.ai ? ` · AI 채우기 ${aiN}곳 묶음 ${sec(T.t2, T.t3)}초${dev}` : '') + ` · 합계 ${sec(T.t0, T.t3)}초`;
  unbusy();
  if (!E) return;
  updateBase(full);
  composeAll();
  const spots = changedSpots(E.buf, E.W, all, full);
  // 원 색: 얼룩이 바꾼 픽셀이 많은 덩어리는 얼룩(파랑), 나머지는 먼지(빨강)
  for (const sp of spots) {
    let k = 0; if (stainSel) for (let t = 0; t < sp.px.length; t++) k += stainSel[sp.px[t]];
    sp.kind = stainSel && k > sp.px.length * 0.4 ? 'stain' : 'dust';
  }
  const band = Math.max(40, E.H / 12);
  spots.sort((a, b) => Math.floor(a.y / band) - Math.floor(b.y / band) || a.x - b.x);
  // 후보를 최종 덩어리에 연결 (검토 결과를 학습 자료로) + 살릴 것 같은 덩어리는 미리 '그대로 둠'
  let preKept = 0;
  const live = cands.filter(c => c.p >= P_DROP);
  for (const c of live) {
    const cx = c.bx + c.bw / 2, cy = c.by + c.bh / 2;
    const sp = spots.find(s => cx >= s.bx && cx < s.bx + s.bw && cy >= s.by && cy < s.by + s.bh);
    if (sp) (sp.cands ||= []).push(c);
  }
  for (const sp of spots) if (sp.cands && sp.cands.every(c => c.p < P_KEEP)) { setSpot(E.buf, E.W, all, full, sp, true); sp.keep = true; sp.pre = true; preKept++; }
  if (preKept) { updateBase(full); composeAll(); }
  if (dropped || preKept) how += ` · 학습: ${dropped ? `${dropped}곳은 빼고` : ''}${dropped && preKept ? ', ' : ''}${preKept ? `${preKept}곳은 '그대로 둠'으로 표시(초록 점선, 누르면 지움)` : ''}`;
  startReview({ rr: full, before: all, beforeCv, spots, n: spots.length, noun: nd && ns ? '먼지·얼룩' : nd ? '먼지' : '얼룩', how, timing: E.lastTiming });
}

/* ---------- 먼지 검토 (반영하기 / 되돌리기) ---------- */
function startReview(R) {
  E.review = { noun: '먼지', ...R, idx: -1, marks: $('#rvMarks').checked, ops: [], redo: [] };
  $('#rvNoun').textContent = E.review.noun;
  $('#rvHow').textContent = E.review.how || '';
  $('#rvTime').textContent = E.review.timing || ''; $('#rvTime').hidden = !E.review.timing;
  $('#rvBlueTxt').hidden = !R.spots.some(sp => sp.kind === 'stain');
  E.op = null;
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
  updateBase(r);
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
  const add = [];
  // 미리 '그대로 둠'으로 표시한 곳을 손대지 않았으면 배우지 않음 (모델이 스스로를 정답으로 삼지 않게)
  for (const sp of R.spots) if (!(sp.pre && sp.keep)) for (const c of sp.cands || []) add.push({ f: c.f, y: sp.keep ? 0 : 1, src: 'review' });
  endReview();
  if (add.length) learnAdd(add);
  ui.toast(`${R.noun} ${n.toLocaleString()}곳을 지웠어요${kept ? ` (${kept.toLocaleString()}곳은 그대로 둠)` : ''}. 마음이 바뀌면 Ctrl+Z`, 3000);
}
function rvRevert() {
  const R = E?.review; if (!R) return;
  setRegion(E.buf, 4, R.rr, R.before);
  updateBase(R.rr);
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
/* 수직 맞추기: 위(+)나 아래(−)로 모인 세로선을 나란하게 — 좁은 쪽 모서리를 바깥으로 펴는 원근 보정
   q = 사진 위에서 결과의 네 모서리(왼위·오위·오아래·왼아래)가 오는 자리 */
function vertQuad(W, H, v) {
  const d = Math.abs(v) / 100 * W / 2;
  return v > 0 ? [{ x: d, y: 0 }, { x: W - d, y: 0 }, { x: W, y: H }, { x: 0, y: H }]
    : [{ x: 0, y: 0 }, { x: W, y: 0 }, { x: W - d, y: H }, { x: d, y: H }];
}
// 미리 보기: 줄인 사진을 펴서 캔버스로 (슬라이더 움직일 때마다, 한 프레임에 한 번)
function vertPreview() {
  const g = E.geom;
  if (g.vpv && g.vpvAt === g.vert) return true;
  if (!E.pvSmall) {
    const k = Math.min(1, 1400 / Math.max(E.W, E.H)), w = Math.max(8, Math.round(E.W * k)), h = Math.max(8, Math.round(E.H * k));
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const x = c.getContext('2d', { willReadFrequently: true }); x.imageSmoothingQuality = 'high'; x.drawImage(E.out, 0, 0, w, h);
    E.pvSmall = { w, h, d: x.getImageData(0, 0, w, h).data };
  }
  const { w, h, d } = E.pvSmall, out = warp(d, w, h, 4, vertQuad(w, h, g.vert), w, h);
  if (!out) return false;
  if (!g.vpv) { g.vpv = document.createElement('canvas'); g.vpv.width = w; g.vpv.height = h; }
  g.vpv.getContext('2d').putImageData(new ImageData(out, w, h), 0, 0);
  g.vpvAt = g.vert;
  return true;
}
function vertText(v) { return v ? `${v > 0 ? '+' : '−'}${Math.abs(v).toFixed(1)} (${v > 0 ? '위' : '아래'}를 넓힘)` : '0'; }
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
  return (g.rot % 360) !== 0 || Math.abs(g.straight) > 0.01 || Math.abs(g.vert || 0) > 0.01 || r.x > 0.5 || r.y > 0.5 || Math.abs(r.w - E.W) > 1 || Math.abs(r.h - E.H) > 1;
}
function resetGeom() {
  E.geom = { rot: 0, straight: 0, vert: 0, ratio: E.geom?.ratio || 'free' };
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
  if (E.op?.kind === 'crop' || Math.abs(E.geom.straight) > 0 || E.geom.vert) { for (let k = 1; k < 12; k++) { vctx.moveTo(r.x + r.w * k / 12, r.y); vctx.lineTo(r.x + r.w * k / 12, r.y + r.h); vctx.moveTo(r.x, r.y + r.h * k / 12); vctx.lineTo(r.x + r.w, r.y + r.h * k / 12); } }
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
  E.aiPend = null; E.persp = null; $('#perspRow').hidden = true;   // 크기가 바뀌면 모아 둔 칠한 곳은 버림
  E.W = st.W; E.H = st.H; E.buf = st.buf; E.src = st.src; E.mask = st.mask; E.mos = null;
  E.base.width = E.W; E.base.height = E.H; E.bctx.putImageData(new ImageData(E.buf, E.W, E.H), 0, 0);
  E.out.width = E.W; E.out.height = E.H;
  E.cmp = null; E.geom = null; E.subj = null; E.pvSmall = null;
  composeAll();
  if (E.tool === 'crop') { resetGeom(); }
  fit();
}
function applyGeom() {
  const g = E.geom; if (!g) return;
  const r = { x: Math.round(g.rect.x), y: Math.round(g.rect.y), w: Math.round(g.rect.w), h: Math.round(g.rect.h) };
  const ang = geomAngle(), vq = g.vert ? vertQuad(E.W, E.H, g.vert) : null;
  if (!ang && !vq && r.x <= 0 && r.y <= 0 && r.w >= E.W && r.h >= E.H) { ui.toast('바뀐 게 없어요'); return; }
  // 수직 맞추기는 돌리고 자르기 전에 먼저 (원본 크기 그대로 폄)
  const toCanvas = d => { const c = document.createElement('canvas'); c.width = E.W; c.height = E.H; c.getContext('2d').putImageData(new ImageData(d, E.W, E.H), 0, 0); return c; };
  const baseC = vq ? toCanvas(warp(E.buf, E.W, E.H, 4, vq, E.W, E.H)) : E.base;
  const srcC = vq ? toCanvas(warp(E.src, E.W, E.H, 4, vq, E.W, E.H)) : cmpCanvas();
  const maskV = vq && E.mask ? warp(E.mask, E.W, E.H, 1, vq, E.W, E.H) : E.mask;
  const xform = (srcCanvas, bg) => {
    const c = document.createElement('canvas'); c.width = r.w; c.height = r.h;
    const x = c.getContext('2d', { willReadFrequently: true });
    x.fillStyle = bg; x.fillRect(0, 0, r.w, r.h);
    x.imageSmoothingEnabled = true; x.imageSmoothingQuality = 'high';
    x.translate(-r.x, -r.y); x.translate(E.W / 2, E.H / 2); x.rotate(ang); x.translate(-E.W / 2, -E.H / 2);
    x.drawImage(srcCanvas, 0, 0);
    return x.getImageData(0, 0, r.w, r.h).data;
  };
  const buf = xform(baseC, '#fff');
  const src = xform(srcC, '#fff');
  let mask = null;
  if (maskV) {
    const mc = document.createElement('canvas'); mc.width = E.W; mc.height = E.H;
    const id = new ImageData(E.W, E.H);
    for (let i = 0, k = 0; i < maskV.length; i++, k += 4) { id.data[k] = id.data[k + 1] = id.data[k + 2] = maskV[i]; id.data[k + 3] = 255; }
    mc.getContext('2d').putImageData(id, 0, 0);
    const d = xform(mc, '#000');
    mask = new Uint8Array(r.w * r.h);
    for (let i = 0; i < mask.length; i++) mask[i] = d[i * 4];
  }
  pushUndo({ kind: 'geom', state: { W: E.W, H: E.H, buf: E.buf, src: E.src, mask: E.mask } });
  setImage({ W: r.w, H: r.h, buf, src, mask });
  setTool(E.prevTool && E.prevTool !== 'crop' ? E.prevTool : 'dust');
  ui.toast(`잘랐어요 (${r.w} × ${r.h}). 되돌리려면 Ctrl+Z`);
}
$('#rotL').onclick = () => { if (!E?.geom) return; E.geom.rot = (E.geom.rot + 3) % 4; E.geom.rect = fitRatio(inscribed()); requestDraw(); };
$('#rotR').onclick = () => { if (!E?.geom) return; E.geom.rot = (E.geom.rot + 1) % 4; E.geom.rect = fitRatio(inscribed()); requestDraw(); };
$('#straight').oninput = e => { if (!E?.geom) return; E.geom.straight = +e.target.value; $('#straightVal').textContent = E.geom.straight.toFixed(1) + '°'; E.geom.rect = fitRatio(inscribed()); requestDraw(); };
$('#vert').oninput = e => { if (!E?.geom) return; E.geom.vert = +e.target.value; $('#vertVal').textContent = vertText(E.geom.vert); requestDraw(); };
$('#cropRatio').onchange = e => { if (!E?.geom) return; E.geom.ratio = e.target.value; E.geom.rect = fitRatio(E.geom.ratio === 'free' ? inscribed() : E.geom.rect.w > 0 ? inscribed() : inscribed()); requestDraw(); };
$('#cropReset').onclick = () => { if (!E) return; resetGeom(); setTool('crop'); requestDraw(); };
$('#cropApply').onclick = () => E && applyGeom();

/* ---------- 크기 원 미리 보기: 먼지·얼룩 크기 슬라이더를 움직이면 사진 가운데에 그 크기의 원 ---------- */
function showSizePreview(kind) {
  if (!E) return;
  E.sizePv = { kind, t: performance.now() }; requestDraw();
  clearTimeout(E.sizePvT); E.sizePvT = setTimeout(requestDraw, 2300);
}
function drawSizePreview(lw) {
  const p = panel(), v = E.view, cx = (p.w / 2 - v.tx) / v.s, cy = (p.top + p.h / 2 - v.ty) / v.s;
  const dust = E.sizePv.kind === 'dust', r = dust ? CFG.dust.dust : stainS(CFG.stain.scale), color = dust ? '#ff2d2d' : '#3aa0ff';
  const R = Math.max(r, 3 * lw);
  vctx.setLineDash([]);
  vctx.lineWidth = 4 * lw; vctx.strokeStyle = 'rgba(0,0,0,.6)'; vctx.beginPath(); vctx.arc(cx, cy, R, 0, Math.PI * 2); vctx.stroke();
  vctx.lineWidth = 2 * lw; vctx.strokeStyle = color; vctx.beginPath(); vctx.arc(cx, cy, R, 0, Math.PI * 2); vctx.stroke();
  vctx.fillStyle = dust ? 'rgba(255,45,45,.18)' : 'rgba(58,160,255,.18)'; vctx.fill();
  const txt = dust ? `먼지 크기: 이 원(지름 ${r * 2}px)보다 작은 점 · 민감도 ${CFG.dust.sens}` : `얼룩 크기: 이 원(지름 ${r * 2}px) 정도까지 · 민감도 ${CFG.stain.sens}`;
  vctx.font = `${13 * lw}px Pretendard, sans-serif`; vctx.textAlign = 'center';
  const ty = cy + R + 20 * lw, tw = vctx.measureText(txt).width;
  vctx.fillStyle = 'rgba(0,0,0,.72)'; vctx.fillRect(cx - tw / 2 - 8 * lw, ty - 15 * lw, tw + 16 * lw, 22 * lw);
  vctx.fillStyle = '#fff'; vctx.fillText(txt, cx, ty); vctx.textAlign = 'start';
}

/* ---------- 📐 반듯하게 펴기 (원근 보정) ---------- */
function perspStart(q) {
  const m = Math.min(E.W, E.H) * 0.06;
  E.persp = { q: q ? q.map(p => ({ x: Math.max(0, Math.min(E.W, p.x)), y: Math.max(0, Math.min(E.H, p.y)) })) : [{ x: m, y: m }, { x: E.W - m, y: m }, { x: E.W - m, y: E.H - m }, { x: m, y: E.H - m }] };
  $('#perspRow').hidden = false; requestDraw();
}
function perspHit(p) {
  const R = 16 / E.view.s; let best = -1, bd = R;
  E.persp.q.forEach((c, i) => { const d = Math.hypot(p.x - c.x, p.y - c.y); if (d <= bd) { bd = d; best = i; } });
  return best;
}
function drawPersp(lw) {
  const q = E.persp.q;
  // 바깥은 어둡게
  vctx.save(); vctx.beginPath(); vctx.rect(0, 0, E.W, E.H); vctx.moveTo(q[0].x, q[0].y); for (let i = 3; i >= 0; i--) vctx.lineTo(q[i].x, q[i].y); vctx.closePath();
  vctx.fillStyle = 'rgba(0,0,0,.38)'; vctx.fill('evenodd'); vctx.restore();
  // 펴진 뒤의 격자(3×3)를 사진 위에 미리 그림 → 세로선·가로선이 박스 무늬와 나란하면 잘 맞은 것
  const ok = quadOk(q, E.W, E.H), m = ok ? rectToQuad(1, 1, q) : null;
  if (m) {
    const P = (u, v) => { const z = m[6] * u + m[7] * v + 1; return [(m[0] * u + m[1] * v + m[2]) / z, (m[3] * u + m[4] * v + m[5]) / z]; };
    vctx.lineWidth = 1 * lw; vctx.strokeStyle = 'rgba(255,255,255,.55)';
    for (let k = 1; k < 3; k++) {
      vctx.beginPath(); vctx.moveTo(...P(k / 3, 0)); vctx.lineTo(...P(k / 3, 1)); vctx.stroke();
      vctx.beginPath(); vctx.moveTo(...P(0, k / 3)); vctx.lineTo(...P(1, k / 3)); vctx.stroke();
    }
  }
  vctx.lineWidth = 2.5 * lw; vctx.strokeStyle = ok ? '#ff4fc3' : '#ff3030';
  vctx.beginPath(); vctx.moveTo(q[0].x, q[0].y); for (let i = 1; i < 4; i++) vctx.lineTo(q[i].x, q[i].y); vctx.closePath(); vctx.stroke();
  for (const c of q) {
    vctx.beginPath(); vctx.arc(c.x, c.y, 9 * lw, 0, Math.PI * 2); vctx.fillStyle = 'rgba(255,79,195,.35)'; vctx.fill();
    vctx.lineWidth = 2 * lw; vctx.strokeStyle = '#fff'; vctx.stroke();
    vctx.beginPath(); vctx.arc(c.x, c.y, 2.5 * lw, 0, Math.PI * 2); vctx.fillStyle = '#ff4fc3'; vctx.fill();
  }
}
// 테두리 직선으로 찾은 것과 AI(ISNet)가 찾은 물체 모양에서 나온 것 중 테두리에 더 잘 맞는 쪽
async function perspFind() {
  if (!E || isBusy()) return;
  busy('박스 테두리 찾는 중…'); await new Promise(r => setTimeout(r, 30));
  const P = edgePrep(E.buf, E.W, E.H);
  const cands = [];
  const e = findQuadEdges(E.buf, E.W, E.H, P); if (e) cands.push({ q: e.q, s: e.score, by: '테두리' });
  try {
    busy('AI가 물체 모양을 찾는 중…');
    const m = await subjectMask();
    const q = m && findQuad(m, E.W, E.H); if (q) cands.push({ q, s: scoreQuad(P, q), by: 'AI' });
  } catch (err) { if (err.message !== 'cancel') ui.toast('AI를 쓸 수 없어서 테두리만 보고 찾았어요', 3000); }
  unbusy();
  if (!E) return;
  cands.sort((a, b) => b.s - a.s);
  const c = cands[0];
  if (!c || c.s < 0.15) { perspStart(null); ui.toast('모서리를 확실히 못 찾았어요. 분홍 점 4개를 박스 모서리에 직접 맞춰 주세요', 4000); return; }
  perspStart(c.q);
  ui.toast('모서리를 찾았어요. 어긋난 점은 끌어서 맞추고 Enter를 누르세요', 3500);
}
async function applyPersp() {
  const q = E?.persp?.q; if (!q) return;
  if (!quadOk(q, E.W, E.H)) return ui.toast('네 점이 꼬였거나 너무 작아요. 왼쪽 위·오른쪽 위·오른쪽 아래·왼쪽 아래 순서로 맞춰 주세요', 4000);
  const sz = outSize(q, E.W, E.H);
  busy('반듯하게 펴는 중…'); await new Promise(r => setTimeout(r, 30));
  try {
    const buf = warp(E.buf, E.W, E.H, 4, q, sz.w, sz.h), src = warp(E.src, E.W, E.H, 4, q, sz.w, sz.h);
    const mask = E.mask ? warp(E.mask, E.W, E.H, 1, q, sz.w, sz.h) : null;
    pushUndo({ kind: 'geom', state: { W: E.W, H: E.H, buf: E.buf, src: E.src, mask: E.mask } });
    setImage({ W: sz.w, H: sz.h, buf, src, mask });
    E.geom = null; resetGeom(); fit();
  } finally { unbusy(); }
  ui.toast(`반듯하게 폈어요 (${sz.w} × ${sz.h}). 가장자리가 비면 자르기로 다듬고, 되돌리려면 Ctrl+Z`, 3500);
}
$('#perspAi').onclick = () => perspFind();
$('#perspManual').onclick = () => E && perspStart(null);
$('#perspApply').onclick = () => applyPersp();
$('#perspCancel').onclick = () => { if (!E) return; E.persp = null; $('#perspRow').hidden = true; requestDraw(); };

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
  if (E.review || e.button === 1 || e.button === 2 || E.space || E.tool === 'pan' || E.tool === 'auto') { E.op = { kind: 'pan', mx: p.rx, my: p.my, tx: E.view.tx, ty: E.view.ty }; cv.style.cursor = 'grabbing'; return; }
  if (e.button !== 0) return;
  if (E.tool === 'crop') {
    if (E.persp) { const k = perspHit(p); E.op = k >= 0 ? { kind: 'persp', k } : { kind: 'pan', mx: p.rx, my: p.my, tx: E.view.tx, ty: E.view.ty }; requestDraw(); return; }
    E.op = cropHit(p); requestDraw(); return;
  }
  if (E.tool === 'dust' || E.tool === 'ai') {
    const sel = E.tool === 'ai' && E.aiPend ? E.aiPend.sel : new Uint8Array(E.W * E.H);   // 모아서 지우기: 칠한 곳을 이어서 모음
    E.op = { kind: 'dust', tool: E.tool, sel, last: p, pts: [p.x, p.y], bx0: E.W, by0: E.H, bx1: 0, by1: 0 };
    dustDab(p); requestDraw(); return;
  }
  if (E.tool === 'rect') {
    E.op = { kind: 'rect', x0: p.x, y0: p.y, x: p.x, y: p.y, w: 0, h: 0, add: e.shiftKey };
  } else if (E.tool === 'lassoErase' || E.tool === 'lassoKeep') {
    if (E.tool === 'lassoKeep' && !E.mask) { ui.toast('지울 모자이크가 없어요', 2000); return; }
    E.op = { kind: 'lasso', pts: [p.x, p.y], last: p };
  } else if (E.tool === 'keep' || E.tool === 'erase') {
    if (E.tool === 'keep' && !E.mask) { ui.toast('지울 모자이크가 없어요', 2000); return; }
    ensureMask(255);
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
  if (op.kind === 'persp') { E.persp.q[op.k] = { x: Math.max(0, Math.min(E.W, p.x)), y: Math.max(0, Math.min(E.H, p.y)) }; requestDraw(); return; }
  if (op.kind === 'dust') {
    const R = brushR(), step = Math.max(1, R * 0.25), dx = p.x - op.last.x, dy = p.y - op.last.y, dist = Math.hypot(dx, dy);
    if (dist >= step) { const n = Math.floor(dist / step); for (let k = 1; k <= n; k++) dustDab({ x: op.last.x + dx * k / n, y: op.last.y + dy * k / n }); op.last = p; op.pts.push(p.x, p.y); }
    requestDraw(); return;
  }
  if (op.kind === 'pan') { E.view.tx = op.tx + p.rx - op.mx; E.view.ty = op.ty + p.my - op.my; }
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
  if (op.kind === 'crop' || op.kind === 'persp') { requestDraw(); return; }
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
    if (op.bx1 > op.bx0) {
      const rect = { x: op.bx0, y: op.by0, w: op.bx1 - op.bx0, h: op.by1 - op.by0 };
      if (op.tool === 'ai') aiStroke(op, rect);
      else runDust(op.sel, rect);
    }
    requestDraw(); return;
  }
  if (op.kind === 'rect') {
    if (op.w * E.view.s > 12 && op.h * E.view.s > 12) runAI({ x: op.x, y: op.y, w: op.w, h: op.h }, op.add);
  } else if (op.kind === 'lasso') {
    if (op.pts.length >= 6) applyLasso(op.pts, E.tool === 'lassoKeep');
  } else if (op.kind === 'stroke') {
    if (op.bx1 > op.bx0) {
      const r = { x: op.bx0, y: op.by0, w: op.bx1 - op.bx0, h: op.by1 - op.by0 };
      pushUndo({ kind: 'mask', r, data: getRegion(op.snap, 1, r) });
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
  if (t === 'heal') t = 'ai';
  if (t === 'stain') t = 'auto';
  if (t === 'bg') t = CFG.lastBgSub || 'rect';
  if (t === 'crop' && E.tool !== 'crop') E.prevTool = E.tool;
  if (t !== 'crop' && E.persp) { E.persp = null; $('#perspRow').hidden = true; }
  E.tool = t;
  const top = topOf(t);
  if (BG_TOOLS.includes(t)) CFG.lastBgSub = t;
  CFG.lastTool = t; saveCfg();
  document.querySelectorAll('#mainTools button').forEach(b => b.classList.toggle('on', b.dataset.top === top));
  document.querySelectorAll('.optPanel').forEach(p => { p.hidden = p.dataset.opt !== top; });
  document.querySelectorAll('#subTools button').forEach(b => b.classList.toggle('on', b.dataset.tool === t));
  $('#subHelp').innerHTML = SUB_HELP[t] || '';
  $('#bgBrushOpts').hidden = !(t === 'keep' || t === 'erase');
  if (t === 'crop') { E.pvSmall = null; if (E.geom) E.geom.vpvAt = null; if (!E.geom) resetGeom(); $('#straight').value = E.geom.straight; $('#straightVal').textContent = E.geom.straight.toFixed(1) + '°'; $('#vert').value = E.geom.vert || 0; $('#vertVal').textContent = vertText(E.geom.vert || 0); $('#cropRatio').value = E.geom.ratio; }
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
  $('#stainScale').value = CFG.stain.scale; $('#stainScaleVal').textContent = `지름 ${stainS(CFG.stain.scale) * 2}px`;
  $('#autoNoBox').checked = CFG.auto.noBox;
  $('#autoLearn').checked = CFG.auto.learn;
  $('#dustAi').checked = CFG.dust.ai;
  $('#autoNet').checked = CFG.auto.net; $('#autoNet').disabled = !CFG.auto.dust;
  $('#autoDustSize').closest('label').hidden = CFG.auto.net && CFG.auto.dust;   // 먼지 AI는 크기를 스스로 판단
  $('#autoDust').checked = CFG.auto.dust; $('#autoStain').checked = CFG.auto.stain; $('#autoAi').checked = CFG.auto.ai;
  $('#autoDustSize').value = CFG.dust.dust; $('#autoDustSizeVal').textContent = `지름 ${CFG.dust.dust * 2}px 이하`;
  $('#autoDustSens').value = CFG.dust.sens; $('#autoDustSensVal').textContent = CFG.dust.sens;
  $('#stainSens').value = CFG.stain.sens; $('#stainSensVal').textContent = CFG.stain.sens;
  document.querySelectorAll('#stainMode button').forEach(b => b.classList.toggle('on', b.dataset.v === CFG.stain.mode));
  $('#aiBrush').value = CFG.ai.size; $('#aiBrushVal').textContent = px(CFG.ai.size);
  $('#aiInstant').checked = CFG.ai.instant;
  $('#aiPendRow').hidden = CFG.ai.instant && !E.aiPend;
  $('#aiRun').disabled = $('#aiClear').disabled = !E.aiPend;
  $('#aiPendInfo').textContent = E.aiPend ? `칠한 곳 ${E.aiPend.paths.length}번 — 아래 버튼(Enter)으로 한꺼번에 지워요` : '칠한 곳이 없어요';
  const b = CFG[E.tool === 'erase' ? 'erase' : 'keep'];
  $('#bgBrush').value = b.size; $('#bgBrushVal').textContent = px(b.size);
  $('#mosSize').value = CFG.mos.size; $('#mosSizeVal').textContent = CFG.mos.size;
  $('#bgHard').value = b.hard; $('#bgHardVal').textContent = b.hard + '%';
  $('#bgSmart').checked = b.smart;
}
const brushCfg = () => CFG[E.tool === 'erase' ? 'erase' : 'keep'];
$('#dustBrush').oninput = e => { if (!E) return; CFG.dust.size = +e.target.value; saveCfg(); syncOpts(); requestDraw(); };
$('#dustSize').oninput = e => { if (!E) return; CFG.dust.dust = +e.target.value; saveCfg(); syncOpts(); showSizePreview('dust'); };
$('#dustSens').oninput = e => { if (!E) return; CFG.dust.sens = +e.target.value; saveCfg(); syncOpts(); showSizePreview('dust'); };
$('#dustTexture').onchange = e => { CFG.dust.tex = e.target.checked; saveCfg(); };
$('#stainScale').oninput = e => { if (!E) return; CFG.stain.scale = +e.target.value; saveCfg(); syncOpts(); showSizePreview('stain'); };
$('#stainSens').oninput = e => { if (!E) return; CFG.stain.sens = +e.target.value; saveCfg(); syncOpts(); showSizePreview('stain'); };
$('#dustAi').onchange = e => { CFG.dust.ai = e.target.checked; saveCfg(); };
$('#autoDust').onchange = e => { CFG.auto.dust = e.target.checked; saveCfg(); syncOpts(); };
$('#autoNet').onchange = e => { CFG.auto.net = e.target.checked; saveCfg(); syncOpts(); };
$('#autoStain').onchange = e => { CFG.auto.stain = e.target.checked; saveCfg(); };
$('#autoAi').onchange = e => { CFG.auto.ai = e.target.checked; saveCfg(); };
$('#autoDustSize').oninput = e => { if (!E) return; CFG.dust.dust = +e.target.value; saveCfg(); syncOpts(); showSizePreview('dust'); };
$('#autoDustSens').oninput = e => { if (!E) return; CFG.dust.sens = +e.target.value; saveCfg(); syncOpts(); showSizePreview('dust'); };
$('#btnAutoAll').onclick = () => autoAll();
for (const [id, k] of [['autoDustSize', 'dust'], ['autoDustSens', 'dust'], ['dustSize', 'dust'], ['dustSens', 'dust'], ['stainScale', 'stain'], ['stainSens', 'stain']]) {
  $('#' + id).addEventListener('pointerdown', () => showSizePreview(k));
  $('#' + id).addEventListener('pointerenter', () => showSizePreview(k));
}
$('#edHelp').onclick = () => { $('#helpModal').hidden = false; };
$('#edBusyStop').onclick = () => { if (E) E.aiStop = true; $('#edBusyStop').disabled = true; };
$('#autoNoBox').onchange = e => { CFG.auto.noBox = e.target.checked; saveCfg(); };
document.querySelectorAll('#stainMode button').forEach(b => b.onclick = () => { if (!E) return; CFG.stain.mode = b.dataset.v; saveCfg(); syncOpts(); });
$('#aiBrush').oninput = e => { if (!E) return; CFG.ai.size = +e.target.value; saveCfg(); syncOpts(); requestDraw(); };
$('#aiInstant').onchange = e => { CFG.ai.instant = e.target.checked; saveCfg(); syncOpts(); };
$('#aiRun').onclick = () => aiRunPending();
$('#aiClear').onclick = () => aiClearPending();
$('#bgBrush').oninput = e => { if (!E) return; brushCfg().size = +e.target.value; saveCfg(); syncOpts(); requestDraw(); };
$('#bgHard').oninput = e => { if (!E) return; brushCfg().hard = +e.target.value; saveCfg(); syncOpts(); };
$('#bgSmart').onchange = e => { if (!E) return; brushCfg().smart = e.target.checked; saveCfg(); };
document.querySelectorAll('#mainTools button').forEach(b => b.onclick = () => E && setTool(b.dataset.top));
document.querySelectorAll('#subTools button').forEach(b => b.onclick = () => E && setTool(b.dataset.tool));
$('#panFit').onclick = () => E && fit();
$('#pan100').onclick = () => zoomCenter(1);
$('#pan200').onclick = () => zoomCenter(2);
$('#mosSize').oninput = e => { if (!E) return; CFG.mos.size = +e.target.value; $('#mosSizeVal').textContent = CFG.mos.size; saveCfg(); E.mos = null; if (E.mask) { E.dirty = true; updateButtons(); } composeAll(); };
$('#btnAiAll').onclick = () => E && runAI(null, false);
$('#btnMaskClear').onclick = () => {
  if (!E || !E.mask) return;
  pushUndo({ kind: 'maskAll', data: E.mask, bg: E.bg });
  E.mask = null; setBg('none', true); composeAll();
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
  if (loading && !E) return close(null);
  if (!E) return;
  if ((E.undo.length || E.review) && !(await ui.confirmDlg('보정 취소', '이번에 보정한 내용을 버릴까요?', [['계속 보정', false], ['버리기', true, 'primary']]))) return;
  close(null);
};
$('#edFromOrig').onclick = async () => {
  if (!E) return;
  if (!(await ui.confirmDlg('원본에서 다시', '이전에 보정한 내용을 버리고 원본 사진에서 다시 시작할까요?<br><span class="note">적용을 눌러야 실제로 바뀌어요.</span>'))) return;
  start(ui, ui.origUrl, true).catch(e => { stopLoading(); unbusy(); ui.toast(e.message); });
};
$('#edApply').onclick = async () => {
  if (!E || !E.dirty) return;
  const r = await makeResult();
  if (r) close(r);
};
// 이전/다음 사진으로: 보정한 게 있으면 적용하고 넘어감
async function edNavigate(d) {
  if (!ui.nav || (loading ? !!E : !E || isBusy())) return;
  const j = ui.nav.i + d;
  if (j < 0 || j >= ui.nav.n) return ui.toast(d < 0 ? '첫 사진이에요' : '마지막 사진이에요', 1400);
  if (loading) return close({ nav: d });   // 아직 불러오는 중: 기다리지 않고 넘어감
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
// 투명한 곳이 하나도 없는지
function opaque(buf) {
  const a = new Uint32Array(buf.buffer, buf.byteOffset, buf.length >> 2);
  for (let i = 0; i < a.length; i++) if (a[i] < 0xff000000) return false;
  return true;
}
async function makeResult() {
  if (E.fromOrig && !E.undo.length) return { discard: true };
  busy('보정본 만드는 중…');
  await new Promise(r => setTimeout(r, 30));
  try {
    // 모자이크가 없으면 합성할 것이 없으니 그대로 넘김
    let px = E.buf;
    if ((E.mask && E.bg === 'mosaic') || !opaque(E.buf)) {
      px = new Uint8ClampedArray(E.buf.length);
      composeInto(px, E.W, E.buf, E.mask, E.W, 0, 0, E.W, E.H, E.lut, E.bg === 'mosaic' ? mosOf() : null, false);
    }
    const blob = await toJpeg(new ImageData(px, E.W, E.H), 0.95);
    unbusy();
    return { blob };
  } catch (e) { unbusy(); ui.toast('보정본을 만들지 못했어요: ' + e.message, 5000); return null; }
}

document.addEventListener('keydown', e => {
  if (loading && !E && !$('#editor').hidden && $('#dialog').hidden) {
    if (e.key === 'PageUp' || e.key === 'PageDown') { e.preventDefault(); edNavigate(e.key === 'PageUp' ? -1 : 1); }
    else if (e.key === 'Escape') { e.preventDefault(); close(null); }
    return;
  }
  if (!E || $('#editor').hidden || !$('#dialog').hidden || isBusy()) return;
  if (e.key === 'F1') { e.preventDefault(); $('#helpModal').hidden = !$('#helpModal').hidden; return; }
  if (!$('#helpModal').hidden) { if (e.key === 'Escape') $('#helpModal').hidden = true; return; }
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
  if (k === 's') { setTool('auto'); return; }
  if (k === 'a') { setTool('ai'); return; }
  if (e.key === 'Enter' && E.tool === 'ai' && E.aiPend) { e.preventDefault(); aiRunPending(); return; }
  if (k === 'v') { toggleSplit(); return; }
  if (k === 'g') { setTool('bg'); return; }
  if (e.key === 'Enter' && E.tool === 'crop') { if (E.persp) applyPersp(); else applyGeom(); return; }
  if (k === 'l') setTool('lassoErase'); else if (k === 'k') setTool('lassoKeep'); else
  if (k === 'h') setTool('ai'); else if (k === 'b') setTool('keep'); else if (k === 'e') setTool('erase'); else if (k === 'r') setTool('rect');
  else if (k === 'f') fit(); else if (k === '1') zoomCenter(1);
  else if (k === '[' || k === ']') {
    const d = k === ']' ? 5 : -5, cl = v => Math.max(1, Math.min(100, v + d));
    if (E.tool === 'dust') CFG.dust.size = cl(CFG.dust.size);
    else if (E.tool === 'ai') CFG.ai.size = cl(CFG.ai.size);
    else if (E.tool === 'keep' || E.tool === 'erase') CFG[E.tool].size = cl(CFG[E.tool].size);
    saveCfg(); syncOpts(); requestDraw();
  }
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
