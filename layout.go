package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

/*
폴더 하나의 정리 상태.

  새 구조:   <폴더>/선택된 사진/001_…  ·  <폴더>/미선택 사진/…  ·  <폴더>/원본/…
  예전 구조: <폴더>/001_… (고른 사진이 폴더 바로 아래)  ·  미선택 사진  ·  보정 전 원본

저장 기록(_사진정리_기록.json)의 마지막 항목에 그 폴더가 쓰는 폴더 이름이 남아 있으면 그 이름을 따르고,
없으면 지금 설정의 이름을 씀. 그래서 저장 창에서 이름을 바꿔도 예전에 정리한 폴더를 그대로 알아봄.
*/

type dirNames struct {
	Sel string `json:"sel"`
	Und string `json:"und"`
	Bk  string `json:"bk"`
}

type layout struct {
	dirNames
	HasLog    bool
	New       bool            // 고른 사진이 Sel 폴더에 모여 있음
	Processed bool            // 한 번이라도 저장한 폴더
	Legacy    bool            // 예전 구조라서 새 구조로 바꿀 것이 있음
	LastKind  string          // 마지막 기록: "save" | "convert" | ""
	OldSel    map[string]bool // 예전 구조: 폴더 바로 아래에서 고른 사진으로 저장된 파일 이름
}

func (s *Server) defaultNames() dirNames {
	s.mu.Lock()
	defer s.mu.Unlock()
	return dirNames{Sel: s.settings.SelectedDir, Und: s.settings.UnselectedDir, Bk: s.settings.BackupDir}
}

func (s *Server) layoutOf(folder string) layout {
	l := layout{dirNames: s.defaultNames()}
	var last *SaveLog
	if hist := readLogs(filepath.Join(folder, logName)); len(hist) > 0 {
		l.HasLog = true
		last = &hist[len(hist)-1]
		if d := last.Dirs; d != nil {
			if d.Sel != "" {
				l.Sel = d.Sel
			}
			if d.Und != "" {
				l.Und = d.Und
			}
			if d.Bk != "" {
				l.Bk = d.Bk
			}
		}
		l.LastKind = last.Kind
		if l.LastKind == "" {
			l.LastKind = "save"
		}
	}
	l.New = dirExists(filepath.Join(folder, l.Sel))
	l.Processed = l.HasLog || l.New || dirExists(filepath.Join(folder, l.Und))
	if l.Processed {
		if !l.New {
			l.OldSel = legacySel(folder, last)
		}
		l.Legacy = len(l.OldSel) > 0 || len(oldBackupDirs(folder, []string{oldBkDir}, l.dirNames)) > 0
	}
	return l
}

// 예전 구조에서 마지막 저장 때 '고른 사진'으로 번호가 붙은 파일 (폴더 바로 아래).
// 001_부터 끊김 없이 이어지는 번호만 고른 사진으로 봄 — 저장한 뒤에 따로 넣은 사진(번호가 건너뛴 것)은 아직 안 고른 사진.
// 같은 번호가 둘 이상이면 저장 기록에서 그 이름으로 바뀐 것을 고름
func legacySel(folder string, last *SaveLog) map[string]bool {
	cand := map[int][]string{}
	for _, e := range listImages(folder) {
		n := e.Name()
		loc := numPrefix.FindStringIndex(n)
		if loc == nil || stripNum(n) == n {
			continue
		}
		if k, err := strconv.Atoi(n[:loc[1]-1]); err == nil {
			cand[k] = append(cand[k], n)
		}
	}
	moved := map[string]bool{}
	if last != nil {
		norm := func(x string) string { return strings.TrimRight(normKey(strings.ReplaceAll(x, "\\", "/")), "/") }
		lf := norm(last.Folder)
		for _, m := range last.Moves {
			if t := norm(m.To); strings.LastIndex(t, "/") >= 0 && t[:strings.LastIndex(t, "/")] == lf {
				moved[t[strings.LastIndex(t, "/")+1:]] = true
			}
		}
	}
	out := map[string]bool{}
	for k := 1; ; k++ {
		c := cand[k]
		if len(c) > 1 {
			var hit []string
			for _, n := range c {
				if moved[normKey(n)] {
					hit = append(hit, n)
				}
			}
			c = hit
		}
		if len(c) != 1 {
			return out
		}
		out[c[0]] = true
	}
}

