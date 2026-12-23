// 예전 방식 먼지 찾기(removeDust)를 그대로 돌려서, 바뀐 곳을 반 크기 마스크로 저장
// node classic.mjs in.rgba W H out.bin
import { readFileSync, writeFileSync } from 'fs';
import { removeDust } from '../../web/imgproc.js';
const [, , inp, Ws, Hs, out] = process.argv, W = +Ws, H = +Hs;
const buf = new Uint8ClampedArray(readFileSync(inp).buffer), orig = buf.slice();
removeDust(buf, W, H, null, { x: 0, y: 0, w: W, h: H }, 6, 65, true);
const w = W >> 1, h = H >> 1, m = new Uint8Array(w * h);
for (let y = 0; y < h * 2; y++) for (let x = 0; x < w * 2; x++) {
  const i = (y * W + x) * 4;
  if (buf[i] !== orig[i] || buf[i + 1] !== orig[i + 1] || buf[i + 2] !== orig[i + 2]) m[(y >> 1) * w + (x >> 1)] = 1;
}
writeFileSync(out, m);
