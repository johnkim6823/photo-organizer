package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

/*
선택된 사진만 따로 모으기.

정해 둔 폴더 안에 작업 폴더와 같은 이름의 폴더를 만들고 '선택된 사진'만 복사함.
  D:\건담 사진\컨셉\2.RX-78 모음\선택된 사진\001_… → D:\건담 사진 (선택본)\모음\2.RX-78 모음\001_…
넣을 곳은 작업 폴더의 위 폴더마다 따로 기억함 (건담 사진 → 개별, 건담 사진\컨셉 → 모음).

다시 복사할 때는 같은 사진이면 번호만 바꾸고, 필요 없어진 예전 사진만 휴지통으로 보냄.
이 작업 폴더에 없는, 사용자가 직접 넣은 다른 사진은 건드리지 않음.
*/

const (
	copyTmpPrefix = ".~gpt_copy_"
	oldCopyDir    = "바뀌기 전 사진" // 휴지통을 못 쓰는 곳(USB·네트워크)에서 예전 사진을 옮겨 둘 폴더
)

type copyPlan struct {
	src, dest string
	total     int
	same      int      // 이미 똑같이 들어 있음
	renames   []planOp // 같은 사진인데 번호만 바뀜
	adds      []planOp // 새로 복사
	old       []string // 다시 보정했거나 고르지 않아서 필요 없는 이 작업 폴더의 사진
	others    []string // 직접 넣은 다른 사진 (그대로 둠)
}

// 이 작업 폴더의 사진을 넣을 곳
func (s *Server) copyTarget(folder string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.settings.CopyTo[normKey(filepath.Dir(folder))]
}