// 새 원본 폴더로 합쳐야 할 예전 원본 폴더들: names 중 지금 쓰는 세 이름(cur)과 겹치지 않고 사진이 들어 있는 것.
// names에는 '보정 전 원본'(예전 기본 이름)과, 이름을 바꿔 저장할 때는 그 폴더가 쓰던 원본 폴더 이름이 들어감
func oldBackupDirs(folder string, names []string, cur dirNames) []string {
	var out []string
	for _, n := range names {
		if n == "" || strings.EqualFold(n, cur.Bk) || strings.EqualFold(n, cur.Sel) || strings.EqualFold(n, cur.Und) {
			continue
		}
		p := filepath.Join(folder, n)
		dup := false
		for _, q := range out {
			dup = dup || samePath(q, p)
		}
		if !dup && countImages(p) > 0 {
			out = append(out, p)
		}
	}
	return out
}

// 이름 세 개가 비어 있지 않고 서로 달라야 함
func checkNames(n dirNames) error {
	if n.Sel == "" || n.Und == "" || n.Bk == "" {
		return errors.New("폴더 이름을 비워 둘 수 없어요")
	}
	if strings.EqualFold(n.Sel, n.Und) || strings.EqualFold(n.Sel, n.Bk) || strings.EqualFold(n.Und, n.Bk) {
		return errors.New("선택된 사진 · 미선택 사진 · 원본 폴더 이름은 서로 달라야 해요")
	}
	return nil
}

// 계획한 이동을 실행. 하나라도 실패하면 모두 원래대로 돌리고 새로 만든 폴더도 지움.
// 지금 자리가 다른 사진의 새 자리와 겹치는 사진만 먼저 임시 이름으로 비켜 두고(1단계), 나머지는 새 자리로 바로 옮김(2단계).
// 임시 이름의 번호(i)는 기록(Moves)의 순서와 같아야 함 — 도중에 멈췄을 때 되돌리기가 임시 파일을 찾음.
func runOps(ops []planOp, mkdirs []string) error {
	tag := fmt.Sprintf("%x", time.Now().UnixNano())
	targets := make(map[string]bool, len(ops))
	for _, op := range ops {
		targets[normKey(op.To)] = true
	}
	st := make([]opState, len(ops))
	for i := range ops {
		if targets[normKey(ops[i].From)] {
			ops[i].tmp = filepath.Join(filepath.Dir(ops[i].From), fmt.Sprintf(".~gpt_%s_%d.tmp", tag, i))
		}
	}
	fail := func() {
		rollback(ops, st)
		for i := len(mkdirs) - 1; i >= 0; i-- {
			_ = os.Remove(mkdirs[i])
		}
	}
	err := eachFile(len(ops), func(i int) error {
		if ops[i].tmp == "" {
			return nil
		}
		if err := renameRetry(ops[i].From, ops[i].tmp); err != nil {
			return fmt.Errorf("이름을 바꾸지 못했어요 (%s): %v — 다른 프로그램에서 열려 있지 않은지 확인해 주세요", filepath.Base(ops[i].From), err)
		}
		st[i] = opParked
		return nil
	})
	if err != nil {
		fail()
		return err
	}
	for _, d := range mkdirs {
		if err := os.MkdirAll(d, 0o755); err != nil {
			fail()
			return fmt.Errorf("'%s' 폴더를 만들지 못했어요: %v", filepath.Base(d), err)
		}
	}
	err = eachFile(len(ops), func(i int) error {
		from := ops[i].From
		if ops[i].tmp != "" {
			from = ops[i].tmp
		}
		if err := renameRetry(from, ops[i].To); err != nil {
			return fmt.Errorf("이름을 바꾸지 못했어요 (%s): %v — 다른 프로그램에서 열려 있지 않은지 확인해 주세요", filepath.Base(ops[i].From), err)
		}
		st[i] = opMoved
		return nil
	})
	if err != nil {
		fail()
		return err
	}
	return nil
}

// 비어 있게 된 예전 폴더 정리 (사진이나 다른 파일이 남아 있으면 그대로 둠). 지운 것만 돌려줌 → 되돌릴 때 다시 만듦.
// 윈도우·맥이 저절로 만드는 썸네일 캐시 파일(Thumbs.db, .DS_Store)만 남아 있으면 그것과 함께 지움
func removeEmptyDirs(dirs []string) []string {
	var out []string
	for _, d := range dirs {
		ents, err := os.ReadDir(d)
		if err != nil {
			continue
		}
		junk := true
		for _, e := range ents {
			n := strings.ToLower(e.Name())
			junk = junk && !e.IsDir() && (n == "thumbs.db" || n == ".ds_store")
		}
		if !junk {
			continue
		}
		for _, e := range ents {
			p := filepath.Join(d, e.Name())
			unhideFile(p)
			_ = os.Remove(p)
		}
		if os.Remove(d) == nil {
			out = append(out, d)
		}
	}
	return out
}

