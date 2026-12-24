package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

var imgExts = map[string]bool{".jpg": true, ".jpeg": true, ".png": true, ".webp": true, ".heic": true, ".heif": true}

func isImage(name string) bool {
	if strings.HasPrefix(name, ".~gpt_") || strings.HasPrefix(name, "._") {
		return false
	}
	return imgExts[strings.ToLower(filepath.Ext(name))]
}

func isJPEGName(name string) bool {
	e := strings.ToLower(filepath.Ext(name))
	return e == ".jpg" || e == ".jpeg"
}

func normKey(p string) string {
	if runtime.GOOS == "windows" {
		return strings.ToLower(p)
	}
	return p
}

func samePath(a, b string) bool { return normKey(filepath.Clean(a)) == normKey(filepath.Clean(b)) }

func fileExists(p string) bool {
	fi, err := os.Stat(p)
	return err == nil && !fi.IsDir()
}

func dirExists(p string) bool {
	fi, err := os.Stat(p)
	return err == nil && fi.IsDir()
}

func listImages(dir string) []os.DirEntry {
	ents, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	out := ents[:0]
	for _, e := range ents {
		if !e.IsDir() && isImage(e.Name()) {
			out = append(out, e)
		}
	}
	return out
}

func countImages(dir string) int { return len(listImages(dir)) }

/* ---------- 시작 정보 / 폴더 탐색 ---------- */

type place struct {
	Name string `json:"name"`
	Path string `json:"path"`
}

func (s *Server) apiInit(w http.ResponseWriter, r *http.Request) {
	home, _ := os.UserHomeDir()
	var places []place
	add := func(name, p string) {
		if p != "" && dirExists(p) {
			for _, x := range places {
				if samePath(x.Path, p) {
					return
				}
			}
			places = append(places, place{name, p})
		}
	}
	s.mu.Lock()
	sd := s.settings.StartDir
	s.mu.Unlock()
	add("⭐ 시작 폴더", sd)
	add("바탕화면", filepath.Join(home, "Desktop"))
	add("바탕화면 (OneDrive)", filepath.Join(home, "OneDrive", "Desktop"))
	add("바탕화면 (OneDrive)", filepath.Join(home, "OneDrive", "바탕 화면"))
	add("사진", filepath.Join(home, "Pictures"))
	add("사진 (OneDrive)", filepath.Join(home, "OneDrive", "Pictures"))
	add("사진 (OneDrive)", filepath.Join(home, "OneDrive", "사진"))
	add("다운로드", filepath.Join(home, "Downloads"))
	add("문서", filepath.Join(home, "Documents"))
	add("홈 폴더", home)
	for _, d := range listDrives() {
		add(d, d)
	}
	s.mu.Lock()
	st := s.settings
	s.mu.Unlock()
	recent := []string{} // 비어 있어도 null이 아니라 []로 보내야 화면에서 오류가 안 남
	for _, p := range st.Recent {
		if dirExists(p) {
			recent = append(recent, p)
		}
	}
	// 처음 화면: 지정한 시작 폴더 → 없으면 가장 최근에 연 폴더 → 그것도 없으면 바탕화면
	start := ""
	if st.StartDir != "" && dirExists(st.StartDir) {
		start = st.StartDir
	} else if len(recent) > 0 {
		start = recent[0]
	}
	writeJSON(w, map[string]any{
		"version": appVersion, "os": runtime.GOOS, "places": places, "recent": recent, "start": start,
		"settings": st, "nativePicker": nativePickerAvailable(),
	})
}

type dirEntryOut struct {
	Name   string `json:"name"`
	Path   string `json:"path"`
	Images int    `json:"images"`
	Subs   int    `json:"subs"`
}

