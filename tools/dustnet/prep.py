# 보정 쌍(원본/X ↔ 선택된 사진/NNN_X) → 반 크기 사진 + 정답(지운 곳) 캐시. 사진은 읽기만 함
import os, re, sys, json, glob, numpy as np, cv2
from PIL import Image, ImageOps
from concurrent.futures import ProcessPoolExecutor
ROOT = r'D:\건담 사진'
OUT = r'C:\Users\c\dustnet-train\cache'

from PIL import ImageCms
import io
SRGB = ImageCms.createProfile('sRGB')
def load(p):   # 프로그램(브라우저)처럼 색 공간(Display P3 등)을 sRGB로 바꿔서 읽음
    im = Image.open(p); icc = im.info.get('icc_profile')
    im = ImageOps.exif_transpose(im).convert('RGB')
    if icc:
        try: im = ImageCms.profileToProfile(im, ImageCms.ImageCmsProfile(io.BytesIO(icc)), SRGB)
        except Exception: pass
    return np.asarray(im)

def one(job):
    key, name, o, e = job
    try:
        a = load(o); b = load(e)
    except Exception as ex:
        return (name, os.path.basename(o), 'err ' + str(ex)[:60])
    if a.shape != b.shape: return (name, os.path.basename(o), 'size')
    ga = cv2.GaussianBlur(cv2.cvtColor(a, cv2.COLOR_RGB2GRAY).astype(np.float32), (3, 3), 0)
    gb = cv2.GaussianBlur(cv2.cvtColor(b, cv2.COLOR_RGB2GRAY).astype(np.float32), (3, 3), 0)
    d = np.abs(ga - gb)
    pos = (d > 18).astype(np.uint8); amb = ((d > 8) & (d <= 18)).astype(np.uint8)
    frac = pos.mean()
    if frac > 0.03: return (name, os.path.basename(o), 'big %.3f' % frac)
    n, lab, st, _ = cv2.connectedComponentsWithStats(cv2.dilate(pos, np.ones((5, 5), np.uint8)))
    big = np.isin(lab, np.where(st[:, 4] > a.shape[0] * a.shape[1] * 0.004)[0][1:])
    H, W = a.shape[:2]; h, w = H // 2, W // 2
    img = cv2.resize(a, (w, h), interpolation=cv2.INTER_AREA)
    P = cv2.resize(pos, (w, h), interpolation=cv2.INTER_LINEAR) > 0
    A = cv2.resize(amb, (w, h), interpolation=cv2.INTER_LINEAR) > 0
    B = cv2.resize(big.astype(np.uint8), (w, h), interpolation=cv2.INTER_NEAREST) > 0
    L = np.zeros((h, w), np.uint8); L[A] = 255; L[P] = 1; L[B] = 255
    np.save(f'{OUT}/{key}_img.npy', img); np.save(f'{OUT}/{key}_lab.npy', L)
    return (name, os.path.basename(o), 'ok', key, float((L == 1).mean()))

if __name__ == '__main__':
    os.makedirs(OUT, exist_ok=True)
    jobs = []
    for fd in sorted(glob.glob(ROOT + '\\*')):
        if not os.path.isdir(fd + '\\원본') or not os.path.isdir(fd + '\\선택된 사진'): continue
        name = os.path.basename(fd)
        eds = {re.sub(r'^\d+_', '', os.path.basename(f)): f for f in glob.glob(fd + '\\선택된 사진\\*')}
        for o in sorted(glob.glob(fd + '\\원본\\*')):
            bn = os.path.basename(o)
            if bn in eds and os.path.splitext(bn)[1].lower() in ('.jpg', '.jpeg', '.png'):
                jobs.append((f'{len(jobs):04d}', name, o, eds[bn]))
    print('pairs', len(jobs), flush=True)
    meta = []
    with ProcessPoolExecutor(max(1, (os.cpu_count() or 4) - 2)) as ex:
        for i, r in enumerate(ex.map(one, jobs, chunksize=2)):
            meta.append(r)
            if i % 50 == 0: print(i, r[:3], flush=True)
    json.dump(meta, open(OUT + '\\meta.json', 'w', encoding='utf-8'), ensure_ascii=False)
    ok = [m for m in meta if m[2] == 'ok']
    print('ok', len(ok), 'skip', len(meta) - len(ok), 'folders', len({m[0] for m in ok}))
