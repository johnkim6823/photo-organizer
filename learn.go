package main

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"

	"strings"
	"sync"
)

/*
내 보정으로 '어디를 지울지' 배우기 — 학습 자료와 모델을 앱 데이터의 learn.json에 저장.
특징 계산과 학습은 화면(web/learn.js)에서 하고, 여기서는 저장과 '예전에 보정한 사진 쌍' 찾기만 함.
*/

const learnMax = 30000 // 학습 자료 최대 개수 (넘으면 오래된 것부터 버림)

type learnSample struct {
	F   []float64 `json:"f"`
	Y   int       `json:"y"`
	Src string    `json:"src,omitempty"` // review(검토) · miss(AI 지우개로 직접 지운 곳) · past(예전 보정)
}

type learnStore struct {
	Samples []learnSample   `json:"samples"`
	Model   json.RawMessage `json:"model,omitempty"`
	Past    []string        `json:"past,omitempty"` // 이미 배운 예전 보정본 (다시 안 배움)
}

var learnMu sync.Mutex

func (s *Server) learnPath() string { return filepath.Join(s.dataDir, "learn.json") }

func (s *Server) loadLearn() learnStore {
	var st learnStore
	_ = readJSONFile(s.learnPath(), &st)
	return st
}

// GET /api/learn → 전체 / POST /api/learn {add, model, past, reset}
func (s *Server) apiLearn(w http.ResponseWriter, r *http.Request) {
	learnMu.Lock()
	defer learnMu.Unlock()
	st := s.loadLearn()
	if r.Method == http.MethodPost {
		var req struct {
			Add   []learnSample   `json:"add"`
			Model json.RawMessage `json:"model"`
			Past  []string        `json:"past"`
			Reset bool            `json:"reset"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<20)).Decode(&req); err != nil {
			writeErr(w, 400, "잘못된 요청")
			return
		}
		if req.Reset {
			st = learnStore{}
		}
		for _, a := range req.Add {
			if len(a.F) == 0 || len(a.F) > 64 || (a.Y != 0 && a.Y != 1) {
				continue
			}
			st.Samples = append(st.Samples, a)
		}
		if n := len(st.Samples); n > learnMax {
			st.Samples = append([]learnSample(nil), st.Samples[n-learnMax:]...)
		}
		if len(req.Model) > 0 {
			st.Model = req.Model
		}
		st.Past = append(st.Past, req.Past...)
		if err := writeJSONCompact(s.learnPath(), st); err != nil {
			writeErr(w, 500, "학습 기록을 저장하지 못했어요: "+err.Error())
			return
		}
		writeJSON(w, map[string]any{"ok": true, "n": len(st.Samples)})
		return
	}
	if st.Samples == nil {
		st.Samples = []learnSample{}
	}
	writeJSON(w, st)
}

// GET /api/learn/pairs : 연 폴더 아래에서 예전에 보정해 저장한 사진 쌍 (원본 폴더의 원본 ↔ 번호 붙은 보정본)
func (s *Server) apiLearnPairs(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	root := s.root
	s.mu.Unlock()
	if root == "" {
		writeErr(w, 400, "먼저 사진 폴더를 열어 주세요")
		return
	}
	type pair struct {
		Orig   string `json:"orig"`
		Edited string `json:"edited"`
	}
	pairs := []pair{}
	folders := []string{root}
	if ents, err := os.ReadDir(root); err == nil {
		for _, e := range ents {
			if e.IsDir() && !strings.HasPrefix(e.Name(), ".") {
				folders = append(folders, filepath.Join(root, e.Name()))
			}
		}
	}
	for _, f := range folders {
		l := s.layoutOf(f)
		// 보정본이 있을 수 있는 곳: 선택된 사진 폴더, 폴더 바로 아래(예전 구조)
		edited := map[string]string{} // 원래 이름(소문자) → 보정본 경로
		for _, d := range []string{filepath.Join(f, l.Sel), f} {
			for _, e := range listImages(d) {
				n := e.Name()
				if m := numPrefix.FindString(n); m != "" {
					edited[strings.ToLower(n[len(m):])] = filepath.Join(d, n)
				}
			}
		}
		for i, bk := range []string{l.Bk, oldBkDir} {
			if i == 1 && strings.EqualFold(bk, l.Bk) {
				continue
			}
			for _, e := range listImages(filepath.Join(f, bk)) {
				if ed, ok := edited[strings.ToLower(e.Name())]; ok {
					pairs = append(pairs, pair{Orig: filepath.Join(f, bk, e.Name()), Edited: ed})
				}
			}
		}
	}
	writeJSON(w, map[string]any{"pairs": pairs})
}