func (s *Server) apiLs(w http.ResponseWriter, r *http.Request) {
	p := filepath.Clean(r.URL.Query().Get("path"))
	if p == "" || !filepath.IsAbs(p) {
		writeErr(w, 400, "경로가 올바르지 않아요")
		return
	}
	ents, err := os.ReadDir(p)
	if err != nil {
		writeErr(w, 400, "폴더를 열 수 없어요: "+err.Error())
		return
	}
	dirs := []dirEntryOut{} // 비어 있어도 []로 보냄
	images := 0
	for _, e := range ents {
		n := e.Name()
		if e.IsDir() {
			if strings.HasPrefix(n, ".") || strings.HasPrefix(n, "$") || isHiddenDir(filepath.Join(p, n)) {
				continue
			}
			dirs = append(dirs, dirEntryOut{Name: n, Path: filepath.Join(p, n)})
		} else if isImage(n) {
			images++
		}
	}
	if len(dirs) > 400 {
		dirs = dirs[:400]
	}
	var wg sync.WaitGroup
	sem := make(chan struct{}, 8)
	for i := range dirs {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			sub, err := os.ReadDir(dirs[i].Path)
			if err != nil {
				return
			}
			for _, e := range sub {
				if e.IsDir() {
					dirs[i].Subs++
				} else if isImage(e.Name()) {
					dirs[i].Images++
				}
			}
		}(i)
	}
	wg.Wait()
	parent := filepath.Dir(p)
	if samePath(parent, p) {
		parent = ""
	}
	writeJSON(w, map[string]any{"path": p, "parent": parent, "dirs": dirs, "images": images})
}

func (s *Server) apiPickFolder(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Initial string
		Title   string
		New     bool // 새 폴더 만들기 단추
	}
	_ = json.NewDecoder(r.Body).Decode(&req)
	p, err := pickFolder(req.Initial, req.Title, req.New)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	writeJSON(w, map[string]any{"path": p})
}

/* ---------- 루트 폴더 스캔 ---------- */

type folderOut struct {
	Name       string `json:"name"`
	Path       string `json:"path"`
	Count      int    `json:"count"`
	Unselected int    `json:"unselected"`
	Processed  bool   `json:"processed"`
	IsRoot     bool   `json:"isRoot"`
	Draft      bool   `json:"draft"`
	Edits      int    `json:"edits"`
	Legacy     bool   `json:"legacy"` // 예전 구조(고른 사진이 폴더 바로 아래 / '보정 전 원본')
}

// 사진 폴더 목록에서 뺄 폴더: 내보내기·숨김 폴더와 정리용 폴더(선택된 사진·미선택 사진·원본 등)
func (s *Server) isSpecialDir(name string, extra ...dirNames) bool {
	if strings.HasPrefix(name, "인스타 업로드") || strings.HasPrefix(name, "_") || strings.HasPrefix(name, ".") || strings.HasPrefix(name, "$") ||
		strings.EqualFold(name, oldBkDir) {
		return true
	}
	for _, n := range append(extra, s.defaultNames()) {
		if strings.EqualFold(name, n.Sel) || strings.EqualFold(name, n.Und) || strings.EqualFold(name, n.Bk) {
			return true
		}
	}
	return false
}

func (s *Server) folderInfo(p string, isRoot bool) folderOut {
	s.mu.Lock()
	_, hasDraft := s.drafts[normKey(p)]
	s.mu.Unlock()
	lay := s.layoutOf(p)
	f := folderOut{Name: filepath.Base(p), Path: p, IsRoot: isRoot, Draft: hasDraft}
	f.Count = countImages(p) + countImages(filepath.Join(p, lay.Sel))
	f.Unselected = countImages(filepath.Join(p, lay.Und))
	f.Processed = lay.Processed
	f.Legacy = lay.Legacy
	f.Edits = s.edits.CountUnder(p)
	return f
}

