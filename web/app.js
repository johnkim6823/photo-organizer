import { openEditor } from './editor.js';
import { toJpeg } from './jpeg.js';

const TOKEN = document.querySelector('meta[name=token]').content;
const IG_MAX = 20;
const $ = s => document.querySelector(s);
const collator = new Intl.Collator('ko', { numeric: true, sensitivity: 'base' });
const enc = encodeURIComponent;

/* ---------- 서버 통신 ---------- */
export async function api(path, opts = {}) {
  const o = { method: opts.method || (opts.body !== undefined ? 'POST' : 'GET'), headers: { 'X-Token': TOKEN } };
  if (opts.body !== undefined) {
    if (opts.body instanceof Blob) { o.body = opts.body; o.headers['Content-Type'] = 'application/octet-stream'; }
    else { o.body = JSON.stringify(opts.body); o.headers['Content-Type'] = 'application/json'; }
  }
  let r;
  try { r = await fetch('/api/' + path, o); } catch (e) { showGone(); throw e; }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || ('오류 ' + r.status));
  return j;
}
const fileURL = (it, orig) => `/api/file?path=${enc(it.path)}&v=${it.mtime}-${it.edited || 0}${orig ? '&orig=1' : ''}&t=${TOKEN}`;
const thumbURL = it => `/api/thumb?path=${enc(it.path)}&v=${it.mtime}-${it.edited || 0}&t=${TOKEN}`;

export function toast(msg, ms = 2400) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('show'), ms);
}
export function confirmDlg(title, html, buttons = [['취소', false], ['확인', true, 'primary']]) {
  return new Promise(res => {
    $('#dlgTitle').textContent = title; $('#dlgBody').innerHTML = html;
    const b = $('#dlgBtns'); b.innerHTML = '';
    for (const [label, val, cls] of buttons) {
      const btn = document.createElement('button'); btn.textContent = label; if (cls) btn.className = cls;
      btn.onclick = () => { $('#dialog').hidden = true; res(val); }; b.appendChild(btn);
    }
    $('#dialog').hidden = false;
  });
}
function showGone() { if (!window.__gptQuitting) $('#gone').hidden = false; }

// 창이 열려 있는 동안 연결 유지 (창을 닫으면 프로그램이 스스로 종료)
const es = new EventSource('/api/events?t=' + TOKEN);
es.addEventListener('bye', () => { es.close(); showGone(); });
let esErr = 0;
es.onerror = () => { if (++esErr > 6) showGone(); };
es.onopen = () => { esErr = 0; $('#gone').hidden = true; };

// 색상 테마
(() => {
  let t = 'teal'; try { t = localStorage.getItem('gpt.theme') || 'teal'; } catch { }
  document.documentElement.dataset.theme = t; $('#themeSel').value = t;
  $('#themeSel').onchange = e => { document.documentElement.dataset.theme = e.target.value; try { localStorage.setItem('gpt.theme', e.target.value); } catch { } };
})();

// 한글 입력 상태에서도 단축키가 먹도록 글자 대신 자판 위치(code)로 판단
const keyOf = e => { const c = e.code || ''; if (c.startsWith('Key')) return c.slice(3).toLowerCase(); if (c.startsWith('Digit')) return c.slice(5);
  return { BracketLeft: '[', BracketRight: ']', Backslash: '\\', Space: ' ' }[c] || (e.key || '').toLowerCase(); };

