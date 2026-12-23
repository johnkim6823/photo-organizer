// AI 모델 실행 (onnxruntime-web, 가능하면 GPU) — ISNet 건프라 찾기, LaMa AI 지우개, dustnet 먼지·얼룩 찾기
// 실제 계산은 일꾼(ai-worker.js)이 하고, 여기서는 모델 내려받기·진행 표시·일꾼 관리만 함
let lastDev = '';
const S = 1024;
const MODELS = {
  isnet: { title: '배경 AI 모델 내려받기', what: '배경 분리에 쓰는 AI 모델(ISNet, 약 <b>179MB</b>)', from: 'GitHub (rembg 공개 모델, Apache-2.0)' },
  lama: { title: 'AI 지우개 모델 내려받기', what: 'AI 지우개에 쓰는 모델(LaMa, 약 <b>208MB</b>)', from: 'Hugging Face (Carve/LaMa-ONNX, Apache-2.0) · 안 되면 같은 파일의 GitHub 사본' },
};
const info = {};   // 이름 → { gpu } (일꾼에 세션이 있으면)
async function ensureModel(ui, name) {
  const q = '?name=' + name;
  let st = await ui.api('model' + q);
  if (st.status === 'ready') return;
  const m = MODELS[name];
  const ok = await ui.confirmDlg(m.title,
    `${m.what}을 <b>처음 한 번만</b> 내려받아요.<br>
     <span class="note">출처: ${m.from} · 저장 위치: ${st.path}</span>`,
    [['취소', false], ['내려받기', true, 'primary']]);
  if (!ok) throw new Error('cancel');
  st = await ui.api('model/download' + q, { body: {} });
  while (st.status === 'downloading' || st.status === 'missing') {
    const pct = st.total ? Math.floor(st.got / st.total * 100) : 0;
    ui.busy(`AI 모델 내려받는 중… ${pct}% (${(st.got / 1e6).toFixed(0)} / ${(st.total / 1e6).toFixed(0)}MB)`, pct);
    await new Promise(r => setTimeout(r, 500));
    st = await ui.api('model' + q);
  }
  if (st.status !== 'ready') {
    throw new Error(`모델을 내려받지 못했어요: ${st.error}\n직접 받으려면 ${st.url} 파일을 ${st.path} 위치에 넣어 주세요.`);
  }
}

/* ---------- 일꾼 관리: 처음 쓸 때 만들고, 한동안(3분) 안 쓰면 끝내서 메모리를 돌려줌 ---------- */
const IDLE_MS = 3 * 60 * 1000;
let W = null, seq = 0, idleT = 0, TOKEN = '';
const calls = new Map();

let forced = 0;          // 시험용으로 정한 묶음 크기 (localStorage 'gpt.lamaBatch')
try { const v = +localStorage.getItem('gpt.lamaBatch'); if (v >= 1 && v <= 8) forced = v; } catch { /* 없음 */ }
let lamaB = forced || 4; // GPU에서 한 번에 돌릴 곳 수 (안 되면 1)
let warmed = null;

function dropWorker(err) {
  if (W) W.terminate();
  W = null; warmed = null;
  for (const k of Object.keys(info)) delete info[k];
  for (const c of calls.values()) c.rej(err || new Error('AI 작업이 멈췄어요'));
  calls.clear();
}
function worker(ui) {
  clearTimeout(idleT);
  if (ui?.TOKEN) TOKEN = ui.TOKEN;
  if (!W) {
    W = new Worker(new URL('./ai-worker.js', import.meta.url), { type: 'module' });
    W.onmessage = e => {
      const { id, ok, res, err, prog } = e.data, c = calls.get(id);
      if (!c) return;
      if (prog !== undefined) { c.prog?.(prog); return; }
      calls.delete(id);
      if (ok) c.res(res); else c.rej(new Error(err));
      if (!calls.size) armIdle();
    };
    W.onerror = e => { e.preventDefault?.(); dropWorker(new Error('AI 작업이 멈췄어요: ' + (e.message || ''))); };
    W.postMessage({ id: 0, cmd: 'init', token: TOKEN, lamaB });
  }
  return W;
}
function call(ui, cmd, data = {}, transfer = [], prog = null) {
  const w = worker(ui), id = ++seq;
  return new Promise((res, rej) => { calls.set(id, { res, rej, prog }); w.postMessage({ id, cmd, ...data }, transfer); });
}
// CPU로 도는 PC는 AI가 잡은 메모리가 커서 1분, GPU면 3분 뒤에 일꾼을 끝냄
function armIdle(ms) {
  clearTimeout(idleT);
  const cpu = Object.values(info).some(v => v && !v.gpu);
  idleT = setTimeout(() => { if (!calls.size) dropWorker(); }, ms ?? (cpu ? 60 * 1000 : IDLE_MS));
}
// 보정 화면을 닫을 때: 바로 끝내지는 않고(다음 사진에서 또 쓸 수 있게) 기다리는 시간을 다시 셈
export function aiIdle() { if (W && !calls.size) armIdle(); }
// 시험·정리용: 지금 바로 일꾼을 끝냄
export function aiShutdown() { clearTimeout(idleT); if (!calls.size) dropWorker(); }