func (s *Server) apiScan(w http.ResponseWriter, r *http.Request) {
	root := filepath.Clean(r.URL.Query().Get("root"))
	if !filepath.IsAbs(root) || !dirExists(root) {
		writeErr(w, 400, "폴더를 찾을 수 없어요")
		return
	}
	s.mu.Lock()
	s.root = root
	rec := []string{root}
	for _, x := range s.settings.Recent {
		if !samePath(x, root) && len(rec) < 8 {
			rec = append(rec, x)
		}
	}
	s.settings.Recent = rec
	s.mu.Unlock()
	s.saveSettings()

	out := []folderOut{}
	if fi := s.folderInfo(root, true); fi.Count+fi.Unselected > 0 {
		out = append(out, fi)
	}
	skip := s.layoutOf(root).dirNames // 연 폴더 자체가 사진 폴더라면 그 안의 정리용 폴더는 따로 보이지 않게
	ents, _ := os.ReadDir(root)
	var wg sync.WaitGroup
	var mu sync.Mutex
	sem := make(chan struct{}, 8)
	for _, e := range ents {
		if !e.IsDir() || s.isSpecialDir(e.Name(), skip) {
			continue
		}
		p := filepath.Join(root, e.Name())
		wg.Add(1)
		go func() {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			fi := s.folderInfo(p, false)
			if fi.Count+fi.Unselected > 0 {
				mu.Lock()
				out = append(out, fi)
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	sort.Slice(out, func(i, j int) bool {
		if out[i].IsRoot != out[j].IsRoot {
			return out[i].IsRoot
		}
		return out[i].Name < out[j].Name
	})
	writeJSON(w, map[string]any{"root": root, "folders": out})
}

/* ---------- 폴더 안 사진 목록 ---------- */

type itemOut struct {
	Path   string `json:"path"`
	Name   string `json:"name"`
	Size   int64  `json:"size"`
	Mtime  int64  `json:"mtime"`
	InSub  bool   `json:"inSub"` // 미선택 사진 폴더에 있음
	InSel  bool   `json:"inSel"` // 지금 '고른 사진'으로 정리돼 있음 (선택된 사진 폴더, 예전 구조면 폴더 바로 아래)
	Date   string `json:"date"`
	W      int    `json:"w"`
	H      int    `json:"h"`
	Edited int64  `json:"edited"`
}

func (s *Server) apiFolder(w http.ResponseWriter, r *http.Request) {
	p := filepath.Clean(r.URL.Query().Get("path"))
	if !s.inRoot(p) || !dirExists(p) {
		writeErr(w, 400, "폴더를 열 수 없어요")
		return
	}
	s.mu.Lock()
	draft := append([]string(nil), s.drafts[normKey(p)]...)
	s.mu.Unlock()
	lay := s.layoutOf(p)

	type src struct {
		dir          string
		inSub, inSel bool
	}
	// 새 구조: 선택된 사진 폴더 = 고른 사진, 폴더 바로 아래 = 아직 정리 안 한 새 사진
	// 예전 구조(저장했지만 선택된 사진 폴더가 없음): 폴더 바로 아래의 001_부터 이어지는 번호 = 고른 사진
	srcs := []src{{dir: p}, {dir: filepath.Join(p, lay.Und), inSub: true}}
	if lay.New {
		srcs = append(srcs, src{dir: filepath.Join(p, lay.Sel), inSel: true})
	}
	items := []itemOut{}
	for _, sd := range srcs {
		for _, e := range listImages(sd.dir) {
			fp := filepath.Join(sd.dir, e.Name())
			fi, err := e.Info()
			if err != nil {
				continue
			}
			it := itemOut{Path: fp, Name: e.Name(), Size: fi.Size(), Mtime: fi.ModTime().UnixMilli(), InSub: sd.inSub, InSel: sd.inSel || sd.dir == p && lay.OldSel[e.Name()]}
			items = append(items, it)
		}
	}
	// 백신이 검사 중이라 안 열리는 사진 때문에 목록 전체가 멈추지 않게 1.5초까지만 기다림 (빠진 날짜·크기는 화면이 조금 뒤 다시 물어봄)
	infoBy := time.Now().Add(1500 * time.Millisecond)
	var late atomic.Bool
	var wg sync.WaitGroup
	sem := make(chan struct{}, 8)
	for i := range items {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			if info, err := s.infos.get(items[i].Path, max(time.Millisecond, time.Until(infoBy))); err == nil {
				items[i].Date, items[i].W, items[i].H = info.Date, info.W, info.H
			} else if err == errLate {
				late.Store(true)
			}
			if e, ok := s.edits.Get(items[i].Path); ok {
				items[i].Edited = e.Stamp
				if e.W > 0 {
					items[i].W, items[i].H = e.W, e.H
				}
			}
		}(i)
	}
	wg.Wait()
	// 화면에 나오는 차례(고른 사진 → 새 사진 → 미선택)로 미리보기를 뒤에서 만들어 둠
	var warm [3][]string
	for _, it := range items {
		k := 1
		if it.InSel {
			k = 0
		} else if it.InSub {
			k = 2
		}
		warm[k] = append(warm[k], it.Path)
	}
	s.warmThumbs(slices.Concat(warm[:]...))
	writeJSON(w, map[string]any{
		"path": p, "items": items, "late": late.Load(), "processed": lay.Processed, "draft": draft, "hasLog": lay.HasLog,
		"lastKind": lay.LastKind, "legacy": lay.Legacy, "dirs": lay.dirNames, "unselectedDir": lay.Und,
	})
}

/* ---------- 파일 / 썸네일 ---------- */

func contentTypeFor(name string) string {
	switch strings.ToLower(filepath.Ext(name)) {
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".png":
		return "image/png"
	case ".webp":
		return "image/webp"
	case ".heic", ".heif":
		return "image/heic"
	}
	return "application/octet-stream"
}

func (s *Server) apiFile(w http.ResponseWriter, r *http.Request) {
	p := filepath.Clean(r.URL.Query().Get("path"))
	if !s.inRoot(p) {
		writeErr(w, 403, "접근할 수 없는 경로")
		return
	}
	serve := p
	ct := contentTypeFor(p)
	if r.URL.Query().Get("orig") == "" {
		if e, ok := s.edits.Get(p); ok {
			serve = e.File
			ct = "image/jpeg"
		}
	}
	// 한 번에 읽고 바로 닫음 → 화면이 사진을 받는 동안에도 저장(이름 바꾸기)이 막히지 않음
	fi, err := os.Stat(serve)
	if err != nil {
		writeErr(w, 404, "파일이 없어요")
		return
	}
	data, err := s.photos.get(serve, 0)
	if err != nil {
		writeErr(w, 404, "파일을 읽지 못했어요")
		return
	}
	w.Header().Set("Content-Type", ct)
	if r.URL.Query().Get("v") != "" {
		w.Header().Set("Cache-Control", "private, max-age=3600")
	} else {
		w.Header().Set("Cache-Control", "no-cache")
	}
	http.ServeContent(w, r, "", fi.ModTime(), bytes.NewReader(data))
}

func (s *Server) apiThumb(w http.ResponseWriter, r *http.Request) {
	p := filepath.Clean(r.URL.Query().Get("path"))
	if !s.inRoot(p) {
		writeErr(w, 403, "접근할 수 없는 경로")
		return
	}
	s.thumbWant.Add(1)
	data, err := s.thumbnail(p)
	s.thumbWant.Add(-1)
	if err != nil {
		writeErr(w, 415, err.Error())
		return
	}
	w.Header().Set("Content-Type", "image/jpeg")
	w.Header().Set("Cache-Control", "private, max-age=86400")
	w.Write(data)
}

/* ---------- 보정본 임시 보관 ---------- */

func (s *Server) apiEdit(w http.ResponseWriter, r *http.Request) {
	p := filepath.Clean(r.URL.Query().Get("path"))
	if !s.inRoot(p) || !fileExists(p) {
		writeErr(w, 400, "잘못된 경로")
		return
	}
	switch r.Method {
	case http.MethodPost:
		data, err := io.ReadAll(io.LimitReader(r.Body, 300<<20))
		if err != nil || len(data) < 4 || data[0] != 0xFF || data[1] != 0xD8 {
			writeErr(w, 400, "보정 이미지가 올바르지 않아요")
			return
		}
		e, err := s.edits.Put(p, data)
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		writeJSON(w, map[string]any{"ok": true, "stamp": e.Stamp, "w": e.W, "h": e.H})
	case http.MethodDelete:
		s.edits.Remove(p)
		writeJSON(w, map[string]any{"ok": true})
	default:
		writeErr(w, 405, "method")
	}
}

func (s *Server) apiDraft(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Folder   string   `json:"folder"`
		Selected []string `json:"selected"`
		Clear    bool     `json:"clear"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || !s.inRoot(req.Folder) {
		writeErr(w, 400, "잘못된 요청")
		return
	}
	s.mu.Lock()
	if req.Clear {
		delete(s.drafts, normKey(req.Folder))
	} else {
		s.drafts[normKey(req.Folder)] = req.Selected
	}
	s.mu.Unlock()
	s.saveDrafts()
	writeJSON(w, map[string]any{"ok": true})
}

func cleanDirName(n string) string {
	n = strings.TrimSpace(n)
	n = strings.Map(func(r rune) rune {
		if strings.ContainsRune(`\/:*?"<>|`, r) || r < 32 {
			return -1
		}
		return r
	}, n)
	n = strings.Trim(n, ". ")
	return n
}

