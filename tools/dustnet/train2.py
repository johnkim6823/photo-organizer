# 먼지·얼룩 AI 학습 (GPU) — 입력: 사진(RGB) [+ 예전 방식이 찾은 곳(cls) 1채널]
# python train2.py 스텝수 [cls|rgb] [hold|all] [이름]
import os, sys, json, time, pickle, numpy as np, torch, torch.nn as nn, torch.nn.functional as F, cv2
C = r'C:\Users\c\dustnet-train\cache'
CH = [16, 32, 48, 64]
HOLD = ('05 ', '30 ')
dev = 'cuda'

class Net(nn.Module):
    def __init__(s, cin=3):
        super().__init__(); c0 = cin
        s.e = nn.ModuleList()
        for c in CH: s.e.append(nn.ModuleList([nn.Conv2d(c0, c, 3, padding=1), nn.Conv2d(c, c, 3, padding=1)])); c0 = c
        s.d = nn.ModuleList()
        for i in range(len(CH) - 2, -1, -1): s.d.append(nn.ModuleList([nn.Conv2d(CH[i + 1] + CH[i], CH[i], 3, padding=1), nn.Conv2d(CH[i], CH[i], 3, padding=1)]))
        s.out = nn.Conv2d(CH[0], 1, 1)
        for m in s.modules():
            if isinstance(m, nn.Conv2d): nn.init.kaiming_normal_(m.weight, nonlinearity='relu'); nn.init.zeros_(m.bias)
        nn.init.normal_(s.out.weight, std=0.02); nn.init.constant_(s.out.bias, -4.0)
    def forward(s, x):
        x = x - 0.5; sk = []
        for i, (a, b) in enumerate(s.e):
            if i: x = F.max_pool2d(x, 2)
            x = F.relu(b(F.relu(a(x)))); sk.append(x)
        for j, (a, b) in enumerate(s.d):
            i = len(CH) - 2 - j
            x = torch.cat([F.interpolate(x, scale_factor=2, mode='nearest'), sk[i]], 1)
            x = F.relu(b(F.relu(a(x))))
        return s.out(x)[:, 0]

def dump(net, path):
    sd = {k: v.detach().float().cpu().numpy() for k, v in net.state_dict().items()}
    p = {}
    for i in range(len(CH)):
        for t, ab in enumerate('ab'): p[f'e{i}{ab}'] = (sd[f'e.{i}.{t}.weight'].transpose(2, 3, 1, 0), sd[f'e.{i}.{t}.bias'])
    for j in range(len(CH) - 1):
        i = len(CH) - 2 - j
        for t, ab in enumerate('ab'): p[f'd{i}{ab}'] = (sd[f'd.{j}.{t}.weight'].transpose(2, 3, 1, 0), sd[f'd.{j}.{t}.bias'])
    p['out'] = (sd['out.weight'].transpose(2, 3, 1, 0), sd['out.bias'])
    pickle.dump(p, open(path, 'wb'))

def score(pred, lab, minsz=3):
    gt = (lab == 1).astype(np.uint8); ign = (lab == 255); K = np.ones((7, 7), np.uint8)
    gtd = cv2.dilate(gt, K) > 0; prd = cv2.dilate(pred.astype(np.uint8), K) > 0
    ng, lg, sg, _ = cv2.connectedComponentsWithStats(gt); okg = sg[:, 4] >= minsz; okg[0] = False
    hit = np.zeros(ng, bool); hit[np.unique(lg[prd])] = True
    npd, lp, sp, _ = cv2.connectedComponentsWithStats(pred.astype(np.uint8)); okp = sp[:, 4] >= 3; okp[0] = False
    near = np.bincount(lp[gtd], minlength=npd) > 0
    ig = np.bincount(lp.ravel(), weights=ign.ravel(), minlength=npd) / np.maximum(1, sp[:, 4])
    good = okp & (near | (ig > 0.5))
    return np.array([okg.sum(), (okg & hit).sum(), good.sum(), (okp & ~good).sum()])

@torch.no_grad()
def predict(net, im, cls=None):
    H, W = im.shape[:2]; Hp, Wp = (H + 7) // 8 * 8, (W + 7) // 8 * 8
    x = torch.zeros(1, 3 if cls is None else 4, Hp, Wp, device=dev)
    x[0, :3, :H, :W] = torch.from_numpy(im).to(dev).permute(2, 0, 1).float() / 255
    if cls is not None: x[0, 3, :H, :W] = torch.from_numpy(cls).to(dev).float()
    return torch.sigmoid(net(x))[0, :H, :W].float().cpu().numpy()

def report(tag, preds, labs):
    for mz in (3, 10):
        s = sum(score(p, l, mz) for p, l in zip(preds, labs))
        print(f'{tag:26s} 크기≥{mz:2d}: 찾음 {s[1]}/{s[0]} ({s[1] / s[0] * 100:.1f}%) | 찾은 {s[2] + s[3]}곳 중 맞음 {s[2] / max(1, s[2] + s[3]) * 100:.1f}% | 오탐 {s[3]}', flush=True)

