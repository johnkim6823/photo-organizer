// AI 모델 실행 일꾼 (Web Worker) — onnxruntime-web, 가능하면 GPU
// 따로 두는 까닭: ① AI가 도는 동안 화면이 멈추지 않음 ② 한동안 안 쓰면 일꾼을 통째로 끝내서
// AI가 잡아 둔 큰 메모리(WebAssembly 메모리는 한 번 커지면 줄지 않음)를 실제로 돌려줌
let ort = null, TOKEN = '';
const sess = {};          // 이름 → { session, gpu }
const S = 1024, L = 512, NN = L * L;
let lamaB = 4;

async function loadOrt() {
  if (ort) return;
  ort = await import('./ort/ort.webgpu.min.mjs');
  ort.env.wasm.wasmPaths = new URL('./ort/', import.meta.url).href;
  ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(8, Math.max(1, (navigator.hardwareConcurrency || 4) - 1)) : 1;
}

async function create(name, forceCPU) {
  await loadOrt();
  const cur = sess[name];
  // dustnet은 프로그램 안에 들어 있음(약 0.9MB), 나머지는 처음 쓸 때 내려받은 파일
  const url = name === 'dustnet' ? new URL('./models/dustnet.onnx', import.meta.url).href : `/api/model/file?name=${name}&t=${TOKEN}`;
  const buf = await (await fetch(url)).arrayBuffer();
  let eps = ['wasm'], gpu = false;
  if (!forceCPU && navigator.gpu) {
    try { if (await navigator.gpu.requestAdapter()) { eps = ['webgpu', 'wasm']; gpu = true; } } catch { /* GPU 없음 */ }
  }
  let session;
  try {
    session = await ort.InferenceSession.create(buf, { executionProviders: eps, graphOptimizationLevel: 'all' });
  } catch (e) {
    if (!gpu) throw e;
    gpu = false;
    session = await ort.InferenceSession.create(buf, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
  }
  if (cur) try { await cur.session.release(); } catch { /* 이미 놓음 */ }
  sess[name] = { session, gpu };
  return sess[name];
}
async function get(name, forceCPU) {
  const c = sess[name];
  if (c && !(forceCPU && c.gpu)) return c;
  return create(name, forceCPU);
}

const lamaOk = y => { let bad = 0, hi = 0; for (let i = 0; i < y.length; i += 97) { const v = y[i]; if (!(v === v) || v < -5 || v > 260) bad++; if (v > hi) hi = v; } return !bad && hi > 1; };
const own = y => (y.byteOffset === 0 && y.byteLength === y.buffer.byteLength && !(typeof SharedArrayBuffer !== 'undefined' && y.buffer instanceof SharedArrayBuffer) ? y : y.slice());

// GPU에서 실패하거나 결과가 이상하면(NaN 등) CPU로 다시
async function runChecked(name, feeds, check) {
  let s = await get(name);
  try {
    const out = await s.session.run(feeds(s.session));
    const y = out[s.session.outputNames[0]].data;
    if (!check || check(y) || !s.gpu) return { y: own(y), gpu: s.gpu };
  } catch (e) { if (!s.gpu) throw e; }
  s = await get(name, true);
  const out = await s.session.run(feeds(s.session));
  return { y: own(out[s.session.outputNames[0]].data), gpu: false };
}

const lamaFeeds = (img, mask, B) => se => ({
  [se.inputNames.includes('image') ? 'image' : se.inputNames[0]]: new ort.Tensor('float32', img, [B, 3, L, L]),
  [se.inputNames.includes('mask') ? 'mask' : se.inputNames[1]]: new ort.Tensor('float32', mask, [B, 1, L, L]),
});
async function lamaBatchRaw(s, imgs, masks) {
  const B = imgs.length, img = new Float32Array(B * 3 * NN), mask = new Float32Array(B * NN);
  imgs.forEach((a, b) => { img.set(a, b * 3 * NN); mask.set(masks[b], b * NN); });
  const out = await s.session.run(lamaFeeds(img, mask, B)(s.session));
  const y = out[s.session.outputNames[0]].data;
  return imgs.map((_, b) => y.slice(b * 3 * NN, (b + 1) * 3 * NN));
}

// 먼지 AI: 반 크기 RGBA(w×h) + 후보(0/1) 4채널 → 확률(0~255). 512칸 타일, 가장자리 32칸은 겹쳐서 보고 버림
const DT = 512, DM = 32, DS = DT - 2 * DM;
const c8 = v => (v + 7) & ~7;
const dustOk = y => { for (let i = 0; i < y.length; i += 61) { const v = y[i]; if (!(v >= 0 && v <= 1)) return false; } return true; };
async function dustRun(m, prog) {
  const { d, c, w, h } = m, out = new Uint8Array(w * h);
  const tw = w <= DT ? c8(w) : DT, th = h <= DT ? c8(h) : DT, N = tw * th;
  const xs = [], ys = [];
  for (let x = 0; x < w; x += w <= DT ? w : DS) xs.push(x);
  for (let y = 0; y < h; y += h <= DT ? h : DS) ys.push(y);
  const n = xs.length * ys.length; let k = 0, gpu = true;
  const f = new Float32Array(4 * N);
  for (const oy of ys) for (const ox of xs) {
    const sx = w <= DT ? 0 : Math.max(0, Math.min(w - DT, ox - DM)), sy = h <= DT ? 0 : Math.max(0, Math.min(h - DT, oy - DM));
    for (let y = 0; y < th; y++) {
      const yy = Math.min(h - 1, sy + y);
      for (let x = 0; x < tw; x++) {
        const i = (yy * w + Math.min(w - 1, sx + x)) * 4, q = y * tw + x;
        f[q] = d[i] / 255; f[N + q] = d[i + 1] / 255; f[2 * N + q] = d[i + 2] / 255; f[3 * N + q] = c[i >> 2];
      }
    }
    const r = await runChecked('dustnet', se => ({ [se.inputNames[0]]: new ort.Tensor('float32', f, [1, 4, th, tw]) }), dustOk);
    gpu = gpu && r.gpu;
    const ex = Math.min(w, w <= DT ? w : ox + DS), ey = Math.min(h, h <= DT ? h : oy + DS);
    for (let y = oy; y < ey; y++) for (let x = ox; x < ex; x++) out[y * w + x] = Math.round(r.y[(y - sy) * tw + (x - sx)] * 255);
    prog(++k / n);
  }
  return { p: out, gpu, transfer: [out.buffer] };
}

const H = {
  dust(m, prog) { return dustRun(m, prog); },
  init(m) { TOKEN = m.token; if (m.lamaB) lamaB = m.lamaB; },
  async prepare(m) { const s = await get(m.name); return { gpu: s.gpu }; },
  // 미리 준비: 받아 둔 모델의 세션을 만들고, GPU면 LaMa를 '여러 곳 한 번에' 크기로 한 번 돌려 봄
  async warm(m) {
    const res = {};
    for (const name of m.names) {
      try {
        const s = await get(name); res[name] = { gpu: s.gpu };
        if (name === 'lama' && s.gpu && lamaB > 1) {
          const img = new Float32Array(3 * NN).fill(0.5), mask = new Float32Array(NN); mask.fill(1, 200 * L, 210 * L);
          try { if (!(await lamaBatchRaw(s, Array(lamaB).fill(img), Array(lamaB).fill(mask))).every(lamaOk)) lamaB = 1; } catch { lamaB = 1; }
        }
      } catch { /* 실제로 쓸 때 다시 */ }
    }
    return { info: res, lamaB };
  },
  async isnet(m) {
    const r = await runChecked('isnet', se => ({ [se.inputNames[0]]: new ort.Tensor('float32', m.f, [1, 3, S, S]) }));
    return { y: r.y, gpu: r.gpu, transfer: [r.y.buffer] };
  },
  // 여러 곳을 한 번에 (GPU) → 안 되면 한 곳씩 (GPU 실패 시 CPU로)
  async lama(m) {
    const { imgs, masks } = m;
    if (imgs.length > 1) {
      const s = await get('lama');
      try {
        const ys = await lamaBatchRaw(s, imgs, masks);
        if (ys.every(lamaOk)) return { ys, gpu: s.gpu, lamaB, transfer: ys.map(y => y.buffer) };
      } catch { /* 아래에서 한 곳씩 */ }
      lamaB = 1;
    }
    const ys = []; let gpu = true;
    for (let k = 0; k < imgs.length; k++) {
      const r = await runChecked('lama', lamaFeeds(imgs[k], masks[k], 1), lamaOk);
      ys.push(r.y); gpu = gpu && r.gpu;
    }
    return { ys, gpu, lamaB, transfer: ys.map(y => y.buffer) };
  },
};

// 한 번에 하나씩 (같은 세션을 동시에 돌리지 않게)
let queue = Promise.resolve();
self.onmessage = e => {
  const m = e.data;
  queue = queue.then(async () => {
    try {
      const r = await H[m.cmd](m, v => self.postMessage({ id: m.id, prog: v }));
      if (!m.id) return;
      const transfer = (r && r.transfer) || [];
      if (r) delete r.transfer;
      self.postMessage({ id: m.id, ok: true, res: r }, transfer);
    } catch (err) { if (m.id) self.postMessage({ id: m.id, ok: false, err: String(err?.message || err) }); }
  });
};