func (s *Server) apiSettings(w http.ResponseWriter, r *http.Request) {
	var req Settings
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, 400, "잘못된 요청")
		return
	}
	n := dirNames{Sel: cleanDirName(req.SelectedDir), Und: cleanDirName(req.UnselectedDir), Bk: cleanDirName(req.BackupDir)}
	if err := checkNames(n); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	s.mu.Lock()
	s.settings.SelectedDir, s.settings.UnselectedDir, s.settings.BackupDir = n.Sel, n.Und, n.Bk
	st := s.settings
	s.mu.Unlock()
	s.saveSettings()
	writeJSON(w, map[string]any{"ok": true, "settings": st})
}

/* ---------- AI 모델 (배경 분리 isnet · AI 지우개 lama) ---------- */

func (s *Server) modelOf(r *http.Request) *ModelMgr {
	if m, ok := s.models[r.URL.Query().Get("name")]; ok {
		return m
	}
	return s.models["isnet"]
}

func (s *Server) apiModel(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, s.modelOf(r).State())
}

func (s *Server) apiModelDownload(w http.ResponseWriter, r *http.Request) {
	m := s.modelOf(r)
	m.Start()
	writeJSON(w, m.State())
}

func (s *Server) apiModelFile(w http.ResponseWriter, r *http.Request) {
	p := s.modelOf(r).Path()
	f, err := os.Open(p)
	if err != nil {
		writeErr(w, 404, "모델이 아직 없어요")
		return
	}
	defer f.Close()
	fi, _ := f.Stat()
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Cache-Control", "no-cache")
	http.ServeContent(w, r, "", fi.ModTime(), f)
}