const S = { init: null, root: null, folders: [], cur: null, view: 'all', sort: 'name' };
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ================= 시작 화면 ================= */
let browsePath = null;
// 방금 작업한 폴더 (처음 화면에서 맨 위로 보여 주고, 다시 열면 그 폴더부터)
const LAST_KEY = 'gpt.lastFolder';
const lastFolder = () => { try { return localStorage.getItem(LAST_KEY) || ''; } catch { return ''; } };
const samePath = (a, b) => !!a && !!b && a.replace(/[\\/]+$/, '').toLowerCase() === b.replace(/[\\/]+$/, '').toLowerCase();
async function boot(pin) {
  S.init = await api('init');
  const places = $('#placeList'); places.innerHTML = '';
  for (const p of S.init.places) {
    const b = document.createElement('button'); b.textContent = p.name; b.title = p.path;
    b.onclick = () => browse(p.path); places.appendChild(b);
  }
  const rl = $('#recentList'); rl.innerHTML = '';
  $('#recentBox').hidden = true;   // 최근 연 폴더 칸은 보이지 않게 (처음 화면은 D:\건담 사진에서 시작)
  for (const p of S.init.recent) {
    const b = document.createElement('button'); b.textContent = '📁 ' + p; b.className = 'on';
    b.onclick = () => openRoot(p); rl.appendChild(b);
  }
  $('#btnNative').hidden = !S.init.nativePicker;
  const desk = S.init.places.find(p => p.name.startsWith('바탕화면')) || S.init.places[0];
  pin ||= lastFolder();
  // 시작 위치가 방금 작업한 폴더 그 자체면, 한 단계 위에서 그 폴더를 맨 위로 보여 줌
  let start = S.init.start || desk?.path;
  if (pin && (!start || samePath(start, pin))) { try { start = (await api('ls?path=' + enc(pin))).parent || start; } catch { /* 그대로 */ } }
  if (start) browse(start, pin);
  LG.roots.clear(); renderLegacy();
  for (const p of S.init.recent) checkLegacy(p);
}
async function browse(p, pin = lastFolder()) {
  try {
    const r = await api('ls?path=' + enc(p));
    browsePath = r.path;
    $('#curPath').textContent = r.path; $('#pathInput').value = r.path;
    $('#btnUp').disabled = !r.parent;
    $('#btnUp').onclick = () => r.parent && browse(r.parent);
    $('#curInfo').innerHTML = r.images ? `이 폴더에 사진 <b>${r.images}장</b>` : '';
    checkLegacy(r.path, true);
    setStartBtn();
    const list = $('#dirList'); list.innerHTML = '';
    r.dirs.sort((a, b) => collator.compare(a.name, b.name));
    if (!r.dirs.length) list.innerHTML = '<div class="empty">하위 폴더가 없어요</div>';
    for (const d of r.dirs) {
      const row = document.createElement('div'); row.className = 'dirRow';
      row.innerHTML = `<span>📁</span><span class="nm"></span><span class="cnt"></span><button class="go small">열기</button>`;
      row.querySelector('.nm').textContent = d.name;
      row.querySelector('.cnt').innerHTML = (d.images ? `사진 <b>${d.images}</b>` : '') + (d.subs ? ` · 폴더 ${d.subs}` : '');
      row.onclick = e => { if (e.target.classList.contains('go')) openRoot(d.path); else browse(d.path); };
      if (samePath(d.path, pin)) { row.classList.add('lastDir'); row.querySelector('.nm').insertAdjacentHTML('afterend', '<span class="lastTag">방금 작업한 폴더</span>'); }
      list.appendChild(row);
    }
    const last = list.querySelector('.lastDir');
    list.scrollTop = last ? last.offsetTop : 0;   // 방금 작업한 폴더가 목록 맨 위에 오게 (바로 아래가 다음 폴더)
  } catch (e) { toast(e.message); }
}
const goPath = () => { const v = $('#pathInput').value.trim().replace(/^"|"$/g, ''); if (v) browse(v); };
$('#btnGoPath').onclick = goPath;
$('#pathInput').addEventListener('keydown', e => { if (e.key === 'Enter') goPath(); });
$('#btnOpenHere').onclick = () => browsePath && openRoot(browsePath);
// 시작 폴더 지정 / 해제 (지정 안 하면 가장 최근에 연 폴더에서 시작)
function setStartBtn() {
  const sd = S.init?.settings?.startDir || '', on = !!sd && sd === browsePath;
  $('#btnSetStart').textContent = on ? '⭐ 시작 폴더 (누르면 해제)' : '⭐ 시작 폴더로 지정';
  $('#btnSetStart').classList.toggle('on', on);
}
$('#btnSetStart').onclick = async () => {
  if (!browsePath) return;
  const on = S.init.settings.startDir === browsePath;
  try {
    const r = await api('startdir', { body: { path: on ? '' : browsePath } });
    S.init.settings.startDir = r.startDir; setStartBtn();
    toast(on ? '시작 폴더를 해제했어요. 다음부터는 가장 최근에 연 폴더에서 시작해요' : '다음부터 이 폴더에서 시작해요', 2800);
  } catch (e) { toast(e.message); }
};
// 탐색기에서 폴더를 끌어다 놓기: 브라우저는 전체 경로를 안 알려 주므로, 이름과 안의 파일 이름으로 위치를 찾음
(() => {
  let depth = 0;
  const hasFiles = e => [...(e.dataTransfer?.types || [])].includes('Files');
  const show = v => { $('#dropOverlay').hidden = !v; };
  document.addEventListener('dragenter', e => {
    if (!hasFiles(e) || !$('#editor').hidden) return; depth++; show(true); e.preventDefault();
    $('#dropOverlayTxt').textContent = !$('#work').hidden && S.cur ? `📷 사진은 '${basename(S.cur.path)}'에 추가하고, 폴더는 열어요` : '📂 여기에 폴더를 놓으면 열어요';
  });
  document.addEventListener('dragleave', e => { if (!hasFiles(e)) return; if (--depth <= 0) { depth = 0; show(false); } });
  document.addEventListener('dragover', e => { if (hasFiles(e) && $('#editor').hidden) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
  const readNames = ent => new Promise(res => {
    const files = [], dirs = [], rd = ent.createReader();
    rd.readEntries(list => { for (const x of list) (x.isDirectory ? dirs : files).push(x.name); res({ files, dirs }); }, () => res({ files, dirs }));
  });
  document.addEventListener('drop', async e => {
    if (!hasFiles(e) || !$('#editor').hidden) return;
    e.preventDefault(); depth = 0; show(false);
    const dropped = [...e.dataTransfer.files];
    const items = [...e.dataTransfer.items].map(i => i.webkitGetAsEntry?.()).filter(Boolean);
    let ent = items.find(x => x.isDirectory), req;
    // 작업 화면에 사진 파일을 놓으면 지금 폴더에 추가
    if (!ent && !$('#work').hidden && S.cur && dropped.length) return addPhotos(dropped);
    if (!items.length) { toast('사진들이 든 폴더를 끌어다 놓아 주세요', 3000); return; }
    if (ent) {
      const { files, dirs } = await readNames(ent);
      const imgs = files.filter(n => /\.(jpe?g|png|heic|webp)$/i.test(n));
      req = { name: ent.name, files: (imgs.length ? imgs : files).slice(0, 12), dirs: dirs.slice(0, 6) };
    } else {
      toast('사진 파일 말고 그 사진들이 든 폴더를 끌어다 놓아 주세요', 3500); return;
    }
    toast(`'${req.name}' 폴더 위치를 찾는 중…`, 6000);
    try {
      const r = await api('locate', { body: req });
      let path = r.matches[0];
      if (r.matches.length > 1) {
        path = await confirmDlg('어느 폴더인가요?', `'${esc(req.name)}' 이름의 폴더가 여러 곳에 있어요.`, [...r.matches.map(m => [m, m]), ['취소', null]]);
      }
      if (!path) { if (!r.matches.length) toast(`'${req.name}' 폴더의 위치를 못 찾았어요. 아래 폴더 찾기에서 골라 주세요`, 5000); return; }
      toast('폴더를 찾았어요', 1500);
      openRoot(path);
    } catch (err) { toast(err.message, 4000); }
  });
})();
$('#btnNative').onclick = async () => {
  try { const r = await api('pickfolder', { body: { initial: browsePath || '' } }); if (r.path) openRoot(r.path); }
  catch (e) { toast(e.message, 4000); }
};

/* ================= 사진 추가: 지금 폴더에 사진 파일 복사 ================= */
const IMG_RE = /\.(jpe?g|png|webp|heic|heif)$/i;
async function addPhotos(files) {
  const f = S.cur; if (!f || !f.data) return;
  const imgs = files.filter(x => IMG_RE.test(x.name));
  if (!imgs.length) return toast('사진 파일(jpg·png·heic·webp)만 넣을 수 있어요', 3000);
  const added = [], failed = [];
  for (const [k, x] of imgs.entries()) {
    toast(`사진 넣는 중… ${k + 1}/${imgs.length}`, 60000);
    try {
      const r = await api(`upload?dir=${enc(f.path)}&name=${enc(x.name)}&mtime=${x.lastModified || 0}`, { body: x });
      added.push(r);
    } catch (e) { failed.push(`${x.name} (${e.message})`); }
  }
  // 고른 순서는 그대로 두고 목록만 새로
  const keep = f.data.sel.slice();
  try { applyFolderData(f, await api('folder?path=' + enc(f.path))); } catch (e) { return toast(e.message, 4000); }
  f.data.sel = keep.filter(p => f.data.items.has(p));
  if (S.cur === f) { renderAll(); if (added[0]) setCurrent(added[0].path); }
  renderFolders();
  toast(`'${basename(f.path)}'에 사진 ${added.length}장을 넣었어요${added.some(a => a.name !== imgs.find(i => i.name === a.name)?.name) ? ' (같은 이름은 번호를 붙였어요)' : ''}${failed.length ? ` · 못 넣은 사진: ${failed.join(', ')}` : ''}`, failed.length ? 6000 : 3000);
}
$('#btnAddPhotos').onclick = () => $('#addPhotosInput').click();
$('#addPhotosInput').onchange = e => { const fs = [...e.target.files]; e.target.value = ''; if (fs.length) addPhotos(fs); };

/* ================= 작업 화면 ================= */
async function openRoot(p) {
  let r;
  try { r = await api('scan?root=' + enc(p)); } catch (e) { return toast(e.message); }
  if (!r.folders.length) return toast('사진이 들어 있는 폴더가 없어요. 다른 폴더를 골라 주세요.', 3500);
  S.root = r.root;
  S.folders = r.folders.map(f => ({ ...f, data: null }));
  S.folders.sort((a, b) => (b.isRoot - a.isRoot) || collator.compare(a.name, b.name));
  $('#start').hidden = true; $('#work').hidden = false;
  $('#rootPath').textContent = r.root;
  if (LG.undo && LG.undo.root !== r.root) LG.undo = null;
  renderFolders(); renderLegacyBar();
  const lf = lastFolder();
  openFolder(S.folders.find(f => samePath(f.path, lf)) || S.folders[0]);
}
async function goHome() {
  if (S.folders.some(isDirty) && !(await confirmDlg('처음 화면으로', '저장하지 않은 폴더가 있어요. 고른 순서는 임시로 기억돼서 다음에 이어서 할 수 있어요.<br>처음 화면으로 갈까요?'))) return;
  $('#saveModal').hidden = true; $('#work').hidden = true; $('#start').hidden = false; boot(S.cur?.path);
}
$('#btnHome').onclick = goHome;
async function quitApp() {
  const dirty = S.folders.some(isDirty);
  if (!(await confirmDlg('프로그램 종료', dirty ? '저장하지 않은 폴더가 있어요. 고른 순서는 다음에 열면 이어서 할 수 있어요.<br>종료할까요?' : '종료할까요?'))) return;
  await api('quit', { body: {} }).catch(() => { });
  showGone(); setTimeout(() => window.close(), 300);
}
$('#btnQuit').onclick = quitApp;

function folderState(f) {
  if (f.data) return isDirty(f) ? 'draft' : f.data.processed ? 'done' : 'none';
  return f.draft || f.edits ? 'draft' : f.processed ? 'done' : 'none';
}
function renderFolders() {
  const q = $('#folderFilter').value.trim().toLowerCase();
  const list = $('#folderList'); list.innerHTML = '';
  for (const f of S.folders) {
    if (q && !f.name.toLowerCase().includes(q)) continue;
    const el = document.createElement('div');
    el.className = 'folder' + (f === S.cur ? ' active' : '');
    const total = f.data ? f.data.items.size : f.count + f.unselected;
    const sel = f.data ? f.data.sel.length : null;
    el.innerHTML = `<span class="dot ${folderState(f)}"></span><span class="nm"></span><span class="cnt"></span>`;
    el.querySelector('.nm').textContent = f.isRoot ? `(이 폴더) ${f.name}` : f.name;
    if (f.data ? f.data.legacy : f.legacy) el.querySelector('.nm').insertAdjacentHTML('afterend', '<span class="lgTag" title="예전 방식으로 정리된 폴더 — 위의 \'새 구조로 바꾸기\'로 맞출 수 있어요">예전 방식</span>');
    el.querySelector('.cnt').textContent = sel != null ? `${sel}/${total}` : total;
    el.title = f.path;
    el.onclick = () => openFolder(f);
    list.appendChild(el);
  }
}
$('#folderFilter').oninput = renderFolders;

const preload = url => new Promise(r => { const im = new Image(); im.fetchPriority = 'high'; im.onload = im.onerror = r; im.src = url; });
async function openFolder(f) {
  S.cur = f; renderFolders();
  try { localStorage.setItem(LAST_KEY, f.path); } catch { /* 저장 못 해도 됨 */ }
  if (!f.data) {
    let r;
    try { r = await api('folder?path=' + enc(f.path)); } catch (e) { return toast(e.message); }
    applyFolderData(f, r);
    if (r.late) fillLate(f);
  }
  if (S.cur !== f) return;
  const pl = poolList(), first = pl.find(i => i.path === f.curPath) || pl[0];
  // 큰 사진을 먼저 받고 나서(길어도 0.4초) 목록을 그림 → 큰 사진이 작은 사진 수십 장 뒤에서 기다리지 않게
  if (first) await Promise.race([preload(fileURL(first)), new Promise(r => setTimeout(r, 400))]);
  if (S.cur !== f) return;
  renderAll();
  $('#poolWrap').scrollTop = 0;
  requestAnimationFrame(ensureListRow);
  setCurrent(first?.path || null);
}

// 백신 검사로 늦게 열리는 사진의 촬영 날짜·크기를 뒤에서 채움
async function fillLate(f, left = 12) {
  await new Promise(r => setTimeout(r, 5000));
  const d = f.data; if (!d || !left) return;
  let r; try { r = await api('folder?path=' + enc(f.path)); } catch { return; }
  if (f.data !== d) return;
  for (const x of r.items) { const it = d.items.get(x.path); if (it && !it.w && x.w) { it.date = x.date; it.w = x.w; it.h = x.h; } }
  if (S.cur === f) {
    $('#poolGrid').querySelectorAll('.card').forEach(el => { const it = d.items.get(el.dataset.path); if (it) el.querySelector('.dt').textContent = fmtDate(it.date) || '\u00a0'; });
    updateStage();
  }
  if (r.late) fillLate(f, left - 1);
}

function applyFolderData(f, r) {
  const items = new Map();
  for (const it of r.items) items.set(it.path, it);
  const byName = (a, b) => collator.compare(a.name, b.name);
  // 고른 사진(선택된 사진 폴더 / 예전 구조면 폴더 바로 아래) → 아직 안 고른 새 사진 → 미선택 사진 순
  const selItems = r.items.filter(i => i.inSel).sort(byName);
  const main = [...selItems, ...r.items.filter(i => !i.inSel && !i.inSub).sort(byName)];
  const sub = r.items.filter(i => i.inSub).sort(byName);
  const base = r.processed ? selItems.map(i => i.path) : [];
  let sel = base;
  if (Array.isArray(r.draft) && r.draft.length) {
    const ok = r.draft.filter(p => items.has(p));
    if (ok.length) sel = ok;
  }
  f.data = {
    items, main, sub, processed: r.processed, hasLog: r.hasLog, lastKind: r.lastKind, legacy: r.legacy, dirs: r.dirs,
    base, sel: sel.slice(), unselDir: r.unselectedDir, lastSel: sel.slice(), hist: { undo: [], redo: [] },
  };
}

function isDirty(f) {
  if (!f.data) return !!(f.draft || f.edits);
  const d = f.data;
  if ([...d.items.values()].some(i => i.edited)) return true;
  if (!d.processed) return d.sel.length > 0;
  return d.sel.join('\n') !== d.base.join('\n');
}

// 고른 순서 되돌리기(Ctrl+Z) / 다시 하기(Ctrl+Y)
function selRecord(d) {
  const prev = d.lastSel || [];
  if (prev.join('\n') === d.sel.join('\n')) return;
  d.hist = d.hist || { undo: [], redo: [] };
  d.hist.undo.push(prev); if (d.hist.undo.length > 100) d.hist.undo.shift();
  d.hist.redo = [];
  d.lastSel = d.sel.slice();
}
function selJump(from, to, msg) {
  const d = S.cur?.data; if (!d?.hist || !d.hist[from].length) return toast(from === 'undo' ? '되돌릴 선택이 없어요' : '다시 할 선택이 없어요');
  d.hist[to].push(d.sel.slice());
  d.sel = d.hist[from].pop(); d.lastSel = d.sel.slice();
  selChanged(true); if (S.view !== 'all') renderPool();
  toast(msg + ` (${d.sel.length}장 선택)`, 1500);
}
const selUndo = () => selJump('undo', 'redo', '↶ 선택을 되돌렸어요');
const selRedo = () => selJump('redo', 'undo', '↷ 선택을 다시 했어요');

let draftTimer = null;
function selChanged(fromHistory) {
  const f = S.cur; if (!f) return;
  if (!fromHistory) selRecord(f.data);
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => {
    const clear = f.data.sel.join('\n') === f.data.base.join('\n');
    api('draft', { body: { folder: f.path, selected: f.data.sel, clear } }).catch(() => { });
    f.draft = !clear;
  }, 500);
  renderOrder(); updatePoolBadges(); renderFolders();
}

function poolList() {
  const d = S.cur.data;
  let list = [...d.main, ...d.sub];
  if (S.sort === 'date') list = list.slice().sort((a, b) => (a.date || '9999').localeCompare(b.date || '9999') || collator.compare(a.name, b.name));
  const selSet = new Set(d.sel);
  if (S.view === 'sel') list = list.filter(i => selSet.has(i.path));
  if (S.view === 'unsel') list = list.filter(i => !selSet.has(i.path));
  return list;
}

function renderAll() { renderPool(); renderOrder(); }

function fmtDate(s) { return s ? s.replace(/^(\d{4}):(\d\d):(\d\d) (\d\d):(\d\d).*/, '$1.$2.$3 $4:$5') : ''; }

function renderPool() {
  const g = $('#poolGrid'); g.innerHTML = '';
  const list = poolList();
  for (const it of list) {
    const el = document.createElement('div'); el.className = 'card'; el.dataset.path = it.path;
    el.innerHTML = `<div class="ph"><img loading="lazy" decoding="async"></div><div class="pick"></div><div class="tags"></div>
      <div class="acts"><button data-act="view" title="크게 보기">🔍</button><button data-act="edit" title="먼지·배경 보정">✏️</button></div>
      <div class="meta"><div class="fn"></div><div class="dt"></div></div>`;
    const img = el.querySelector('img'); img.src = thumbURL(it);
    img.onerror = () => { el.querySelector('.ph').textContent = '미리보기 없음'; };
    el.querySelector('.fn').textContent = it.name; el.querySelector('.fn').title = it.name;
    el.querySelector('.dt').textContent = fmtDate(it.date) || '\u00a0';
    setTags(el, it);
    if (it.path === S.cur.curPath) el.classList.add('cur');
    g.appendChild(el);
  }
  const d = S.cur.data;
  $('#poolCount').textContent = `${list.length}장 표시 · 전체 ${d.items.size}장`;
  updatePoolBadges();
}
function setTags(el, it) {
  const t = el.querySelector('.tags'); t.innerHTML = '';
  if (it.edited) t.insertAdjacentHTML('beforeend', '<span class="tag edit">보정됨</span>');
  if (it.inSub) t.insertAdjacentHTML('beforeend', `<span class="tag sub">${S.cur.data.unselDir}</span>`);
}
function updatePoolBadges() {
  const d = S.cur.data, idx = new Map(d.sel.map((p, i) => [p, i]));
  $('#poolGrid').querySelectorAll('.card').forEach(el => {
    const k = idx.get(el.dataset.path);
    el.classList.toggle('sel', k != null);
    el.querySelector('.pick').textContent = k != null ? k + 1 : '';
  });
  updateStage();
}

/* ---------- 위쪽 큰 미리보기 ---------- */
function setCurrent(path) {
  const f = S.cur; f.curPath = path;
  $('#poolGrid').querySelectorAll('.card').forEach(el => el.classList.toggle('cur', el.dataset.path === path));
  const card = path && $('#poolGrid').querySelector(`.card[data-path="${CSS.escape(path)}"]`);
  card?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  const it = path && f.data.items.get(path);
  $('#sEmpty').hidden = !!it; $('#sImg').hidden = !it;
  if (it) {
    const img = $('#sImg'), url = fileURL(it);
    const pl = poolList(), i = pl.findIndex(x => x.path === path);
    // 앞뒤 사진은 큰 사진이 다 뜬 다음에 미리 받음 (먼저 받으면 지금 볼 사진이 늦어짐)
    const near = () => { if (f.curPath !== path) return; for (const n of [pl[i + 1], pl[i - 1]]) if (n) { const im = new Image(); im.fetchPriority = 'low'; im.src = fileURL(n); } };
    img.fetchPriority = 'high'; img.onload = near;
    if (img.getAttribute('src') !== url) img.src = url; else if (img.complete) near();
  }
  updateStage();
}
function updateStage() {
  const f = S.cur; if (!f?.data) return;
  const it = f.curPath && f.data.items.get(f.curPath);
  const pl = poolList(), i = it ? pl.findIndex(x => x.path === it.path) : -1;
  const k = it ? f.data.sel.indexOf(it.path) : -1;
  $('#sBadge').textContent = k >= 0 ? k + 1 : '';
  $('#sName').textContent = it ? it.name : '';
  $('#sPos').textContent = it ? `${i >= 0 ? i + 1 : '-'} / ${pl.length}` + (it.date ? ' · ' + fmtDate(it.date) : '') + (it.edited ? ' · 보정됨' : '') : '';
  $('#sToggle').textContent = k >= 0 ? `고르기 해제 (Space)` : '고르기 (Space)';
  $('#sToggle').className = k >= 0 ? '' : 'primary';
  ['#sToggle', '#sEdit', '#sFull'].forEach(q => $(q).disabled = !it);
}
function stageGo(d) {
  const pl = poolList(); if (!pl.length) return;
  let i = pl.findIndex(x => x.path === S.cur.curPath);
  i = i < 0 ? 0 : Math.max(0, Math.min(pl.length - 1, i + d));
  setCurrent(pl[i].path);
}
$('#sPrev').onclick = () => stageGo(-1);
$('#sNext').onclick = () => stageGo(1);
$('#sToggle').onclick = () => { if (S.cur?.curPath) toggleSel(S.cur.curPath); };
$('#sEdit').onclick = () => { const it = S.cur?.curPath && S.cur.data.items.get(S.cur.curPath); if (it) editItem(it); };
$('#sFull').onclick = () => { const it = S.cur?.curPath && S.cur.data.items.get(S.cur.curPath); if (it) openViewer(it); };
$('#sImg').onclick = () => $('#sFull').click();

function toggleSel(path) {
  const d = S.cur.data, k = d.sel.indexOf(path);
  if (k >= 0) d.sel.splice(k, 1); else d.sel.push(path);
  selChanged();
  // 필터 보기에서는 연속 클릭 중에 카드가 사라지지 않도록 잠시 뒤에 목록 갱신
  if (S.view !== 'all') { clearTimeout(toggleSel.t); toggleSel.t = setTimeout(renderPool, 900); }
}
$('#poolGrid').addEventListener('click', e => {
  const card = e.target.closest('.card'); if (!card) return;
  const act = e.target.closest('[data-act]');
  const it = S.cur.data.items.get(card.dataset.path);
  if (act?.dataset.act === 'view') return openViewer(it);
  if (act?.dataset.act === 'edit') return editItem(it);
  if (e.target.closest('.pick')) { setCurrent(card.dataset.path); return toggleSel(card.dataset.path); }
  setCurrent(card.dataset.path);
});
$('#poolGrid').addEventListener('dblclick', e => {
  const card = e.target.closest('.card'); if (!card || e.target.closest('[data-act]') || e.target.closest('.pick')) return;
  toggleSel(card.dataset.path);
});
document.querySelectorAll('#viewSeg button').forEach(b => b.onclick = () => {
  S.view = b.dataset.v; document.querySelectorAll('#viewSeg button').forEach(x => x.classList.toggle('on', x === b)); renderPool();
});
$('#poolSort').onchange = e => { S.sort = e.target.value; renderPool(); };
// 한 줄에 몇 장 볼지
const setCols = n => { document.documentElement.style.setProperty('--cols', n); try { localStorage.setItem('gpt.cols', n); } catch { } };
try { const c = localStorage.getItem('gpt.cols'); if (c) { $('#gridCols').value = c; setCols(c); } } catch { }
$('#gridCols').onchange = e => { setCols(e.target.value); requestAnimationFrame(ensureListRow); };
// 위(큰 사진)·아래(목록) 경계 끌어서 크기 조절
let setListH = null;
// 아래 목록에 사진 한 줄은 꼭 다 보이게 (열 때·창 크기·한 줄 장 수가 바뀔 때)
function ensureListRow() {
  const card = $('#poolGrid .card'), la = $('#listArea'), wrap = $('#poolWrap');
  if (!card || !setListH || $('#work').hidden) return;
  const need = (la.clientHeight - wrap.clientHeight) + card.offsetHeight + 8 + 16 + 6;   // 위 안내줄 + 카드 한 줄 + 여백
  if (la.clientHeight < need) setListH(need, true);
}
(() => {
  const sp = $('#splitter'), la = $('#listArea');
  const setH = (h, row) => { const max = $('#pool').clientHeight - (row ? 120 : 220); h = Math.max(130, Math.min(max, h)); document.documentElement.style.setProperty('--listH', h + 'px'); return h; };
  setListH = setH;
  let rt = 0; window.addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(ensureListRow, 120); });
  try { const h = +localStorage.getItem('gpt.listH'); if (h) setH(h); } catch { }
  let st = null;
  sp.addEventListener('pointerdown', e => { sp.setPointerCapture(e.pointerId); st = { y: e.clientY, h: la.clientHeight }; sp.classList.add('drag'); });
  sp.addEventListener('pointermove', e => { if (st) setH(st.h - (e.clientY - st.y)); });
  sp.addEventListener('pointerup', () => { if (!st) return; st = null; sp.classList.remove('drag'); ensureListRow(); try { localStorage.setItem('gpt.listH', la.clientHeight); } catch { } });
  sp.addEventListener('dblclick', () => { setH(300); try { localStorage.setItem('gpt.listH', 300); } catch { } });
})();

