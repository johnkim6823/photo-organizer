# 🧠 먼지 AI(dustnet) 학습 도구

프로그램의 `web/models/dustnet.onnx`를 만드는 도구입니다. 내 보정 사진(`원본/X` ↔ `선택된 사진/NNN_X`)에서 '실제로 지운 곳'을 정답으로 배웁니다.

1. `prep.py` — 보정 쌍 → 반 크기 사진 + 정답(흐린 밝기 차이 > 18). 사진은 프로그램처럼 색 공간을 sRGB로 바꿔 읽음
2. `classic.py` + `classic.mjs` — 원본에 예전 방식 먼지 찾기(`removeDust`, 크기 6·민감도 65)를 돌려 후보 마스크 저장 (node 필요)
3. `train2.py 15000 cls all wc2_all` — GPU 학습 (PyTorch). `hold`로 하면 05·30 폴더를 빼고 학습한 뒤 비교 결과를 출력
4. `export_onnx.py wc2_all.pkl 4` — ONNX로 내보내기(입력 4채널: RGB + 후보) → `web/models/dustnet.onnx`

경로(`C:\Users\c\dustnet-train`, `D:\건담 사진`)는 스크립트 위쪽에서 바꾸세요. RTX 5070 Ti 기준 준비 약 4분 + 학습 약 9분.
