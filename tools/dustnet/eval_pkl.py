# python eval_pkl.py 이름 [cls|rgb] — 학습 안 한 폴더(05·30)에서 비교
import sys, json, pickle, numpy as np, torch
from train2 import Net, CH, C, HOLD, predict, report, dev
name, useC = sys.argv[1], sys.argv[2] == 'cls'
p = pickle.load(open(rf'C:\Users\c\dustnet-train\{name}.pkl', 'rb'))
net = Net(4 if useC else 3).to(dev); sd = {}
for i in range(len(CH)):
    for t, ab in enumerate('ab'): w, b = p[f'e{i}{ab}']; sd[f'e.{i}.{t}.weight'] = torch.tensor(w.transpose(3, 2, 0, 1)); sd[f'e.{i}.{t}.bias'] = torch.tensor(b)
for j in range(len(CH) - 1):
    i = len(CH) - 2 - j
    for t, ab in enumerate('ab'): w, b = p[f'd{i}{ab}']; sd[f'd.{j}.{t}.weight'] = torch.tensor(w.transpose(3, 2, 0, 1)); sd[f'd.{j}.{t}.bias'] = torch.tensor(b)
w, b = p['out']; sd['out.weight'] = torch.tensor(w.transpose(3, 2, 0, 1)); sd['out.bias'] = torch.tensor(b)
net.load_state_dict({k: v.float() for k, v in sd.items()}); net.eval()
meta = [m for m in json.load(open(C + '\\meta.json', encoding='utf-8')) if m[2] == 'ok']
te = [m[3] for m in meta if m[0].startswith(HOLD)]
labs, cls, probs = [], [], []
for k in te:
    im = np.load(f'{C}\\{k}_img.npy'); labs.append(np.load(f'{C}\\{k}_lab.npy')); c = np.load(f'{C}\\{k}_cls.npy'); cls.append(c > 0)
    probs.append(predict(net, im, c if useC else None))
np.save(rf'C:\Users\c\dustnet-train\probs_{name}.npy', np.array(probs, dtype=object), allow_pickle=True)
report('예전 방식(먼지)', cls, labs)
for th in [float(x) for x in sys.argv[3:]] or (0.3, 0.4, 0.5, 0.6, 0.7):
    report(f'AI th{th}', [q > th for q in probs], labs)
