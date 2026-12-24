// 사진 → JPEG. 화면 쪽에서 만들면 브라우저가 '한가할 때'까지 최대 1초쯤 미뤘다가 시작하므로 일꾼에서 바로 만듦.
// 쓰고 나서 잠시 쉬면 일꾼을 끝내 메모리를 돌려줌
let W = null, seq = 0, idle = 0;
const calls = new Map();

function drop(err) {
  clearTimeout(idle); W?.terminate(); W = null;
  for (const c of calls.values()) c.no(new Error(err || 'JPEG 일꾼이 멈췄어요'));
  calls.clear();
}
function worker() {
  if (W) return W;
  W = new Worker(new URL('./jpeg-worker.js', import.meta.url), { type: 'module' });
  W.onmessage = e => {
    const { id, blob, err } = e.data, c = calls.get(id);
    calls.delete(id);
    if (!calls.size) idle = setTimeout(drop, 3000);
    if (blob) c?.ok(blob); else c?.no(new Error(err));
  };
  W.onerror = e => { e.preventDefault?.(); drop(e.message); };
  return W;
}
/* src: ImageData(복사해서 넘김, 원래 것은 그대로) 또는 ImageBitmap(넘겨주고 비워짐) */
export function toJpeg(src, quality) {
  return new Promise((ok, no) => {
    clearTimeout(idle);
    const id = ++seq; calls.set(id, { ok, no });
    try { worker().postMessage({ id, src, quality }, src instanceof ImageBitmap ? [src] : []); }
    catch (e) { calls.delete(id); no(e); }
  });
}