// 파일이 옮겨졌을 때 '보정 대기' 항목과 임시로 기억한 고른 순서도 따라가게 (pairs: 옛 경로 키 → 새 경로)
func (s *Server) followMoves(folder string, pairs map[string]string) {
	if len(pairs) == 0 {
		return
	}
	s.edits.RekeyAll(pairs)
	s.mu.Lock()
	d, ok := s.drafts[normKey(folder)]
	if ok {
		for i, p := range d {
			if to, ok := pairs[normKey(p)]; ok {
				d[i] = to
			}
		}
	}
	s.mu.Unlock()
	if ok {
		s.saveDrafts()
	}
}

/* ---------- 예전 구조 → 새 구조 바꾸기 ---------- */

type convPlan struct {
	Folder string
	Name   string
	Kept   int // 폴더 바로 아래에 그대로 두는 사진 (저장한 뒤에 넣은 사진)
	lay    layout
	target dirNames
	ops    []planOp
	mkdirs []string
	rmdirs []string
}

func (p *convPlan) counts() (sel, bk int) {
	return countKind(p.ops, "sel"), countKind(p.ops, "orig")
}

// 예전 구조 폴더를 새 구조로 바꾸는 계획: 폴더 바로 아래 사진(=고른 사진) → 선택된 사진, 보정 전 원본 → 원본.
// 미선택 사진 폴더는 그대로. 바꿀 것이 없으면 nil.
func (s *Server) planConvert(folder string) (*convPlan, error) {
	lay := s.layoutOf(folder)
	if !lay.Legacy {
		return nil, nil
	}
	t := lay.dirNames // 이 폴더가 쓰는 이름 그대로 (예전 기록에는 이름이 없어서 지금 설정의 이름)
	if err := checkNames(t); err != nil {
		return nil, err
	}
	p := &convPlan{Folder: folder, Name: filepath.Base(folder), lay: lay, target: t}
	selDir, bkDir := filepath.Join(folder, t.Sel), filepath.Join(folder, t.Bk)
	targets := map[string]bool{}
	taken := func(q string) bool { return targets[normKey(q)] || fileExists(q) || dirExists(q) }
	add := func(from, to, kind string) {
		to = uniquePath(to, taken)
		targets[normKey(to)] = true
		p.ops = append(p.ops, planOp{From: from, To: to, kind: kind})
	}
	for _, e := range listImages(folder) { // 고른 사진만 옮기고, 저장한 뒤에 따로 넣은 사진은 그대로 (아직 안 고른 사진)
		if lay.OldSel[e.Name()] {
			add(filepath.Join(folder, e.Name()), filepath.Join(selDir, e.Name()), "sel")
		} else if !lay.New {
			p.Kept++
		}
	}
	for _, old := range oldBackupDirs(folder, []string{oldBkDir}, t) {
		for _, e := range listImages(old) {
			add(filepath.Join(old, e.Name()), filepath.Join(bkDir, e.Name()), "orig")
		}
		p.rmdirs = append(p.rmdirs, old)
	}
	if len(p.ops) == 0 {
		return nil, nil
	}
	nSel, nBk := p.counts()
	if nSel > 0 && !dirExists(selDir) {
		p.mkdirs = append(p.mkdirs, selDir)
	}
	if nBk > 0 && !dirExists(bkDir) {
		p.mkdirs = append(p.mkdirs, bkDir)
	}
	return p, nil
}

func (s *Server) runConvert(p *convPlan) error {
	logPath := filepath.Join(p.Folder, logName)
	lg := SaveLog{App: appID, Version: 3, Kind: "convert", Time: time.Now().Format(time.RFC3339), Folder: p.Folder, Dirs: &p.target}
	for _, op := range p.ops {
		lg.Moves = append(lg.Moves, MoveRec{From: op.From, To: op.To})
	}
	lg.CreatedDirs = append(lg.CreatedDirs, p.mkdirs...)
	hist := readLogs(logPath)
	if err := writeLogs(logPath, append(hist, lg)); err != nil {
		return fmt.Errorf("기록 파일을 쓸 수 없어요: %v", err)
	}
	if err := runOps(p.ops, p.mkdirs); err != nil {
		_ = writeLogs(logPath, hist)
		return err
	}
	lg.RemovedDirs = removeEmptyDirs(p.rmdirs)
	lg.Done = true
	_ = writeLogs(logPath, append(hist, lg))
	pairs := map[string]string{}
	for _, op := range p.ops {
		pairs[normKey(op.From)] = op.To
	}
	s.followMoves(p.Folder, pairs)
	return nil
}