// 탐색기로 열어도 되는 곳인지 (정해 둔 넣을 곳 안의 폴더)
func (s *Server) inCopyTarget(p string) bool {
	if !filepath.IsAbs(p) || !dirExists(p) {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, to := range s.settings.CopyTo {
		if isUnder(p, to) {
			return true
		}
	}
	return false
}

func copyDest(folder, to string) (string, error) {
	name := filepath.Base(folder)
	if cleanDirName(name) == "" {
		return "", errors.New("드라이브 전체는 따로 모을 수 없어요")
	}
	if !dirExists(to) {
		return "", fmt.Errorf("넣을 폴더를 찾을 수 없어요: %s", to)
	}
	dest := filepath.Join(to, name)
	if isUnder(dest, folder) || isUnder(folder, dest) {
		return "", errors.New("지금 작업하는 폴더와 겹쳐요. 다른 폴더를 골라 주세요")
	}
	return dest, nil
}

// p가 dir이거나 그 안에 있는지
func isUnder(p, dir string) bool {
	rel, err := filepath.Rel(normKey(filepath.Clean(dir)), normKey(filepath.Clean(p)))
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func sameContent(a, b string) (bool, error) {
	fa, err := os.Stat(a)
	if err != nil {
		return false, err
	}
	fb, err := os.Stat(b)
	if err != nil {
		return false, err
	}
	if fa.Size() != fb.Size() {
		return false, nil
	}
	da, err := os.ReadFile(a)
	if err != nil {
		return false, err
	}
	db, err := os.ReadFile(b)
	if err != nil {
		return false, err
	}
	return bytes.Equal(da, db), nil
}

func (s *Server) planCopy(folder, to string) (*copyPlan, error) {
	dest, err := copyDest(folder, to)
	if err != nil {
		return nil, err
	}
	lay := s.layoutOf(folder)
	p := &copyPlan{src: filepath.Join(folder, lay.Sel), dest: dest}
	src := listImages(p.src)
	if len(src) == 0 {
		return nil, fmt.Errorf("'%s' 폴더에 사진이 없어요. 먼저 저장해 주세요", lay.Sel)
	}
	p.total = len(src)

	// 이 작업 폴더에 있는 사진 이름(번호 뺀 것). 넣을 곳에 이 이름이 번호와 함께 있으면 예전에 복사한 것으로 봄
	bare := func(n string) string { return strings.ToLower(stripNum(n)) }
	family, exact := map[string]bool{}, map[string]bool{}
	for _, e := range src {
		family[bare(e.Name())] = true
		exact[strings.ToLower(e.Name())] = true
	}
	mine := map[int64][]string{} // 크기 → 작업 폴더의 사진 (번호 없이 섞여 들어간 것을 찾을 때 씀)
	for _, d := range []string{p.src, filepath.Join(folder, lay.Und), folder} {
		for _, e := range listImages(d) {
			family[bare(e.Name())] = true
			if fi, err := e.Info(); err == nil {
				mine[fi.Size()] = append(mine[fi.Size()], filepath.Join(d, e.Name()))
			}
		}
	}
	// 이름은 달라도 작업 폴더의 사진과 내용이 똑같은지 (고르지 않은 사진이 손으로 복사할 때 섞여 들어간 경우)
	fromHere := func(n string) (bool, error) {
		fi, err := os.Stat(filepath.Join(dest, n))
		if err != nil {
			return false, err
		}
		for _, q := range mine[fi.Size()] {
			if eq, err := sameContent(q, filepath.Join(dest, n)); eq || err != nil {
				return eq, err
			}
		}
		return false, nil
	}
	var cand []string
	at := map[string]int{} // 소문자 이름 → cand 번호
	for _, e := range listImages(dest) {
		n := e.Name()
		ours := exact[strings.ToLower(n)] || stripNum(n) != n && family[bare(n)]
		if !ours {
			if ours, err = fromHere(n); err != nil {
				return nil, err
			}
		}
		if ours {
			at[strings.ToLower(n)] = len(cand)
			cand = append(cand, n)
		} else {
			p.others = append(p.others, n)
		}
	}
	used := make([]bool, len(cand))
	from := func(i int) string { return filepath.Join(p.src, src[i].Name()) }

	// 1) 이름까지 같은 자리에 같은 사진이 있는지 (여러 장을 동시에 비교)
	keep := make([]bool, len(src))
	if err := eachFile(len(src), func(i int) (err error) {
		if k, ok := at[strings.ToLower(src[i].Name())]; ok {
			keep[i], err = sameContent(from(i), filepath.Join(dest, cand[k]))
		}
		return err
	}); err != nil {
		return nil, err
	}
	for i := range src {
		if keep[i] {
			used[at[strings.ToLower(src[i].Name())]] = true
			p.same++
		}
	}
	// 2) 번호만 바뀐 같은 사진 → 이름만 바꿈. 없으면 새로 복사
	for i, e := range src {
		if keep[i] {
			continue
		}
		op := planOp{From: from(i), To: filepath.Join(dest, e.Name())}
		found := false
		for k, n := range cand {
			if used[k] || bare(n) != bare(e.Name()) {
				continue
			}
			eq, err := sameContent(from(i), filepath.Join(dest, n))
			if err != nil {
				return nil, err
			}
			if eq {
				used[k], found = true, true
				op.From = filepath.Join(dest, n)
				break
			}
		}
		if found {
			p.renames = append(p.renames, op)
		} else {
			p.adds = append(p.adds, op)
		}
	}
	for k, n := range cand {
		if !used[k] {
			p.old = append(p.old, filepath.Join(dest, n))
		}
	}
	return p, nil
}

// 새 사진을 임시 이름으로 모두 복사한 뒤에야 예전 것을 치움 → 도중에 실패하면 넣을 곳은 그대로임
func (p *copyPlan) run() (aside string, err error) {
	made := !dirExists(p.dest)
	if err := os.MkdirAll(p.dest, 0o755); err != nil {
		return "", fmt.Errorf("폴더를 만들지 못했어요: %v", err)
	}
	// 지난번에 도중에 꺼져서 남은 임시 파일
	if left, _ := os.ReadDir(p.dest); left != nil {
		for _, e := range left {
			if strings.HasPrefix(e.Name(), copyTmpPrefix) {
				_ = os.Remove(filepath.Join(p.dest, e.Name()))
			}
		}
	}
	tag := strconv.FormatInt(time.Now().UnixNano(), 36)
	ops := append([]planOp{}, p.renames...)
	var tmps []string
	for i, a := range p.adds {
		t := filepath.Join(p.dest, fmt.Sprintf("%s%s_%d.tmp", copyTmpPrefix, tag, i))
		tmps = append(tmps, t)
		ops = append(ops, planOp{From: t, To: a.To})
	}
	defer func() {
		if err == nil {
			return
		}
		for _, t := range tmps {
			_ = os.Remove(t)
		}
		if made {
			_ = os.Remove(p.dest) // 비어 있을 때만 지워짐
		}
	}()
	err = eachFile(len(p.adds), func(i int) error {
		if err := copyPhotoRetry(p.adds[i].From, tmps[i]); err != nil {
			return fmt.Errorf("복사하지 못했어요 (%s): %v", filepath.Base(p.adds[i].From), err)
		}
		return nil
	})
	if err != nil {
		return "", err
	}
	if len(p.old) > 0 {
		if aside, err = setAside(p.dest, p.old); err != nil {
			return "", err
		}
	}
	return aside, runOps(ops, nil)
}

func copyPhotoRetry(from, to string) error {
	wait := 30 * time.Millisecond
	for end := time.Now().Add(renameWait); ; {
		err := copyPhoto(from, to)
		if err == nil {
			if t, e := getFileTimes(from); e == nil {
				_ = setFileTimes(to, t)
			}
			return nil
		}
		if !isBusyErr(err) || time.Now().After(end) {
			return err
		}
		time.Sleep(wait)
		wait = min(wait*2, 400*time.Millisecond)
	}
}

var recycle = recycleFiles // 시험할 때 바꿔 끼움

// 필요 없어진 예전 사진을 휴지통으로. 휴지통이 없는 곳이면 지우지 않고 폴더에 옮겨 둠
func setAside(dest string, files []string) (string, error) {
	if err := recycle(files); err != nil {
		log.Printf("recycle: %v", err)
	}
	var left []string
	for _, f := range files {
		if fileExists(f) {
			left = append(left, f)
		}
	}
	if len(left) == 0 {
		return "휴지통으로", nil
	}
	dir := filepath.Join(dest, oldCopyDir)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	for _, f := range left {
		if err := renameRetry(f, uniquePath(filepath.Join(dir, filepath.Base(f)), fileExists)); err != nil {
			return "", fmt.Errorf("예전 사진을 치우지 못했어요 (%s): %v", filepath.Base(f), err)
		}
	}
	return "'" + oldCopyDir + "' 폴더로", nil
}

func baseNames(ps []string) []string {
	out := []string{}
	for _, p := range ps {
		out = append(out, filepath.Base(p))
	}
	return out
}

// 넣을 곳 정하기 · 저장할 때 함께 복사할지
func (s *Server) apiCopyTarget(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Folder string `json:"folder"`
		To     string `json:"to"`
		Auto   bool   `json:"auto"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || !s.inRoot(req.Folder) {
		writeErr(w, 400, "잘못된 요청")
		return
	}
	folder, to := filepath.Clean(req.Folder), filepath.Clean(req.To)
	if !filepath.IsAbs(to) {
		writeErr(w, 400, "넣을 폴더를 골라 주세요")
		return
	}
	// 작업 폴더와 같은 이름의 폴더를 바로 고른 경우 → 그 위 폴더를 고른 것으로 봄 (같은 이름이 두 겹이 되지 않게)
	if strings.EqualFold(filepath.Base(to), filepath.Base(folder)) {
		to = filepath.Dir(to)
	}
	if _, err := copyDest(folder, to); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	s.mu.Lock()
	m := map[string]string{} // 다른 곳에서 읽는 중일 수 있어 새로 만들어 바꿈
	for k, v := range s.settings.CopyTo {
		m[k] = v
	}
	m[normKey(filepath.Dir(folder))] = to
	s.settings.CopyTo, s.settings.CopyAuto = m, req.Auto
	s.mu.Unlock()
	s.saveSettings()
	writeJSON(w, map[string]any{"ok": true, "to": to, "auto": req.Auto})
}

func (s *Server) apiCopyOut(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Folder string `json:"folder"`
		DryRun bool   `json:"dryRun"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || !s.inRoot(req.Folder) || !dirExists(req.Folder) {
		writeErr(w, 400, "잘못된 요청")
		return
	}
	folder := filepath.Clean(req.Folder)
	s.mu.Lock()
	auto := s.settings.CopyAuto
	s.mu.Unlock()
	to := s.copyTarget(folder)
	out := map[string]any{"to": to, "auto": auto, "name": filepath.Base(folder)}
	if to == "" {
		if !req.DryRun {
			writeErr(w, 400, "넣을 폴더를 먼저 골라 주세요")
			return
		}
		writeJSON(w, out)
		return
	}
	atomic.AddInt32(&s.busy, 1)
	defer atomic.AddInt32(&s.busy, -1)
	s.opMu.Lock()
	defer s.opMu.Unlock()
	p, err := s.planCopy(folder, to)
	if err != nil {
		if req.DryRun { // 아직 저장 전이거나 폴더가 없어진 경우: 화면에 이유만 보여 줌
			out["reason"] = err.Error()
			writeJSON(w, out)
			return
		}
		writeErr(w, 400, err.Error())
		return
	}
	out["dest"], out["exists"] = p.dest, dirExists(p.dest)
	out["total"], out["same"], out["renamed"], out["added"] = p.total, p.same, len(p.renames), len(p.adds)
	out["old"], out["others"] = baseNames(p.old), baseNames(p.others)
	if !req.DryRun {
		aside, err := p.run()
		if err != nil {
			log.Printf("copyout: %v", err)
			writeErr(w, 500, err.Error())
			return
		}
		out["aside"] = aside
	}
	writeJSON(w, out)
}