/* ---------- 오른쪽: 게시 순서 ---------- */
function renderOrder() {
  const d = S.cur.data, g = $('#orderGrid'); g.innerHTML = '';
  d.sel.forEach((p, i) => {
    if (i > 0 && i % IG_MAX === 0) { const b = document.createElement('div'); b.className = 'postbreak'; b.textContent = `게시물 ${i / IG_MAX + 1}`; g.appendChild(b); }
    const it = d.items.get(p);
    const el = document.createElement('div'); el.className = 'ocard' + (i % IG_MAX === 0 ? ' cover' : ''); el.dataset.path = p;
    el.innerHTML = `<img><div class="n">${i + 1}</div><button class="x" title="빼기">✕</button>`;
    el.querySelector('img').src = thumbURL(it); el.title = it.name;
    g.appendChild(el);
  });
  $('#orderEmpty').hidden = d.sel.length > 0;
  const posts = Math.ceil(d.sel.length / IG_MAX);
  $('#selCount').textContent = `${d.sel.length}장` + (posts > 1 ? ` · 게시물 ${posts}개` : '');
  const un = d.items.size - d.sel.length;
  const dn = dirNames(d);
  $('#orderFoot').innerHTML = d.sel.length
    ? `저장하면 고른 <b>${d.sel.length}장</b>은 <b>'${esc(dn.sel)}'</b> 폴더에 <b>001_</b>부터 번호를 붙여 모으고,<br>나머지 <b>${un}장</b>은 <b>'${esc(dn.und)}'</b> 폴더로 옮겨요.`
    : '사진을 고르면 저장할 때 번호가 붙어요.';
}
$('#btnSelClear').onclick = async () => {
  if (!S.cur.data.sel.length) return;
  if (!(await confirmDlg('모두 해제', '고른 사진을 모두 해제할까요?'))) return;
  S.cur.data.sel = []; selChanged(); if (S.view !== 'all') renderPool();
};
$('#btnSelRev').onclick = () => { S.cur.data.sel.reverse(); selChanged(); };
$('#btnSelDate').onclick = () => {
  const d = S.cur.data;
  d.sel.sort((a, b) => ((d.items.get(a).date || '9999').localeCompare(d.items.get(b).date || '9999')) || collator.compare(d.items.get(a).name, d.items.get(b).name));
  selChanged(); toast('촬영 시각순으로 정렬했어요');
};