// root 자신과 바로 아래 폴더 중 예전 구조인 것 (폴더 목록과 같은 범위)
func (s *Server) legacyPlans(root string) ([]*convPlan, []string) {
	cands := []string{root}
	skip := s.layoutOf(root).dirNames
	if ents, err := os.ReadDir(root); err == nil {
		for _, e := range ents {
			if e.IsDir() && !s.isSpecialDir(e.Name(), skip) {
				cands = append(cands, filepath.Join(root, e.Name()))
			}
		}
	}
	var plans []*convPlan
	var errs []string
	for _, f := range cands {
		p, err := s.planConvert(f)
		if err != nil {
			errs = append(errs, fmt.Sprintf("%s: %v", filepath.Base(f), err))
		} else if p != nil {
			plans = append(plans, p)
		}
	}
	sort.Slice(plans, func(i, j int) bool { return plans[i].Name < plans[j].Name })
	return plans, errs
}

type convOut struct {
	Name     string `json:"name"`
	Path     string `json:"path"`
	Selected int    `json:"selected"` // 선택된 사진 폴더로 옮길 사진
	Backups  int    `json:"backups"`  // 원본 폴더로 합칠 사진
	Kept     int    `json:"kept"`     // 저장한 뒤에 넣은 사진 (폴더에 그대로)
	SelDir   string `json:"selDir"`
	BkDir    string `json:"bkDir"`
	OldBk    string `json:"oldBk"`
}

func toConvOut(p *convPlan) convOut {
	a, b := p.counts()
	o := convOut{Name: p.Name, Path: p.Folder, Selected: a, Backups: b, Kept: p.Kept, SelDir: p.target.Sel, BkDir: p.target.Bk}
	if len(p.rmdirs) > 0 {
		o.OldBk = filepath.Base(p.rmdirs[0])
	}
	return o
}

func validRoot(p string) (string, bool) {
	p = filepath.Clean(p)
	return p, p != "" && filepath.IsAbs(p) && dirExists(p)
}

// GET /api/legacy?root=… : 예전 구조 폴더 목록 (바꾸기 전 미리 보기)
func (s *Server) apiLegacy(w http.ResponseWriter, r *http.Request) {
	root, ok := validRoot(r.URL.Query().Get("root"))
	if !ok {
		writeErr(w, 400, "폴더를 찾을 수 없어요")
		return
	}
	plans, errs := s.legacyPlans(root)
	out := []convOut{}
	for _, p := range plans {
		out = append(out, toConvOut(p))
	}
	writeJSON(w, map[string]any{"root": root, "folders": out, "errors": errs})
}

// POST /api/convert {root} : root 아래 예전 구조 폴더를 모두 새 구조로
func (s *Server) apiConvert(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Root string `json:"root"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, 400, "잘못된 요청")
		return
	}
	root, ok := validRoot(req.Root)
	if !ok {
		writeErr(w, 400, "폴더를 찾을 수 없어요")
		return
	}
	atomic.AddInt32(&s.busy, 1)
	defer atomic.AddInt32(&s.busy, -1)
	s.opMu.Lock()
	defer s.opMu.Unlock()
	plans, errs := s.legacyPlans(root)
	done := []convOut{}
	for _, p := range plans {
		if err := s.runConvert(p); err != nil {
			errs = append(errs, fmt.Sprintf("%s: %v", p.Name, err))
			continue
		}
		done = append(done, toConvOut(p))
	}
	writeJSON(w, map[string]any{"ok": len(errs) == 0, "converted": done, "errors": errs})
}

// POST /api/convert/undo {folders} : 방금 바꾼 폴더를 예전 구조로 (마지막 기록이 '바꾸기'인 폴더만)
func (s *Server) apiConvertUndo(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Folders []string `json:"folders"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, 400, "잘못된 요청")
		return
	}
	atomic.AddInt32(&s.busy, 1)
	defer atomic.AddInt32(&s.busy, -1)
	s.opMu.Lock()
	defer s.opMu.Unlock()
	n := 0
	var errs []string
	for _, f := range req.Folders {
		f, ok := validRoot(f)
		if !ok {
			errs = append(errs, "폴더를 찾을 수 없어요: "+filepath.Base(f))
			continue
		}
		if s.layoutOf(f).LastKind != "convert" {
			errs = append(errs, filepath.Base(f)+": 그 뒤에 저장한 기록이 있어서 건너뛰었어요 (저장 창의 '마지막 저장 되돌리기'로 하나씩 되돌릴 수 있어요)")
			continue
		}
		_, e, err := s.doRestore(f)
		if err != nil {
			errs = append(errs, fmt.Sprintf("%s: %v", filepath.Base(f), err))
			continue
		}
		errs = append(errs, e...)
		n++
	}
	writeJSON(w, map[string]any{"ok": len(errs) == 0, "restored": n, "errors": errs})
}
