// AI 모델 실행 (onnxruntime-web, 가능하면 GPU) — ISNet 배경 분리, LaMa AI 지우개
let ort = null, lastDev = '';
const S = 1024;
const MODELS = {
  isnet: { title: '배경 AI 모델 내려받기', what: '배경 분리에 쓰는 AI 모델(ISNet, 약 <b>179MB</b>)', from: 'GitHub (rembg 공개 모델, Apache-2.0)' },
  lama: { title: 'AI 지우개 모델 내려받기', what: 'AI 지우개에 쓰는 모델(LaMa, 약 <b>208MB</b>)', from: 'Hugging Face (Carve/LaMa-ONNX, Apache-2.0) · 안 되면 같은 파일의 GitHub 사본' },
};
const sess = {};   // 이름 → { session, gpu }
const pend = {};   // 만드는 중인 세션 (미리 준비와 실제 사용이 겹쳐도 한 번만 만들게)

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

async function getSession(ui, name, forceCPU) {
  const cur = sess[name];
  if (cur && !(forceCPU && cur.gpu)) return cur;
  if (pend[name] && !forceCPU) { try { return await pend[name]; } catch { /* 미리 준비가 실패했으면 아래에서 다시 */ } }
  const p = makeSession(ui, name, forceCPU, cur);
  if (!forceCPU) pend[name] = p;
  try { return await p; } finally { if (pend[name] === p) delete pend[name]; }
}
async function makeSession(ui, name, forceCPU, cur) {
  await ensureModel(ui, name);
  ui.busy(name === 'lama' ? 'AI 지우개 준비 중… (처음 한 번은 10~20초 걸려요)' : 'AI 준비 중… (처음 한 번은 조금 걸려요)');
  if (!ort) {
    ort = await import('./ort/ort.webgpu.min.mjs');
    ort.env.wasm.wasmPaths = new URL('./ort/', import.meta.url).href;
    ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(8, Math.max(1, (navigator.hardwareConcurrency || 4) - 1)) : 1;
  }
  const buf = await (await fetch(`/api/model/file?name=${name}&t=${ui.TOKEN}`)).arrayBuffer();
  let eps = ['wasm'], gpu = false;
  if (!forceCPU && navigator.gpu) {
    try { if (await navigator.gpu.requestAdapter()) { eps = ['webgpu', 'wasm']; gpu = true; } } catch { }
  }
  let session;
  try {
    session = await ort.InferenceSession.create(buf, { executionProviders: eps, graphOptimizationLevel: 'all' });
  } catch (e) {
    if (!gpu) throw e;
    gpu = false;
    session = await ort.InferenceSession.create(buf, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
  }
  if (cur) try { await cur.session.release(); } catch { }
  sess[name] = { session, gpu };
  return sess[name];
}

export function aiDevice() { return lastDev; }

/* 보정 화면을 열면 뒤에서 AI를 미리 준비 (모델을 이미 받았고 GPU가 있을 때만 — 내려받기 창은 안 띄움)
   LaMa는 '여러 곳 한 번에' 크기로 한 번 돌려 봐서, GPU가 그 크기를 못 버티면 한 곳씩으로 바꿔 둠 */
let warmed = null;
export function warmup(ui) {
  if (warmed || !navigator.gpu) return warmed;
  const quiet = { ...ui, busy() { } };
  warmed = (async () => {
    try { if (!await navigator.gpu.requestAdapter()) return; } catch { return; }
    for (const name of ['isnet', 'lama']) {
      try {
        if ((await ui.api('model?name=' + name)).status !== 'ready') continue;
        const s = await getSession(quiet, name);
        if (name === 'lama' && s.gpu) await lamaBatchTest(s);
      } catch { /* 실제로 쓸 때 다시 시도 */ }
    }
  })();
  return warmed;
}

const L = 512, NN = L * L;
let forced = 0;          // 시험용으로 정한 묶음 크기 (localStorage 'gpt.lamaBatch')
try { const v = +localStorage.getItem('gpt.lamaBatch'); if (v >= 1 && v <= 8) forced = v; } catch { }
let lamaB = forced || 4; // GPU에서 한 번에 돌릴 곳 수 (안 되면 1)
const lamaOk = y => { let bad = 0, hi = 0; for (let i = 0; i < y.length; i += 97) { const v = y[i]; if (!(v === v) || v < -5 || v > 260) bad++; if (v > hi) hi = v; } return !bad && hi > 1; };
async function lamaRaw(s, list) {
  const B = list.length, img = new Float32Array(B * 3 * NN), mask = new Float32Array(B * NN);
  list.forEach((w, b) => { img.set(w.img, b * 3 * NN); mask.set(w.mask, b * NN); });
  const se = s.session;
  const out = await se.run({
    [se.inputNames.includes('image') ? 'image' : se.inputNames[0]]: new ort.Tensor('float32', img, [B, 3, L, L]),
    [se.inputNames.includes('mask') ? 'mask' : se.inputNames[1]]: new ort.Tensor('float32', mask, [B, 1, L, L]),
  });
  const y = out[se.outputNames[0]].data;
  return list.map((_, b) => y.subarray(b * 3 * NN, (b + 1) * 3 * NN));
}
async function lamaBatchTest(s) {
  if (lamaB < 2) return;
  const one = { img: new Float32Array(3 * NN).fill(0.5), mask: new Float32Array(NN) };
  one.mask.fill(1, 200 * L, 210 * L);
  try { const ys = await lamaRaw(s, Array(lamaB).fill(one)); if (!ys.every(lamaOk)) lamaB = 1; }
  catch { lamaB = 1; }
}
// 한 번에 돌릴 곳 수 (GPU일 때만 여러 곳 — CPU는 묶어도 빨라지지 않고 '멈추기'만 늦어짐)
export function lamaBatch() { return sess.lama?.gpu ? lamaB : Math.min(lamaB, forced || 1); }
// 여러 곳을 한 번에: list = [{img, mask}] → 결과 배열. 묶어서 안 되면 한 곳씩
export async function runLamaMany(list, ui, msg) {
  if (warmed) await warmed;
  const s = await getSession(ui, 'lama');
  if (list.length > 1) {
    ui.busy(`${msg} (${s.gpu ? 'GPU' : 'CPU — 조금 걸려요'})`);
    await new Promise(r => setTimeout(r, 20));
    try {
      const ys = await lamaRaw(s, list);
      if (ys.every(lamaOk)) { lastDev = s.gpu ? 'GPU' : 'CPU'; return ys; }
    } catch { /* 아래에서 한 곳씩 */ }
    lamaB = 1;
  }
  const outs = [];
  for (const w of list) outs.push(await runLama(w.img, w.mask, ui, msg));
  return outs;
}

// GPU에서 실패하거나 결과가 이상하면(NaN 등) CPU로 다시
async function run(ui, name, feeds, check) {
  if (warmed) await warmed;   // 미리 준비(시험 실행)와 겹쳐 돌지 않게
  let s = await getSession(ui, name);
  lastDev = s.gpu ? 'GPU' : 'CPU';
  try {
    const out = await s.session.run(feeds(s.session));
    if (!check || check(out[s.session.outputNames[0]].data) || !s.gpu) return { out, s };
  } catch (e) { if (!s.gpu) throw e; }
  s = await getSession(ui, name, true);
  lastDev = 'CPU';
  return { out: await s.session.run(feeds(s.session)), s };
}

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
  await getSession(ui, 'isnet');
  ui.busy(`AI가 피사체를 찾는 중… (${sess.isnet.gpu ? 'GPU' : 'CPU'})`);
  const { out, s } = await run(ui, 'isnet', se => ({ [se.inputNames[0]]: new ort.Tensor('float32', f, [1, 3, S, S]) }));
  const y = out[s.session.outputNames[0]].data;
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < N; i++) { const v = y[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
  const prob = new Float32Array(N), sc = hi > lo ? 1 / (hi - lo) : 0;
  for (let i = 0; i < N; i++) prob[i] = (y[i] - lo) * sc;
  return prob;
}

// LaMa: 512×512 사진(RGB 0~1)과 지울 곳(1) → 채운 사진(RGB 0~255)
export async function runLama(img, mask, ui, msg) {
  await getSession(ui, 'lama');
  ui.busy(`${msg || '🪄 AI가 지우는 중…'} (${sess.lama.gpu ? 'GPU' : 'CPU — 조금 걸려요'})`);
  await new Promise(r => setTimeout(r, 20));   // 진행 글자를 그리고 '멈추기' 클릭을 받을 틈 (CPU 계산은 화면을 잠깐 멈추게 함)
  const ok = lamaOk;
  const { out, s } = await run(ui, 'lama', se => ({
    [se.inputNames.includes('image') ? 'image' : se.inputNames[0]]: new ort.Tensor('float32', img, [1, 3, L, L]),
    [se.inputNames.includes('mask') ? 'mask' : se.inputNames[1]]: new ort.Tensor('float32', mask, [1, 1, L, L]),
  }), ok);
  return out[s.session.outputNames[0]].data;
}