if __name__ == '__main__':
    N = int(sys.argv[1]); useC = sys.argv[2] == 'cls'; allf = sys.argv[3] == 'all'; name = sys.argv[4]
    meta = [m for m in json.load(open(C + '\\meta.json', encoding='utf-8')) if m[2] == 'ok']
    tr = [m[3] for m in meta if allf or not m[0].startswith(HOLD)]
    te = [m[3] for m in meta if m[0].startswith(HOLD)]
    print('train', len(tr), 'test', len(te), 'cls', useC, flush=True)
    IM, LB, CL, POS = [], [], [], []
    for k in tr:
        lb = np.load(f'{C}\\{k}_lab.npy')
        IM.append(torch.from_numpy(np.load(f'{C}\\{k}_img.npy')).to(dev)); LB.append(torch.from_numpy(lb).to(dev))
        if useC: CL.append(torch.from_numpy(np.load(f'{C}\\{k}_cls.npy')).to(dev))
        ps = np.argwhere(lb == 1)
        if useC:   # 예전 방식이 찾았지만 정답이 아닌 곳도 많이 보게 (거르는 법을 배우도록)
            cl = np.load(f'{C}\\{k}_cls.npy'); neg = np.argwhere((cl == 1) & (lb == 0))
            if len(neg) > 20000: neg = neg[np.random.default_rng(1).choice(len(neg), 20000, replace=False)]
            ps = np.concatenate([ps, neg]) if len(neg) else ps
        if len(ps) > 40000: ps = ps[np.random.default_rng(0).choice(len(ps), 40000, replace=False)]
        POS.append(ps)
    rng = np.random.default_rng(0); S, B = 256, 32; cin = 4 if useC else 3
    def batch():
        X = torch.empty(B, cin, S, S, device=dev); Y = torch.empty(B, S, S, device=dev); M = torch.empty(B, S, S, device=dev)
        for i in range(B):
            j = rng.integers(len(tr)); lb = LB[j]; H, W = lb.shape
            if rng.random() < 0.6 and len(POS[j]):
                cy, cx = POS[j][rng.integers(len(POS[j]))]
                y0 = int(np.clip(cy - rng.integers(S), 0, H - S)); x0 = int(np.clip(cx - rng.integers(S), 0, W - S))
            else: y0 = int(rng.integers(H - S)); x0 = int(rng.integers(W - S))
            x = IM[j][y0:y0 + S, x0:x0 + S].permute(2, 0, 1).float() / 255
            x = (x * rng.uniform(0.85, 1.15) + rng.uniform(-0.06, 0.06)).clamp(0, 1)
            if useC: x = torch.cat([x, CL[j][y0:y0 + S, x0:x0 + S][None].float()], 0)
            l = lb[y0:y0 + S, x0:x0 + S]
            if rng.random() < .5: x = x.flip(2); l = l.flip(1)
            if rng.random() < .5: x = x.flip(1); l = l.flip(0)
            if rng.random() < .5: x = x.transpose(1, 2); l = l.T
            X[i] = x; Y[i] = (l == 1).float(); M[i] = (l != 255).float()
        return X, Y, M
    net = Net(cin).to(dev).to(memory_format=torch.channels_last)
    opt = torch.optim.AdamW(net.parameters(), lr=2e-3, weight_decay=1e-5)
    sch = torch.optim.lr_scheduler.OneCycleLR(opt, max_lr=2e-3, total_steps=N, pct_start=0.03, final_div_factor=20)
    pw = torch.tensor(4.0, device=dev); t0 = time.time(); la = []
    for t in range(1, N + 1):
        X, Y, M = batch()
        with torch.autocast('cuda', dtype=torch.bfloat16):
            z = net(X.contiguous(memory_format=torch.channels_last)).float()
        l = F.binary_cross_entropy_with_logits(z, Y, pos_weight=pw, reduction='none')
        loss = (l * M).sum() / (M.sum() + 1)
        opt.zero_grad(set_to_none=True); loss.backward(); opt.step(); sch.step(); la.append(loss.item())
        if t % 1000 == 0: print(t, round(float(np.mean(la[-1000:])), 4), f'{time.time() - t0:.0f}s', flush=True)
    dump(net, rf'C:\Users\c\dustnet-train\{name}.pkl'); print('saved', name, flush=True)
    del IM, LB, CL; torch.cuda.empty_cache()
    if not allf:
        net.eval(); labs, cls, probs = [], [], []
        for k in te:
            im = np.load(f'{C}\\{k}_img.npy'); labs.append(np.load(f'{C}\\{k}_lab.npy')); c = np.load(f'{C}\\{k}_cls.npy'); cls.append(c > 0)
            probs.append(predict(net, im, c if useC else None))
        report('예전 방식(먼지)', cls, labs)
        for th in (0.3, 0.4, 0.5, 0.6, 0.7):
            report(f'AI th{th}', [p > th for p in probs], labs)