// 드래그로 순서 바꾸기
let drag = null;
const og = $('#orderGrid'), ow = $('#orderWrap');
og.addEventListener('pointerdown', e => {
  const card = e.target.closest('.ocard'); if (!card || e.button !== 0) return;
  if (e.target.closest('.x')) { const d = S.cur.data; d.sel.splice(d.sel.indexOf(card.dataset.path), 1); selChanged(); if (S.view !== 'all') renderPool(); return; }
  drag = { card, sx: e.clientX, sy: e.clientY, started: false };
});
window.addEventListener('pointermove', e => {
  if (!drag) return;
  if (!drag.started) {
    if (Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) < 5) return;
    drag.started = true;
    const r = drag.card.getBoundingClientRect();
    const gh = drag.card.cloneNode(true); gh.classList.add('dragGhost'); gh.style.width = r.width + 'px'; gh.style.height = r.height + 'px';
    drag.offX = e.clientX - r.left; drag.offY = e.clientY - r.top; document.body.appendChild(gh); drag.ghost = gh;
    drag.card.classList.add('placeholder');
    og.querySelectorAll('.postbreak').forEach(b => b.style.display = 'none');
    const loop = () => {
      if (!drag || !drag.started) return;
      const wr = ow.getBoundingClientRect(), edge = 50;
      if (drag.y < wr.top + edge) ow.scrollTop -= Math.ceil((wr.top + edge - drag.y) / 4);
      else if (drag.y > wr.bottom - edge) ow.scrollTop += Math.ceil((drag.y - (wr.bottom - edge)) / 4);
      drag.raf = requestAnimationFrame(loop);
    };
    drag.raf = requestAnimationFrame(loop);
  }
  drag.y = e.clientY;
  drag.ghost.style.left = (e.clientX - drag.offX) + 'px'; drag.ghost.style.top = (e.clientY - drag.offY) + 'px';
  const under = document.elementFromPoint(e.clientX, e.clientY)?.closest('.ocard');
  if (under && under !== drag.card && og.contains(under)) {
    const r = under.getBoundingClientRect();
    const target = e.clientX > r.left + r.width / 2 ? under.nextSibling : under;
    if (target !== drag.card && target !== drag.card.nextSibling) og.insertBefore(drag.card, target);
  }
});
window.addEventListener('pointerup', () => {
  if (!drag) return;
  if (drag.started) {
    cancelAnimationFrame(drag.raf); drag.ghost.remove(); drag.card.classList.remove('placeholder');
    S.cur.data.sel = [...og.querySelectorAll('.ocard')].map(el => el.dataset.path);
    selChanged();
  } else {
    openViewer(S.cur.data.items.get(drag.card.dataset.path), 'sel');
  }
  drag = null;
});

/* ---------- 크게 보기 ---------- */
const V = { list: [], i: 0 };
function openViewer(it, mode) {
  V.list = mode === 'sel' ? S.cur.data.sel.map(p => S.cur.data.items.get(p)) : poolList();
  V.i = Math.max(0, V.list.findIndex(x => x.path === it.path));
  $('#viewer').hidden = false; showViewer();
}
function showViewer() {
  const it = V.list[V.i]; if (!it) return;
  $('#vImg').src = fileURL(it);
  $('#vName').textContent = it.name + (it.date ? '  ·  ' + fmtDate(it.date) : '') + (it.edited ? '  ·  보정됨' : '');
  $('#vPos').textContent = `${V.i + 1} / ${V.list.length}`;
  const k = S.cur.data.sel.indexOf(it.path);
  $('#vBadge').textContent = k >= 0 ? k + 1 : '';
  $('#vToggle').textContent = k >= 0 ? `고르기 해제 (Space)` : '고르기 (Space)';
  $('#vToggle').className = k >= 0 ? '' : 'primary';
  // 다음 사진 미리 읽기
  const nx = V.list[V.i + 1]; if (nx) { const im = new Image(); im.src = fileURL(nx); }
}
const vGo = d => { V.i = Math.max(0, Math.min(V.list.length - 1, V.i + d)); showViewer(); };
$('#vPrev').onclick = () => vGo(-1); $('#vNext').onclick = () => vGo(1);
$('#vClose').onclick = () => { $('#viewer').hidden = true; const it = V.list[V.i]; if (it && S.cur.data.items.has(it.path)) setCurrent(it.path); };
$('#vToggle').onclick = () => { const it = V.list[V.i]; const d = S.cur.data, k = d.sel.indexOf(it.path); if (k >= 0) d.sel.splice(k, 1); else d.sel.push(it.path); selChanged(); showViewer(); };
$('#vEdit').onclick = () => { const it = V.list[V.i]; $('#viewer').hidden = true; editItem(it); };

document.addEventListener('keydown', e => {
  if (!$('#editor').hidden || !$('#dialog').hidden) return;
  if (!$('#viewer').hidden) {
    if (e.key === ' ') document.activeElement?.blur?.();
    if (e.key === 'ArrowLeft') vGo(-1);
    else if (e.key === 'ArrowRight') vGo(1);
    else if (e.key === ' ') { e.preventDefault(); $('#vToggle').click(); }
    else if (keyOf(e) === 'e') $('#vEdit').click();
    else if (e.key === 'Escape') $('#vClose').click();
    return;
  }
  if (!$('#igModal').hidden) {
    if (e.key === 'ArrowLeft') igGo(ig.i - 1); else if (e.key === 'ArrowRight') igGo(ig.i + 1); else if (e.key === 'Escape') $('#igModal').hidden = true;
    return;
  }
  if (e.key === 'Escape') { $('#saveModal').hidden = true; $('#exportModal').hidden = true; return; }
  const modalOpen = ['#saveModal', '#exportModal', '#igModal'].some(q => !$(q).hidden);
  if (modalOpen || $('#work').hidden || ['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement?.tagName)) return;
  if ((e.ctrlKey || e.metaKey) && keyOf(e) === 'z') { e.preventDefault(); e.shiftKey ? selRedo() : selUndo(); return; }
  if ((e.ctrlKey || e.metaKey) && keyOf(e) === 'y') { e.preventDefault(); selRedo(); return; }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === 'Enter' && document.activeElement?.tagName === 'BUTTON') return; // 버튼 위 Enter는 그 버튼만
  if (e.key === 'ArrowLeft') { e.preventDefault(); stageGo(-1); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); stageGo(1); }
  else if (e.key === ' ') { e.preventDefault(); document.activeElement?.blur?.(); $('#sToggle').click(); }
  else if (keyOf(e) === 'e') $('#sEdit').click();
  else if (keyOf(e) === 'f' || e.key === 'Enter') $('#sFull').click();
});

