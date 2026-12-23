# 모든 보정 쌍의 원본에 예전 방식 먼지 찾기를 돌려 cache/{key}_cls.npy 저장
import os, json, subprocess, tempfile, numpy as np
from concurrent.futures import ProcessPoolExecutor
from prep import load
D = r'C:\Users\c\dustnet-train'; C = D + r'\cache'; ROOT = r'D:\건담 사진'
NODE = D + r'\venv\Lib\site-packages\nodejs_wheel\node.exe'
def one(m):
    key = m[3]; out = f'{C}\\{key}_cls.npy'
    if os.path.exists(out): return key, 'have'
    rgb = load(f'{ROOT}\\{m[0]}\\원본\\{m[1]}')
    H, W = rgb.shape[:2]
    a = np.ascontiguousarray(np.dstack([rgb, np.full((H, W), 255, np.uint8)]))
    fd, tin = tempfile.mkstemp(suffix='.rgba'); os.close(fd); tout = tin + '.m'
    try:
        a.tofile(tin)
        r = subprocess.run([NODE, D + r'\classic.mjs', tin, str(W), str(H), tout], capture_output=True)
        if r.returncode: return key, 'node error ' + r.stderr.decode('utf-8', 'replace')[-300:]
        mk = np.fromfile(tout, np.uint8).reshape(H // 2, W // 2)
        np.save(out, mk)
    finally:
        for f in (tin, tout):
            try: os.remove(f)
            except OSError: pass
    return key, round(float(mk.mean()) * 100, 3)
if __name__ == '__main__':
    meta = [m for m in json.load(open(C + '\\meta.json', encoding='utf-8')) if m[2] == 'ok']
    with ProcessPoolExecutor(12) as ex:
        for i, r in enumerate(ex.map(one, meta)):
            if i % 100 == 0 or 'error' in str(r[1]): print(i, r, flush=True)
    print('done', len(meta))
