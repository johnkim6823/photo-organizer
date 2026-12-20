package main

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

/*
탐색기에서 폴더를 창으로 끌어다 놓기.
브라우저는 보안 때문에 놓은 폴더의 전체 경로를 알려 주지 않고 이름과 안의 파일 이름만 알려 줌.
그래서 자주 쓰는 곳(최근 연 폴더와 그 위, 시작 폴더, 바탕화면·사진·문서, 각 드라이브)에서
이름이 같고 안의 파일도 같은 폴더를 찾아 경로를 알아냄.
*/

var skipDirs = map[string]bool{"windows": true, "program files": true, "program files (x86)": true, "programdata": true, "$recycle.bin": true,
	"system volume information": true, "appdata": true, "node_modules": true, ".git": true, "proc": true, "sys": true, "dev": true, "usr": true, "lib": true}

func dirMatches(p string, files, dirs []string) bool {
	need, hit := 0, 0
	for _, f := range files {
		need++
		if fileExists(filepath.Join(p, f)) {
			hit++
		}
	}
	for _, d := range dirs {
		need++
		if dirExists(filepath.Join(p, d)) {
			hit++
		}
	}
	if need == 0 {
		return true
	}
	return hit*10 >= need*8 // 80% 이상 같으면 (그사이 파일이 조금 바뀌어도)
}

func (s *Server) locateDir(name string, files, dirs []string) []string {
	home, _ := os.UserHomeDir()
	s.mu.Lock()
	st := s.settings
	s.mu.Unlock()
	var roots []string
	add := func(p string) {
		if p == "" || !dirExists(p) {
			return
		}
		for _, r := range roots {
			if samePath(r, p) {
				return
			}
		}
		roots = append(roots, p)
	}
	add(st.StartDir)
	for _, r := range st.Recent {
		add(r)
		add(filepath.Dir(r))
	}
	for _, d := range []string{"Desktop", "Pictures", "Documents", "Downloads", filepath.Join("OneDrive", "Desktop"), filepath.Join("OneDrive", "바탕 화면"), filepath.Join("OneDrive", "Pictures"), filepath.Join("OneDrive", "사진")} {
		add(filepath.Join(home, d))
	}
	add(home)
	for _, d := range listDrives() {
		add(d)
	}
	var out []string
	seen := map[string]bool{}
	deadline := time.Now().Add(4 * time.Second)
	visited := 0
	type item struct {
		p     string
		depth int
	}
	for _, root := range roots {
		if len(out) > 0 { // 앞쪽(자주 쓰는 곳)에서 찾았으면 드라이브 전체는 안 뒤짐
			break
		}
		q := []item{{root, 0}}
		for len(q) > 0 && visited < 60000 && time.Now().Before(deadline) {
			it := q[0]
			q = q[1:]
			visited++
			if strings.EqualFold(filepath.Base(it.p), name) && !seen[normKey(it.p)] && dirMatches(it.p, files, dirs) {
				seen[normKey(it.p)] = true
				out = append(out, it.p)
				if len(out) >= 6 {
					return out
				}
			}
			if it.depth >= 4 {
				continue
			}
			ents, err := os.ReadDir(it.p)
			if err != nil {
				continue
			}
			for _, e := range ents {
				n := e.Name()
				if !e.IsDir() || strings.HasPrefix(n, ".") || strings.HasPrefix(n, "$") || skipDirs[strings.ToLower(n)] {
					continue
				}
				q = append(q, item{filepath.Join(it.p, n), it.depth + 1})
			}
		}
	}
	return out
}

// POST /api/locate {name, files, dirs}
func (s *Server) apiLocate(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Name  string   `json:"name"`
		Files []string `json:"files"`
		Dirs  []string `json:"dirs"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.Name == "" || strings.ContainsAny(req.Name, `/\`) {
		writeErr(w, 400, "잘못된 요청")
		return
	}
	clean := func(a []string) []string {
		var o []string
		for _, n := range a {
			if n != "" && !strings.ContainsAny(n, `/\`) && n != "." && n != ".." && len(o) < 20 {
				o = append(o, n)
			}
		}
		return o
	}
	writeJSON(w, map[string]any{"matches": s.locateDir(req.Name, clean(req.Files), clean(req.Dirs))})
}

// POST /api/startdir {path} : 처음 화면에서 시작할 폴더 (빈 값이면 해제 → 가장 최근에 연 폴더)
func (s *Server) apiStartDir(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Path string `json:"path"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, 400, "잘못된 요청")
		return
	}
	p := ""
	if req.Path != "" {
		var ok bool
		if p, ok = validRoot(req.Path); !ok {
			writeErr(w, 400, "폴더를 찾을 수 없어요")
			return
		}
	}
	s.mu.Lock()
	s.settings.StartDir = p
	s.mu.Unlock()
	s.saveSettings()
	writeJSON(w, map[string]any{"startDir": p})
}