async function prepare(ui, name) {
  if (name !== 'dustnet') await ensureModel(ui, name);   // dustnet은 프로그램 안에 있음
  if (!info[name]) {
    ui.busy(name === 'lama' ? 'AI 지우개 준비 중… (처음 한 번은 10~20초 걸려요)' : 'AI 준비 중… (처음 한 번은 조금 걸려요)');
    info[name] = await call(ui, 'prepare', { name });
  }
  return info[name];
}

export function aiDevice() { return lastDev; }

/* 보정 화면을 열면 뒤에서 AI를 미리 준비 (모델을 이미 받았고 GPU가 있을 때만 — 내려받기 창은 안 띄움)
   LaMa는 '여러 곳 한 번에' 크기로 한 번 돌려 봐서, GPU가 그 크기를 못 버티면 한 곳씩으로 바꿔 둠 */
export function warmup(ui) {
  if (warmed || !navigator.gpu) return warmed;
  warmed = (async () => {
    try { if (!await navigator.gpu.requestAdapter()) return; } catch { return; }
    const names = ['dustnet'];
    for (const name of ['isnet', 'lama']) {
      try { if ((await ui.api('model?name=' + name)).status === 'ready') names.push(name); } catch { /* 나중에 */ }
    }
    try { const r = await call(ui, 'warm', { names }); Object.assign(info, r.info); lamaB = r.lamaB; } catch { /* 실제로 쓸 때 다시 */ }
  })();
  return warmed;
}

// 한 번에 돌릴 곳 수 (GPU일 때만 여러 곳 — CPU는 묶어도 빨라지지 않음)
export function lamaBatch() { return info.lama?.gpu ? lamaB : Math.min(lamaB, forced || 1); }
// 여러 곳을 한 번에: list = [{img, mask}] → 결과 배열 (넘긴 img·mask는 일꾼에게 넘어가서 더 쓰면 안 됨)
export async function runLamaMany(list, ui, msg) {
  const st = await prepare(ui, 'lama');
  ui.busy(`${msg || '🪄 AI가 지우는 중…'} (${st.gpu ? 'GPU' : 'CPU — 조금 걸려요'})`);
  const imgs = list.map(w => w.img), masks = list.map(w => w.mask);
  const r = await call(ui, 'lama', { imgs, masks }, [...imgs, ...masks].map(a => a.buffer));
  lamaB = r.lamaB; lastDev = r.gpu ? 'GPU' : 'CPU'; info.lama = { gpu: r.gpu && st.gpu };
  return r.ys;
}
// LaMa: 512×512 사진(RGB 0~1)과 지울 곳(1) → 채운 사진(RGB 0~255)
export async function runLama(img, mask, ui, msg) { return (await runLamaMany([{ img, mask }], ui, msg))[0]; }

// baseCanvas의 region 영역 → 1024×1024 확률맵(0~1)
export async function runIsnet(baseCanvas, region, ui) {
  const c = new OffscreenCanvas(S, S);
  const x = c.getContext('2d', { willReadFrequently: true });
  x.imageSmoothingEnabled = true; x.imageSmoothingQuality = 'high';
  x.drawImage(baseCanvas, region.x, region.y, region.w, region.h, 0, 0, S, S);
  const d = x.getImageData(0, 0, S, S).data;
  let mx = 1;
  for (let i = 0; i < d.length; i += 4) { if (d[i] > mx) mx = d[i]; if (d[i + 1] > mx) mx = d[i + 1]; if (d[i + 2] > mx) mx = d[i + 2]; }
  const N = S * S, f = new Float32Array(3 * N);
  for (let p = 0, i = 0; p < N; p++, i += 4) { f[p] = d[i] / mx - 0.5; f[N + p] = d[i + 1] / mx - 0.5; f[2 * N + p] = d[i + 2] / mx - 0.5; }
  const st = await prepare(ui, 'isnet');
  ui.busy(`AI가 피사체를 찾는 중… (${st.gpu ? 'GPU' : 'CPU'})`);
  const r = await call(ui, 'isnet', { f }, [f.buffer]);
  lastDev = r.gpu ? 'GPU' : 'CPU'; info.isnet = { gpu: r.gpu && st.gpu };
  const y = r.y;
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < N; i++) { const v = y[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
  const prob = new Float32Array(N), sc = hi > lo ? 1 / (hi - lo) : 0;
  for (let i = 0; i < N; i++) prob[i] = (y[i] - lo) * sc;
  return prob;
}

// 먼지 AI: 반 크기 RGBA(d, w×h) + 예전 방식 후보(c, w×h 0/1) → 확률맵 Uint8Array(0~255). d·c는 일꾼에게 넘어감
export async function runDustNet(d, c, w, h, ui) {
  const st = await prepare(ui, 'dustnet');
  const dev = st.gpu ? 'GPU' : 'CPU — 조금 걸려요';
  ui.busy(`🧠 AI가 먼지·얼룩을 찾는 중… (${dev})`);
  const r = await call(ui, 'dust', { d, c, w, h }, [d.buffer, c.buffer], v => ui.busy(`🧠 AI가 먼지·얼룩을 찾는 중… ${Math.round(v * 100)}% (${dev})`, Math.round(v * 100)));
  lastDev = r.gpu ? 'GPU' : 'CPU'; info.dustnet = { gpu: r.gpu && st.gpu };
  return r.p;
}
