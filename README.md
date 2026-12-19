# 건프라 사진 정리 (Windows exe)

- 빌드: `GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags "-H windowsgui -s -w" -o 건프라사진정리.exe .`
- 구조: Go 로컬 서버(127.0.0.1, 토큰+Host 검사) + Edge/Chrome 앱 창(web/ 폴더가 exe에 내장)
- web/ort/: onnxruntime-web 1.31.1 (ort.webgpu.min.mjs + asyncify wasm)
- 배경 AI 모델: ISNet general-use (rembg 릴리스, Apache-2.0) — 처음 사용할 때 %LOCALAPPDATA%\GunplaPhotoTool\models 로 내려받음
- 앱 데이터: %LOCALAPPDATA%\GunplaPhotoTool (설정, 임시 선택, 보정 대기본, 썸네일 캐시, log.txt)
- 테스트용(리눅스): GPT_DATA, GPT_PORT, GPT_NO_BROWSER=1, GPT_NO_AUTOEXIT=1 환경변수
