// ISNet 배경 분리 (onnxruntime-web, 가능하면 GPU)
let ort = null, session = null, usingGPU = false;
const S = 1024;

async function ensureModel(ui) {
  let st = await ui.api('model');
  if (st.status === 'ready') return;
  const ok = await ui.confirmDlg('배경 AI 모델 내려받기',
    `배경 분리에 쓰는 AI 모델(ISNet, 약 <b>179MB</b>)을 <b>처음 한 번만</b> 내려받아요.<br>
     <span class="note">출처: GitHub (rembg 공개 모델, Apache-2.0) · 저장 위치: ${st.path}</span>`,
    [['취소', false], ['내려받기', true, 'primary']]);
  if (!ok) throw new Error('cancel');
  st = await ui.api('model/download', { body: {} });
  while (st.status === 'downloading' || st.status === 'missing') {
    const pct = st.total ? Math.floor(st.got / st.total * 100) : 0;
    ui.busy(`AI 모델 내려받는 중… ${pct}% (${(st.got / 1e6).toFixed(0)} / ${(st.total / 1e6).toFixed(0)}MB)`, pct);
    await new Promise(r => setTimeout(r, 500));
    st = await ui.api('model');
  }
  if (st.status !== 'ready') {
    throw new Error(`모델을 내려받지 못했어요: ${st.error}\n직접 받으려면 ${st.url} 파일을 ${st.path} 위치에 넣어 주세요.`);
  }
}

async function getSession(ui, forceCPU) {
  if (session && !forceCPU) return session;
  await ensureModel(ui);
  ui.busy('AI 준비 중… (처음 한 번은 조금 걸려요)');
  if (!ort) {
    ort = await import('./ort/ort.webgpu.min.mjs');
    ort.env.wasm.wasmPaths = new URL('./ort/', import.meta.url).href;
    ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(8, Math.max(1, (navigator.hardwareConcurrency || 4) - 1)) : 1;
  }
  const buf = await (await fetch('/api/model/file?t=' + ui.TOKEN)).arrayBuffer();
  let eps = ['wasm'];
  usingGPU = false;
  if (!forceCPU && navigator.gpu) {
    try { if (await navigator.gpu.requestAdapter()) { eps = ['webgpu', 'wasm']; usingGPU = true; } } catch { }
  }
  try {
    session = await ort.InferenceSession.create(buf, { executionProviders: eps, graphOptimizationLevel: 'all' });
  } catch (e) {
    if (!usingGPU) throw e;
    usingGPU = false;
    session = await ort.InferenceSession.create(buf, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
  }
  return session;
}

export function aiDevice() { return session ? (usingGPU ? 'GPU' : 'CPU') : ''; }

// baseCanvas의 region 영역 → 1024×1024 확률맵(0~1)
export async function runIsnet(baseCanvas, region, ui) {
  let sess = await getSession(ui);
  const c = new OffscreenCanvas(S, S);
  const x = c.getContext('2d', { willReadFrequently: true });
  x.imageSmoothingEnabled = true; x.imageSmoothingQuality = 'high';
  x.drawImage(baseCanvas, region.x, region.y, region.w, region.h, 0, 0, S, S);
  const d = x.getImageData(0, 0, S, S).data;
  let mx = 1;
  for (let i = 0; i < d.length; i += 4) { if (d[i] > mx) mx = d[i]; if (d[i + 1] > mx) mx = d[i + 1]; if (d[i + 2] > mx) mx = d[i + 2]; }
  const N = S * S, f = new Float32Array(3 * N);
  for (let p = 0, i = 0; p < N; p++, i += 4) { f[p] = d[i] / mx - 0.5; f[N + p] = d[i + 1] / mx - 0.5; f[2 * N + p] = d[i + 2] / mx - 0.5; }
  ui.busy(`AI가 피사체를 찾는 중… (${usingGPU ? 'GPU' : 'CPU'})`);
  const feeds = () => ({ [sess.inputNames[0]]: new ort.Tensor('float32', f, [1, 3, S, S]) });
  let out;
  try { out = await sess.run(feeds()); }
  catch (e) {
    if (!usingGPU) throw e;
    sess = await getSession(ui, true);
    out = await sess.run(feeds());
  }
  const y = out[sess.outputNames[0]].data;
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < N; i++) { const v = y[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
  const prob = new Float32Array(N), sc = hi > lo ? 1 / (hi - lo) : 0;
  for (let i = 0; i < N; i++) prob[i] = (y[i] - lo) * sc;
  return prob;
}