func uniquePath(p string, taken func(string) bool) string {
	if !taken(p) {
		return p
	}
	ext := filepath.Ext(p)
	base := strings.TrimSuffix(p, ext)
	for i := 2; i < 10000; i++ {
		q := fmt.Sprintf("%s (%d)%s", base, i, ext)
		if !taken(q) {
			return q
		}
	}
	return fmt.Sprintf("%s (%d)%s", base, time.Now().UnixNano(), ext)
}

/* ---------- 인스타용 내보내기 ---------- */

const exportDirName = "인스타 업로드"

// 매번 새 폴더에 저장 (예전 내보내기와 섞이지 않게)
func (s *Server) apiExportPrepare(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Folder string `json:"folder"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || !s.inRoot(req.Folder) || !dirExists(req.Folder) {
		writeErr(w, 400, "잘못된 요청")
		return
	}
	p := filepath.Join(req.Folder, exportDirName)
	for i := 2; dirExists(p) || fileExists(p); i++ {
		p = filepath.Join(req.Folder, fmt.Sprintf("%s %d", exportDirName, i))
	}
	if err := os.MkdirAll(p, 0o755); err != nil {
		writeErr(w, 500, "폴더를 만들지 못했어요: "+err.Error())
		return
	}
	writeJSON(w, map[string]any{"dir": p})
}

func (s *Server) apiExport(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	src, dir := filepath.Clean(q.Get("src")), filepath.Clean(q.Get("dir"))
	name := cleanDirName(q.Get("name"))
	inExport := strings.HasPrefix(filepath.Base(dir), exportDirName) || strings.HasPrefix(filepath.Base(filepath.Dir(dir)), exportDirName)
	if !s.inRoot(src) || !s.inRoot(dir) || !inExport || name == "" {
		writeErr(w, 400, "잘못된 경로")
		return
	}
	data, err := io.ReadAll(io.LimitReader(r.Body, 100<<20))
	if err != nil || len(data) < 4 || data[0] != 0xFF || data[1] != 0xD8 {
		writeErr(w, 400, "이미지가 올바르지 않아요")
		return
	}
	if orig, err := os.ReadFile(src); err == nil && len(orig) > 2 && orig[0] == 0xFF && orig[1] == 0xD8 {
		if sp, err := spliceMeta(data, orig, q.Get("gps") == "0"); err == nil {
			data = sp
		}
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	out := filepath.Join(dir, name)
	if err := os.WriteFile(out, data, 0o644); err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	writeJSON(w, map[string]any{"ok": true, "path": out})
}