// Space로 고를 때 포커스된 버튼이 한 번 더 눌리지 않게
document.addEventListener('keyup', e => {
  // Space로 사진을 고를 때 포커스된 버튼이 한 번 더 눌리지 않게 (확인창·입력칸에서는 그대로)
  if (e.key === ' ' && $('#dialog').hidden && !['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement?.tagName)) e.preventDefault();
});

/* ---------- 보정 ---------- */
// 보정 화면 열기. list = 이전/다음으로 넘겨 볼 사진 경로 목록 (기본: 고른 사진이면 게시 순서, 아니면 아래 목록)
async function editItem(it, list, label) {
  const d = S.cur.data;
  if (!list) {
    if (d.sel.includes(it.path)) { list = d.sel.slice(); label = '게시 순서'; }
    else { list = poolList().map(x => x.path); label = '사진 목록'; }
  }
  if (!list.includes(it.path)) { list = [it.path]; }
  const i = list.indexOf(it.path), nm = p => d.items.get(p)?.name;
  const nav = list.length > 1 ? { i, n: list.length, label, prevName: nm(list[i - 1]), nextName: nm(list[i + 1]) } : null;
  const res = await openEditor({ item: it, url: fileURL(it), origUrl: fileURL(it, true), hasEdit: !!it.edited, api, toast, confirmDlg, TOKEN, nav });
  if (!res) return;
  let changed = false;
  try {
    if (res.discard) {
      await api('edit?path=' + enc(it.path), { method: 'DELETE' });
      it.edited = 0; changed = true; toast('보정을 취소했어요');
    } else if (res.blob) {
      const r = await api('edit?path=' + enc(it.path), { body: res.blob });
      it.edited = r.stamp; if (r.w) { it.w = r.w; it.h = r.h; }
      changed = true; toast(res.nav ? `${it.name} 보정을 적용했어요` : '보정했어요. 저장하면 파일에 반영돼요', res.nav ? 1600 : 2500);
    }
  } catch (e) { return toast('보정 저장 실패: ' + e.message, 4000); }
  if (changed) {
    const card = $('#poolGrid').querySelector(`.card[data-path="${CSS.escape(it.path)}"]`);
    if (card) { card.querySelector('img').src = thumbURL(it); setTags(card, it); }
    renderOrder(); renderFolders();
  }
  const nx = res.nav && d.items.get(list[i + res.nav]);
  if (nx && S.cur.data === d) { setCurrent(nx.path); return editItem(nx, list, label); }
  if (S.cur.curPath === it.path) setCurrent(it.path);
}
$('#btnSelEdit').onclick = () => {
  const d = S.cur?.data; if (!d) return;
  if (!d.sel.length) return toast('먼저 게시할 사진을 골라 주세요');
  const start = d.sel.includes(S.cur.curPath) ? S.cur.curPath : d.sel[0];
  editItem(d.items.get(start), d.sel.slice(), '게시 순서');
};

/* ---------- 인스타 미리보기 ---------- */
const ig = { post: 0, i: 0, items: [] };
$('#btnIg').onclick = () => {
  if (!S.cur?.data.sel.length) return toast('먼저 게시할 사진을 골라 주세요');
  ig.post = 0; $('#igModal').hidden = false; buildIg();
};
$('#igRatio').onchange = buildIg;
// PC 화면(인스타 웹처럼 사진 크게) / 휴대폰 화면
(() => {
  let v = 'pc'; try { v = localStorage.getItem('gpt.igView') || 'pc'; } catch { }
  const set = nv => { v = nv; $('#igLayout').className = v === 'pc' ? 'pc' : ''; document.querySelectorAll('#igView button').forEach(b => b.classList.toggle('on', b.dataset.v === v)); try { localStorage.setItem('gpt.igView', v); } catch { } };
  set(v);
  document.querySelectorAll('#igView button').forEach(b => b.onclick = () => { set(b.dataset.v); if (!$('#igModal').hidden) buildIg(); });
  let rt = 0; window.addEventListener('resize', () => { if ($('#igModal').hidden) return; clearTimeout(rt); rt = setTimeout(() => { const i = ig.i; buildIg(); igGo(i); }, 150); });
})();
document.querySelectorAll('[data-close]').forEach(b => b.onclick = () => { $('#' + b.dataset.close).hidden = true; });
const clampRatio = r => Math.min(1.91, Math.max(0.8, r));
const ratioLabel = r => r === 0.8 ? '4:5 세로' : r === 0.75 ? '3:4 세로' : r === 1 ? '1:1 정사각' : r >= 1.9 ? '1.91:1 가로' : `${r.toFixed(2)}:1`;
function buildIg() {
  const d = S.cur.data, all = d.sel.map(p => d.items.get(p));
  const posts = Math.ceil(all.length / IG_MAX);
  if (ig.post >= posts) ig.post = 0;
  ig.items = all.slice(ig.post * IG_MAX, ig.post * IG_MAX + IG_MAX);
  $('#igFolderName').textContent = S.cur.name;
  $('#igCaption').textContent = S.cur.name.replace(/^[\d,\s]+/, '') + ' #건프라 #gunpla';
  $('#igPostsWrap').hidden = posts <= 1;
  const pc = $('#igPosts'); pc.innerHTML = '';
  for (let p = 0; p < posts; p++) {
    const b = document.createElement('button');
    b.textContent = `게시물 ${p + 1} (${p * IG_MAX + 1}~${Math.min(all.length, (p + 1) * IG_MAX)})`;
    b.className = p === ig.post ? 'on' : ''; b.onclick = () => { ig.post = p; buildIg(); }; pc.appendChild(b);
  }
  const first = ig.items[0], rr = it => (it.w && it.h) ? it.w / it.h : 1;
  const sel = $('#igRatio').value;
  let ratio, note;
  if (sel === 'auto') {
    const raw = rr(first); ratio = clampRatio(raw);
    note = `첫 장(${raw < 1 ? '세로' : raw > 1 ? '가로' : '정사각'}) 기준으로 <b>${ratioLabel(ratio)}</b>로 표시돼요. 인스타는 캐러셀 전체를 첫 장 비율에 맞춰 자르므로 <b>1번 사진이 전체 모양을 정해요.</b>` + (raw < 0.8 ? ' (원본이 더 길쭉해서 4:5로 잘려요)' : '');
  } else { ratio = parseFloat(sel); note = `모든 슬라이드를 <b>${ratioLabel(ratio)}</b>로 잘라서 보여줘요.`; }
  const odd = ig.items.filter(i => Math.abs(clampRatio(rr(i)) - ratio) > 0.02).length;
  if (odd) note += `<div class="warn" style="margin-top:8px">비율이 다른 사진 <b>${odd}장</b>은 가장자리가 잘려 보여요.</div>`;
  $('#igRatioNote').innerHTML = note;
  // 사진 칸 크기: PC 화면은 창 높이에 맞춰 크게, 휴대폰은 375px 폭
  let sw = 375;
  if ($('#igLayout').classList.contains('pc')) {
    const availH = window.innerHeight - 150, availW = window.innerWidth - 340 - 420 - 80;
    sw = Math.max(375, Math.min(availW, availH * ratio));
  }
  ig.sw = Math.round(sw);
  $('#igStage').style.width = ig.sw + 'px';
  $('#igStage').style.height = Math.round(ig.sw / ratio) + 'px';
  const tr = $('#igTrack'); tr.innerHTML = '';
  const st = $('#igStrip'); st.innerHTML = '';
  ig.items.forEach((it, k) => {
    const dv = document.createElement('div'); dv.className = 'ig-slide'; dv.style.width = ig.sw + 'px'; const im = new Image(); im.src = fileURL(it); dv.appendChild(im); tr.appendChild(dv);
    const t = new Image(); t.src = thumbURL(it); t.title = `${ig.post * IG_MAX + k + 1}번`; t.onclick = () => igGo(k); st.appendChild(t);
  });
  const gg = $('#igGrid'); gg.innerHTML = '';
  const covers = []; for (let p = posts - 1; p >= 0; p--) covers.push({ p, it: all[p * IG_MAX] });
  for (let k = 0; k < Math.max(6, covers.length); k++) {
    const dv = document.createElement('div');
    if (covers[k]) {
      const im = new Image(); im.src = thumbURL(covers[k].it); dv.appendChild(im);
      if (posts > 1) dv.insertAdjacentHTML('beforeend', `<span class="tag">게시물${covers[k].p + 1}</span>`);
    }
    gg.appendChild(dv);
  }
  igGo(0);
}
function igGo(k) {
  const n = ig.items.length; if (!n) return; ig.i = Math.max(0, Math.min(n - 1, k));
  $('#igTrack').style.transform = `translateX(${-(ig.sw || 375) * ig.i}px)`;
  $('#igCount').textContent = `${ig.i + 1}/${n}`;
  $('#igPrev').style.visibility = ig.i ? 'visible' : 'hidden'; $('#igNext').style.visibility = ig.i < n - 1 ? 'visible' : 'hidden';
  const dots = $('#igDots'); dots.innerHTML = '';
  if (n > 1) for (let j = 0; j < n; j++) { const s = document.createElement('span'); if (j === ig.i) s.className = 'on'; dots.appendChild(s); }
  $('#igStrip').querySelectorAll('img').forEach((im, j) => im.classList.toggle('on', j === ig.i));
}
$('#igPrev').onclick = () => igGo(ig.i - 1); $('#igNext').onclick = () => igGo(ig.i + 1);
(() => {
  const st = $('#igStage'); let sx = null, dx = 0;
  st.addEventListener('pointerdown', e => { if (e.target.closest('button')) return; sx = e.clientX; dx = 0; st.setPointerCapture(e.pointerId); $('#igTrack').style.transition = 'none'; });
  st.addEventListener('pointermove', e => { if (sx == null) return; dx = e.clientX - sx; $('#igTrack').style.transform = `translateX(${-(ig.sw || 375) * ig.i + dx}px)`; });
  const up = () => { if (sx == null) return; $('#igTrack').style.transition = ''; sx = null; if (dx < -50) igGo(ig.i + 1); else if (dx > 50) igGo(ig.i - 1); else igGo(ig.i); };
  st.addEventListener('pointerup', up); st.addEventListener('pointercancel', up);
})();

/* ---------- 인스타용 내보내기 ---------- */
const EX = { ratio: 0.8, items: [] };
function exState(path) {
  const d = S.cur.data; d.crops = d.crops || new Map();
  if (!d.crops.has(path)) d.crops.set(path, { mode: 'fill', zoom: 1, ox: 0, oy: 0 });
  return d.crops.get(path);
}
// 프레임(Fw×Fh)에 사진(iw×ih)을 놓는 위치 계산 — 미리보기와 실제 내보내기가 같은 식을 씀
function placeImg(st, iw, ih, Fw, Fh) {
  const base = st.mode === 'fill' ? Math.max(Fw / iw, Fh / ih) : Math.min(Fw / iw, Fh / ih);
  const sc = base * st.zoom, dw = iw * sc, dh = ih * sc;
  const lx = Math.abs(dw - Fw) / 2 / Fw, ly = Math.abs(dh - Fh) / 2 / Fh;
  st.ox = Math.max(-lx, Math.min(lx, st.ox)); st.oy = Math.max(-ly, Math.min(ly, st.oy));
  return { dw, dh, dx: Fw / 2 + st.ox * Fw - dw / 2, dy: Fh / 2 + st.oy * Fh - dh / 2 };
}
$('#btnExport').onclick = () => {
  const d = S.cur?.data;
  if (!d?.sel.length) return toast('먼저 게시할 사진을 골라 주세요');
  const first = d.items.get(d.sel[0]);
  const r0 = first.w && first.h ? first.w / first.h : 0.8;
  const opts = [0.8, 1, 0.75, 1.91];
  EX.ratio = opts.reduce((b, o) => Math.abs(o - Math.min(1.91, Math.max(0.75, r0))) < Math.abs(b - Math.min(1.91, Math.max(0.75, r0))) ? o : b, 0.8);
  if (r0 < 1) EX.ratio = 0.8;
  $('#exRatio').value = String(EX.ratio);
  $('#exFolder').textContent = S.cur.name;
  $('#exMsg').innerHTML = ''; $('#btnExOpen').hidden = true; $('#exProgress').hidden = true; $('#btnDoExport').disabled = false;
  $('#exportModal').hidden = false;
  buildExport();
};
$('#exRatio').onchange = e => { EX.ratio = +e.target.value; buildExport(); };
$('#exBg').onchange = () => document.querySelectorAll('.exFrame').forEach(f => f.style.background = $('#exBg').value);
$('#exAllFill').onclick = () => { S.cur.data.sel.forEach(p => Object.assign(exState(p), { mode: 'fill', zoom: 1, ox: 0, oy: 0 })); buildExport(); };
$('#exAllFit').onclick = () => { S.cur.data.sel.forEach(p => Object.assign(exState(p), { mode: 'fit', zoom: 1, ox: 0, oy: 0 })); buildExport(); };
function buildExport() {
  const d = S.cur.data, g = $('#exGrid'); g.innerHTML = '';
  (EX.obs || []).forEach(o => o.disconnect()); EX.obs = [];
  d.sel.forEach((p, i) => {
    const it = d.items.get(p), st = exState(p);
    const el = document.createElement('div'); el.className = 'exItem';
    el.innerHTML = `<div class="exHead"><span class="n">${i + 1}</span><b></b></div>
      <div class="exFrame"><img><div class="grid3"></div></div>
      <div class="exCtl"><div class="seg"><button data-m="fill">꽉 채우기</button><button data-m="fit">전체 보이기</button></div>
      <button class="small" data-c>가운데</button><span class="z"></span></div>`;
    el.querySelector('b').textContent = it.name;
    const fr = el.querySelector('.exFrame'), img = el.querySelector('img');
    fr.style.aspectRatio = String(EX.ratio); fr.style.background = $('#exBg').value;
    const render = () => {
      if (!img.naturalWidth) return;
      const Fw = fr.clientWidth, Fh = fr.clientHeight;
      const q = placeImg(st, img.naturalWidth, img.naturalHeight, Fw, Fh);
      Object.assign(img.style, { width: q.dw + 'px', height: q.dh + 'px', left: q.dx + 'px', top: q.dy + 'px' });
      el.querySelectorAll('[data-m]').forEach(b => b.classList.toggle('on', b.dataset.m === st.mode));
      el.querySelector('.z').textContent = Math.round(st.zoom * 100) + '%';
    };
    img.onload = render; img.src = thumbURL(it);
    el.querySelectorAll('[data-m]').forEach(b => b.onclick = () => { st.mode = b.dataset.m; st.zoom = 1; st.ox = st.oy = 0; render(); });
    el.querySelector('[data-c]').onclick = () => { st.ox = st.oy = 0; render(); };
    let drag = null;
    fr.addEventListener('pointerdown', e => { fr.setPointerCapture(e.pointerId); drag = { x: e.clientX, y: e.clientY, ox: st.ox, oy: st.oy }; });
    fr.addEventListener('pointermove', e => { if (!drag) return; st.ox = drag.ox + (e.clientX - drag.x) / fr.clientWidth; st.oy = drag.oy + (e.clientY - drag.y) / fr.clientHeight; render(); });
    fr.addEventListener('pointerup', () => { drag = null; });
    fr.addEventListener('wheel', e => { e.preventDefault(); st.zoom = Math.max(st.mode === 'fill' ? 1 : 0.3, Math.min(5, st.zoom * Math.exp(-e.deltaY * 0.0015))); render(); }, { passive: false });
    const ro = new ResizeObserver(render); ro.observe(fr); EX.obs.push(ro);
    g.appendChild(el);
  });
}
$('#btnDoExport').onclick = async () => {
  const d = S.cur.data, btn = $('#btnDoExport');
  btn.disabled = true; $('#exProgress').hidden = false; $('#exProgress div').style.width = '0%';
  try {
    const { dir } = await api('export/prepare', { body: { folder: S.cur.path } });
    const W = 1080, H = Math.round(1080 / EX.ratio), bg = $('#exBg').value, multi = d.sel.length > IG_MAX;
    const sep = dir.includes('\\') ? '\\' : '/';
    for (let i = 0; i < d.sel.length; i++) {
      const it = d.items.get(d.sel[i]), st = exState(it.path);
      $('#exMsg').textContent = `${i + 1} / ${d.sel.length} 만드는 중… ${it.name}`;
      const blob0 = await (await fetch(fileURL(it))).blob();
      const bmp = await createImageBitmap(blob0, { imageOrientation: 'from-image' });
      const c = new OffscreenCanvas(W, H);
      const x = c.getContext('2d'); x.fillStyle = bg; x.fillRect(0, 0, W, H);
      x.imageSmoothingEnabled = true; x.imageSmoothingQuality = 'high';
      const q = placeImg(st, bmp.width, bmp.height, W, H);
      x.drawImage(bmp, q.dx, q.dy, q.dw, q.dh); bmp.close();
      const blob = await toJpeg(c.transferToImageBitmap(), 0.92);
      const post = Math.floor(i / IG_MAX), k = multi ? i % IG_MAX : i;
      const sub = multi ? dir + sep + `게시물 ${post + 1}` : dir;
      const base = it.name.replace(/^\d{1,4}_/, '').replace(/\.[^.]+$/, '');
      const name = `${String(k + 1).padStart(2, '0')}_${base}.jpg`;
      await api(`export?src=${enc(it.path)}&dir=${enc(sub)}&name=${enc(name)}&gps=${$('#exNoGps').checked ? 0 : 1}`, { body: blob });
      $('#exProgress div').style.width = ((i + 1) / d.sel.length * 100) + '%';
    }
    EX.dir = dir;
    const rel = dir.slice(S.cur.path.length + 1);
    $('#exMsg').innerHTML = `<span class="ok">✅ ${d.sel.length}장을 '${rel}' 폴더에 만들었어요.</span> ${multi ? '20장씩 게시물 폴더로 나눴어요.' : ''} 이 폴더 사진을 순서대로 올리면 돼요.`;
    $('#btnExOpen').hidden = false;
  } catch (e) { $('#exMsg').innerHTML = `<span class="err">내보내지 못했어요: ${e.message}</span>`; }
  btn.disabled = false;
};
$('#btnExOpen').onclick = () => EX.dir && api('openexplorer', { body: { path: EX.dir } }).catch(e => toast(e.message));

/* ---------- 저장 ---------- */
// 이 폴더가 쓰는 폴더 이름 (저장 기록에 남은 이름, 없으면 설정)
function dirNames(d) {
  const st = S.init.settings;
  return d?.dirs || { sel: st.selectedDir, und: st.unselectedDir, bk: st.backupDir };
}
function saveBody(dryRun) {
  const d = S.cur.data, selSet = new Set(d.sel);
  return {
    folder: S.cur.path, selected: d.sel, unselected: [...d.items.keys()].filter(p => !selSet.has(p)),
    selectedDir: $('#selDirName').value, unselectedDir: $('#unselDirName').value, backupDir: $('#backupDirName').value, dryRun,
  };
}
function setRestoreBtn() {
  const d = S.cur.data;
  $('#btnRestore').hidden = !d.hasLog;
  $('#btnRestore').textContent = d.lastKind === 'convert' ? '↶ 새 구조로 바꾸기 되돌리기' : '↶ 마지막 저장 되돌리기';
}
$('#btnSave').onclick = async () => {
  const f = S.cur; if (!f?.data) return;
  $('#saveFolderName').textContent = f.name;
  const dn = dirNames(f.data);
  $('#selDirName').value = dn.sel;
  $('#unselDirName').value = dn.und;
  $('#backupDirName').value = dn.bk;
  $('#saveMsg').innerHTML = ''; $('#saveProgress').hidden = true;
  $('#btnExplorer').hidden = true;
  setRestoreBtn();
  $('#afterSave').hidden = true;
  $('#copyInfo').textContent = '확인하는 중…'; $('#copyTo').innerHTML = '';
  $('#copyAutoBox').hidden = $('#btnCopyNow').hidden = $('#btnCopyOpen').hidden = true;
  $('#saveModal').hidden = false;
  await refreshPlan();
};
let planTimer = null;
$('#selDirName').oninput = $('#unselDirName').oninput = $('#backupDirName').oninput = () => { clearTimeout(planTimer); planTimer = setTimeout(refreshPlan, 300); };
async function refreshPlan(keepMsg) {
  const d = S.cur.data;
  const btn = $('#btnDoSave');
  if (!d.sel.length) {
    $('#saveSummary').innerHTML = '<div></div><div class="err">게시할 사진을 한 장 이상 골라 주세요.</div>';
    btn.disabled = true; $('#planTable').innerHTML = ''; CP.needSave = true; refreshCopy(); return;
  }
  try {
    const r = await api('save', { body: saveBody(true) });
    const rel = p => p.startsWith(S.cur.path) ? p.slice(S.cur.path.length + 1) : p;
    const oldBk = r.origMoved ? `<div class="big green">${r.origMoved}장</div><div>예전 <b>${esc((r.oldBackupDirs || []).join(', '))}</b> 폴더의 원본 → <b>${esc(rel(r.backupDir))}</b> 폴더로 합쳐요</div>` : '';
    $('#saveSummary').innerHTML = `
      <div class="big blue">${r.selected}장</div><div>고른 사진 → <b>${esc(rel(r.selectedDir))}</b> 폴더에 <b>001_</b>부터 순서대로 번호${!r.renamed ? ' (이미 그대로예요)' : r.renamed < r.selected ? ` · 이름이나 위치가 바뀌는 것 ${r.renamed}장` : ''}</div>
      <div class="big orange">${r.unselected}장</div><div>고르지 않은 사진 → <b>${esc(rel(r.unselectedDir))}</b> 폴더${r.moved < r.unselected ? ` (이미 들어 있는 ${r.unselected - r.moved}장 포함)` : ''}</div>
      <div class="big green">${r.edited}장</div><div>보정한 사진 → 보정본으로 저장, 원본은 <b>${esc(rel(r.backupDir))}</b> 폴더에 보관</div>${oldBk}
      <div></div><div class="note">폴더 바로 아래에는 사진이 남지 않고 세 폴더로 정리돼요. 파일 내용·촬영 정보(EXIF)·만든/수정한 날짜는 그대로 유지돼요. 보정본도 원본의 촬영 정보와 날짜를 이어받아요.</div>`;
    const t = $('#planTable');
    t.innerHTML = '<tr><th>지금</th><th></th><th>저장 후</th></tr>';
    for (const p of r.plan || []) {
      const tr = document.createElement('tr');
      tr.innerHTML = `<td></td><td>→</td><td class="${p.kind}"></td>`;
      tr.children[0].textContent = rel(p.from); tr.children[2].textContent = rel(p.to); t.appendChild(tr);
    }
    btn.disabled = !(r.plan?.length || r.edited);
    CP.needSave = !!(r.renamed || r.edited);   // 고르지 않은 사진만 정리하면 되는 경우에는 바로 복사할 수 있음
    if (!keepMsg) $('#saveMsg').innerHTML = btn.disabled ? '<span class="note">바뀌는 것이 없어요. 이미 정리된 상태예요.</span>' : '';
  } catch (e) {
    $('#saveSummary').innerHTML = `<div></div><div class="err">${e.message}</div>`; btn.disabled = true; CP.needSave = true;
  }
  refreshCopy();
}

/* ---------- 선택된 사진만 따로 모으기: 정한 폴더 안에 같은 이름의 폴더를 만들고 고른 사진만 복사 ---------- */
const CP = { r: null, needSave: true, busy: false };
async function refreshCopy(done) {
  const f = S.cur; let r;
  try { r = await api('copyout', { body: { folder: f.path, dryRun: true } }); } catch (e) { r = { reason: e.message }; }
  if (S.cur !== f) return;
  CP.r = r;
  $('#copyAuto').checked = !!r.auto;
  $('#copyAutoBox').hidden = !r.to;
  $('#btnCopyPick').textContent = r.to ? '📁 넣을 폴더 바꾸기' : '📁 넣을 폴더 고르기';
  $('#btnCopyNow').hidden = !r.to; $('#btnCopyOpen').hidden = !r.exists;
  $('#copyTo').innerHTML = r.to ? `${esc(r.to.replace(/[\\/]+$/, ''))}\\<b>${esc(r.name)}</b>` : '';
  const changed = (r.added || 0) + (r.renamed || 0) + (r.old?.length || 0);
  $('#btnCopyNow').disabled = CP.busy || CP.needSave || !!r.reason || !changed;
  if (done) { $('#copyInfo').innerHTML = done; return; }
  const oth = r.others?.length ? ` 직접 넣은 다른 사진 ${r.others.length}장(${esc(r.others.slice(0, 3).join(', '))}${r.others.length > 3 ? ' …' : ''})은 건드리지 않아요.` : '';
  $('#copyInfo').innerHTML = !r.to ? `폴더를 한 번 정해 두면, 그 안에 <b>${esc(r.name || f.name)}</b> 폴더를 만들고 선택된 사진만 복사해요.`
    : CP.needSave ? (r.auto ? '저장하면 선택된 사진만 이 폴더에 복사돼요.' : '먼저 저장한 뒤에 복사할 수 있어요.')
      : r.reason ? `<span class="err">${esc(r.reason)}</span>`
        : !changed ? `선택된 사진 ${r.total}장이 이미 똑같이 들어 있어요.${oth}`
          : `${r.exists ? '이미 있는 폴더예요. ' : '폴더를 새로 만들어요. '}${copyCounts(r)}${oth}`;
}
const copyCounts = r => [r.added && `복사할 사진 ${r.added}장`, r.renamed && `번호만 바꿀 사진 ${r.renamed}장`, r.same && `그대로인 사진 ${r.same}장`, r.old?.length && `치울 사진 ${r.old.length}장`].filter(Boolean).join(' · ') + '.';
async function runCopy() {
  const f = S.cur; CP.busy = true; $('#btnCopyNow').disabled = true;
  let done;
  try {
    const p = await api('copyout', { body: { folder: f.path, dryRun: true } });
    if (p.reason) throw new Error(p.reason);
    if (p.old?.length && !await confirmDlg('선택된 사진만 남길까요?', `'${esc(p.name)}' 폴더에 치울 사진이 ${p.old.length}장 있어요. 다시 보정했거나 고르지 않은 사진이에요.<br><span class="note">${esc(p.old.slice(0, 8).join(', '))}${p.old.length > 8 ? ' …' : ''}<br>치우는 사진은 휴지통으로 가고, 작업 폴더의 사진은 그대로예요.</span>`)) done = '복사하지 않았어요. 폴더는 그대로예요.';
    else {
      $('#copyInfo').textContent = '복사하는 중…';
      const r = await api('copyout', { body: { folder: f.path } });
      done = `<span class="ok">✅ 선택된 사진 ${r.total}장을 모아 두었어요.</span> 새로 복사 ${r.added}장${r.renamed ? ` · 번호 바꿈 ${r.renamed}장` : ''}${r.old.length ? ` · 치운 사진 ${r.old.length}장은 ${esc(r.aside)}` : ''}${r.others.length ? ` · 직접 넣은 사진 ${r.others.length}장은 그대로` : ''}`;
    }
  } catch (e) { done = `<span class="err">따로 모으지 못했어요: ${esc(e.message)}</span>`; }
  CP.busy = false;
  if (S.cur === f) await refreshCopy(done);
}
async function setCopyTarget(to, auto) {
  await api('copyout/target', { body: { folder: S.cur.path, to, auto } });
}
$('#btnCopyNow').onclick = runCopy;
$('#btnCopyPick').onclick = async () => {
  const b = $('#btnCopyPick'); b.disabled = true;
  try {
    const { path } = await api('pickfolder', { body: { initial: CP.r?.to || S.cur.path, title: `선택된 사진을 모을 폴더를 고르세요. 그 안에 '${S.cur.name}' 폴더가 만들어져요.`, new: true } });
    if (path) { await setCopyTarget(path, CP.r?.to ? CP.r.auto : true); await refreshCopy(); }
  } catch (e) { $('#copyInfo').innerHTML = `<span class="err">${esc(e.message)}</span>`; }
  b.disabled = false;
};
$('#copyAuto').onchange = async e => { try { await setCopyTarget(CP.r.to, e.target.checked); } catch (err) { toast(err.message, 4000); } refreshCopy(); };
$('#btnCopyOpen').onclick = () => api('openexplorer', { body: { path: CP.r.dest } }).catch(e => toast(e.message));
$('#btnDoSave').onclick = async () => {
  const f = S.cur, btn = $('#btnDoSave');
  btn.disabled = true; $('#saveProgress').hidden = false; $('#saveProgress div').style.width = '40%';
  const slow = setTimeout(() => { $('#saveMsg').innerHTML = '<span class="note">다른 프로그램(백신 등)이 사진을 검사하고 있어서, 끝나기를 기다리고 있어요. 1분쯤 걸릴 수 있으니 창을 닫지 말아 주세요.</span>'; }, 4000);
  try {
    const r = await api('save', { body: saveBody(false) }).finally(() => clearTimeout(slow));
    $('#saveProgress div').style.width = '100%';
    const st = S.init.settings;
    st.selectedDir = basename(r.selectedDir) || st.selectedDir;
    st.unselectedDir = basename(r.unselectedDir) || st.unselectedDir;
    st.backupDir = basename(r.backupDir) || st.backupDir;
    let msg = `<span class="ok">✅ 저장했어요.</span> '${esc(st.selectedDir)}' ${r.selected}장 · '${esc(st.unselectedDir)}'(으)로 옮김 ${r.moved}장 · 보정 반영 ${r.edited}장`;
    if (r.origMoved) msg += ` · 예전 원본 ${r.origMoved}장을 '${esc(st.backupDir)}'(으)로 합침`;
    if (r.editErrors?.length) msg += `<div class="err">보정 반영 실패: ${r.editErrors.join(', ')}</div>`;
    $('#saveMsg').innerHTML = msg;
    $('#btnExplorer').hidden = false;
    await reloadFolder(f);
    setRestoreBtn();
    CP.needSave = false;
    if (CP.r?.to && CP.r.auto && !r.editErrors?.length) await runCopy(); else await refreshCopy();
    const nx = nextFolder(f);
    $('#btnNextFolder').hidden = !nx;
    if (nx) $('#btnNextFolder').textContent = `다음 폴더 정리하기: ${nx.name} →`;
    $('#afterSave').hidden = false;
  } catch (e) {
    $('#saveMsg').innerHTML = `<span class="err">저장하지 못했어요: ${e.message}</span><br><span class="note">파일은 저장 전 상태 그대로예요.</span>`;
    btn.disabled = false;
  }
  setTimeout(() => { $('#saveProgress').hidden = true; }, 600);
};
function nextFolder(f) {
  const i = S.folders.indexOf(f);
  const rest = [...S.folders.slice(i + 1), ...S.folders.slice(0, i)];
  return rest.find(x => folderState(x) !== 'done') || null;
}
$('#btnNextFolder').onclick = () => { const nx = nextFolder(S.cur); $('#saveModal').hidden = true; if (nx) openFolder(nx); };
$('#btnStay').onclick = () => { $('#saveModal').hidden = true; };
$('#btnGoHome').onclick = goHome;
$('#btnQuit2').onclick = quitApp;
$('#btnExplorer').onclick = () => api('openexplorer', { body: { path: S.cur.path } }).catch(e => toast(e.message));
$('#btnRestore').onclick = async () => {
  const conv = S.cur.data.lastKind === 'convert';
  const ok = conv
    ? await confirmDlg('새 구조로 바꾸기 되돌리기', `'새 구조로 바꾸기' 전 상태로 되돌릴까요?<br><span class="note">고른 사진은 다시 폴더 바로 아래로, 원본은 '보정 전 원본' 폴더로 돌아가요.</span>`)
    : await confirmDlg('마지막 저장 되돌리기', '가장 최근에 저장하기 전 상태(파일 이름·위치·원본)로 되돌릴까요?<br><span class="note">보정한 내용은 지워지지 않고 다시 "보정됨(저장 전)" 상태가 돼요.</span>');
  if (!ok) return;
  try {
    const r = await api('restore', { body: { folder: S.cur.path } });
    if (r.settings) S.init.settings = r.settings;
    $('#saveMsg').innerHTML = r.ok ? `<span class="ok">↶ 되돌렸어요 (${r.restored}장).</span>` : `<span class="err">일부만 되돌렸어요: ${esc(r.errors.join(' / '))}</span>`;
    $('#afterSave').hidden = true;
    if (conv && LG.undo) LG.undo.folders = LG.undo.folders.filter(p => p !== S.cur.path);
    await reloadFolder(S.cur);
    setRestoreBtn(); renderLegacyBar();
    if (S.cur.data.hasLog) $('#saveMsg').insertAdjacentHTML('beforeend', ' <span class="note">그 전 기록도 한 번 더 되돌릴 수 있어요.</span>');
    const dn = dirNames(S.cur.data);
    $('#selDirName').value = dn.sel; $('#unselDirName').value = dn.und; $('#backupDirName').value = dn.bk;
    await refreshPlan(true);
  } catch (e) { $('#saveMsg').innerHTML = `<span class="err">${esc(e.message)}</span>`; }
};
async function reloadFolder(f) {
  const r = await api('folder?path=' + enc(f.path));
  applyFolderData(f, r);
  f.draft = false; f.processed = r.processed; f.legacy = r.legacy;
  if (S.cur === f) { renderAll(); const pl = poolList(); setCurrent(pl.find(i => i.path === f.curPath)?.path || pl[0]?.path || null); }
  renderFolders();
}

/* ================= 예전 방식 폴더 → 새 구조 (선택된 사진 / 미선택 사진 / 원본) ================= */
const basename = p => (p || '').split(/[\\/]/).pop();
const LG = { roots: new Map(), done: new Map(), undo: null }; // roots: 연 폴더 → 예전 방식 폴더 목록, done: 방금 바꾼 결과
let lgSeq = 0;
async function checkLegacy(root, browsed) {
  const seq = browsed ? ++lgSeq : 0;
  let r;
  try { r = await api('legacy?root=' + enc(root)); } catch { return; }
  if (browsed && seq !== lgSeq) return; // 다른 폴더로 이미 이동
  // 둘러보던 폴더는 바뀔 때마다 이전 것을 지움 (최근 폴더 것은 남김)
  if (browsed) for (const [k, v] of LG.roots) if (v.browsed && k !== r.root) LG.roots.delete(k);
  if (r.folders.length) LG.roots.set(r.root, { folders: r.folders, browsed: browsed && !S.init.recent.includes(r.root) });
  else LG.roots.delete(r.root);
  renderLegacy();
}
function renderLegacy() {
  const box = $('#legacyList'); box.innerHTML = '';
  const rows = new Map([...LG.done, ...LG.roots]);
  for (const [root] of LG.roots) LG.done.delete(root);
  for (const [root, v] of rows) {
    const row = document.createElement('div'); row.className = 'legacyRow';
    if (v.folders) {
      const n = v.folders.length;
      row.innerHTML = `<span class="lp"></span><span class="lf"></span><button class="primary small">📦 새 구조로 바꾸기 (${n}개 폴더)</button>`;
      row.querySelector('.lp').textContent = '📁 ' + root;
      row.querySelector('.lf').textContent = v.folders.map(f => f.name).join(', ');
      row.querySelector('button').onclick = async () => {
        const r = await convertRoot(root, v.folders);
        if (r) { LG.done.set(root, { converted: r.converted }); LG.roots.delete(root); checkLegacy(root); renderLegacy(); }
      };
    } else {
      row.innerHTML = `<span class="lp"></span><span class="done"></span><button class="small">↶ 되돌리기</button>`;
      row.querySelector('.lp').textContent = '📁 ' + root;
      row.querySelector('.done').textContent = `✅ ${v.converted.length}개 폴더를 새 구조로 바꿨어요`;
      const b = row.querySelector('button');
      b.hidden = !(LG.undo && LG.undo.root === root && LG.undo.folders.length);
      b.onclick = async () => { if (await undoConvert()) { LG.done.delete(root); checkLegacy(root); } };
    }
    box.appendChild(row);
  }
  $('#legacyBox').hidden = !rows.size;
}
function renderLegacyBar() {
  const n = S.folders.filter(f => (f.data ? f.data.legacy : f.legacy)).length;
  const canUndo = !!(LG.undo && LG.undo.root === S.root && LG.undo.folders.length);
  $('#legacyBar').hidden = !n && !canUndo;
  $('#legacyNote').innerHTML = n ? `📦 예전 방식으로 정리된 폴더 <b>${n}개</b>` : '✅ 새 구조(선택된 사진 · 미선택 사진 · 원본)로 바꿨어요';
  $('#btnConvertBar').hidden = !n;
  $('#btnConvertUndoBar').hidden = !canUndo;
}
async function convertRoot(root, folders) {
  const n = folders.length;
  const list = folders.map(f => `<li><b>${esc(f.name)}</b> — 고른 사진 ${f.selected}장 → ${esc(f.selDir)}` +
    (f.backups ? `, ${esc(f.oldBk)} ${f.backups}장 → ${esc(f.bkDir)}` : '') +
    (f.kept ? ` <span class="note">(저장한 뒤에 넣은 사진 ${f.kept}장은 폴더에 그대로 — 아직 안 고른 사진)</span>` : '') + '</li>').join('');
  const ok = await confirmDlg('새 구조로 바꾸기',
    `<b>${n}개 폴더</b>를 새 구조(<b>선택된 사진 · 미선택 사진 · 원본</b>)로 바꿀까요?<ul class="convList">${list}</ul>` +
    '<span class="note">미선택 사진 폴더는 그대로예요. 파일 이름·내용·촬영 정보도 그대로이고, 바꾼 뒤에 되돌릴 수 있어요.</span>',
    [['취소', false], ['바꾸기', true, 'primary']]);
  if (!ok) return null;
  try {
    const r = await api('convert', { body: { root } });
    LG.undo = { root, folders: r.converted.map(f => f.path) };
    if (r.errors?.length) toast('일부 폴더는 바꾸지 못했어요: ' + r.errors.join(' / '), 7000);
    else toast(`✅ ${r.converted.length}개 폴더를 새 구조로 바꿨어요`, 3000);
    return r;
  } catch (e) { toast(e.message, 5000); return null; }
}
async function undoConvert() {
  const u = LG.undo; if (!u?.folders.length) return null;
  if (!(await confirmDlg('바꾸기 되돌리기', `방금 바꾼 <b>${u.folders.length}개 폴더</b>를 예전 방식(고른 사진은 폴더 바로 아래, 원본은 '보정 전 원본')으로 되돌릴까요?`))) return null;
  try {
    const r = await api('convert/undo', { body: { folders: u.folders } });
    LG.undo = null;
    if (r.ok) toast(`↶ ${r.restored}개 폴더를 되돌렸어요`, 2500);
    else toast(`${r.restored}개 폴더를 되돌렸어요. 건너뛴 것: ` + r.errors.join(' / '), 8000);
    return r;
  } catch (e) { toast(e.message, 5000); return null; }
}
// 작업 화면: 폴더 목록을 다시 읽어서 바뀐 경로를 반영 (고른 순서·보정 대기는 프로그램이 함께 옮겨 둠)
async function rescanFolders() {
  let r;
  try { r = await api('scan?root=' + enc(S.root)); } catch (e) { return toast(e.message); }
  const old = new Map(S.folders.map(f => [f.path, f]));
  S.folders = r.folders.map(nf => Object.assign(old.get(nf.path) || {}, nf, { data: null }));
  S.folders.sort((a, b) => (b.isRoot - a.isRoot) || collator.compare(a.name, b.name));
  const cur = S.folders.find(f => f.path === S.cur?.path) || S.folders[0];
  renderLegacyBar();
  if (cur) { cur.curPath = null; openFolder(cur); } else renderFolders();
}
$('#btnConvertBar').onclick = async () => {
  let r;
  try { r = await api('legacy?root=' + enc(S.root)); } catch (e) { return toast(e.message); }
  if (!r.folders.length) { toast('바꿀 폴더가 없어요. 이미 새 구조예요.'); return rescanFolders(); }
  if (S.folders.some(isDirty)) toast('고른 순서와 보정 대기 중인 사진도 새 위치로 함께 옮겨져요', 3000);
  const c = await convertRoot(S.root, r.folders);
  if (c) { LG.done.set(S.root, { converted: c.converted }); await rescanFolders(); }
};
$('#btnConvertUndoBar').onclick = async () => { if (await undoConvert()) { LG.done.delete(S.root); await rescanFolders(); } };

window.addEventListener('beforeunload', () => { try { es.close(); } catch { } });
boot().catch(e => toast(e.message, 5000));

/* ---------- 제품판 업데이트 알림 · 개발판 표시 ---------- */
let updLater = '';
async function checkUpdate() {
  let r; try { r = await api('update'); } catch { return; }
  if (r.channel === 'dev') {
    $('#devBadge').hidden = false; $('#devBadge').textContent = `🧪 개발판 v${r.version}`;
    if (!document.title.startsWith('🧪')) document.title = '🧪 개발판 · ' + document.title;
    return;
  }
  const u = r.update;
  if (!u || updLater === u.version) { $('#updBar').hidden = true; return; }
  $('#updTxt').innerHTML = `🔔 새 버전 <b>v${esc(u.version)}</b>이 준비됐어요 (지금 v${esc(r.version)}) · 고른 사진·보정 대기본은 그대로 이어져요`;
  $('#updBar').hidden = false;
}
$('#updLater').onclick = () => { updLater = ($('#updTxt').textContent.match(/v([\d.]+)/) || [])[1] || ''; $('#updBar').hidden = true; };
$('#updApply').onclick = async () => {
  if (!$('#editor').hidden) return toast('보정 화면을 적용하거나 취소해서 닫은 뒤 바꿔 주세요', 3500);
  const ok = await confirmDlg('새 버전으로 바꾸기', '프로그램을 새 버전으로 바꾸고 다시 켜요.<br>지금 판은 <b>업데이트\\이전 버전</b> 폴더에 보관돼서, 문제가 있으면 되돌릴 수 있어요.', [['취소', false], ['바꾸고 다시 켜기', true, 'primary']]);
  if (!ok) return;
  try {
    const r = await api('update/apply', { body: {} });
    $('#updBar').hidden = true;
    confirmDlg('다시 켜는 중…', `v${esc(r.version)}로 바꿨어요. 잠시 뒤 새 창이 열려요.<br>이 창은 저절로 닫히고, 안 닫히면 닫아 주세요.`, []);
    window.__gptQuitting = true;
    setTimeout(() => window.close(), 6000);
  } catch (e) { toast(e.message, 6000); }
};
checkUpdate();
setInterval(checkUpdate, 60000);
