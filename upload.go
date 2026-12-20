package main

import (
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// POST /api/upload?dir=…&name=…&mtime=… (본문 = 사진 파일 그대로)
// 끌어다 놓거나 '사진 추가'로 고른 사진을 지금 폴더에 복사. 같은 이름이 있으면 '이름 (2).jpg'처럼 바꿔서, 찍은 시각(파일 시각)은 원래대로.
func (s *Server) apiUpload(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	dir, name := q.Get("dir"), filepath.Base(q.Get("name"))
	if r.Method != http.MethodPost || !s.inRoot(dir) || !dirExists(dir) {
		writeErr(w, 400, "사진을 넣을 폴더가 올바르지 않아요")
		return
	}
	if name == "" || name == "." || strings.ContainsAny(name, `/\:*?"<>|`) || !isImage(name) {
		writeErr(w, 400, "사진 파일(jpg·png·heic·webp)만 넣을 수 있어요: "+name)
		return
	}
	s.opMu.Lock()
	defer s.opMu.Unlock()
	dst := filepath.Join(dir, name)
	ext := filepath.Ext(name)
	base := strings.TrimSuffix(name, ext)
	for i := 2; fileExists(dst); i++ {
		dst = filepath.Join(dir, fmt.Sprintf("%s (%d)%s", base, i, ext))
	}
	tmp := dst + ".part"
	f, err := os.Create(tmp)
	if err != nil {
		writeErr(w, 500, "사진을 넣지 못했어요: "+err.Error())
		return
	}
	n, err := io.Copy(f, http.MaxBytesReader(w, r.Body, 400<<20))
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil || n == 0 {
		os.Remove(tmp)
		writeErr(w, 500, "사진을 넣지 못했어요")
		return
	}
	if err := os.Rename(tmp, dst); err != nil {
		os.Remove(tmp)
		writeErr(w, 500, "사진을 넣지 못했어요: "+err.Error())
		return
	}
	if ms, err := strconv.ParseInt(q.Get("mtime"), 10, 64); err == nil && ms > 0 {
		t := time.UnixMilli(ms)
		_ = os.Chtimes(dst, t, t)
	}
	writeJSON(w, map[string]any{"path": dst, "name": filepath.Base(dst)})
}
