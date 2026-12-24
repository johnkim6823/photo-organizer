package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

const logName = "_사진정리_기록.json"

var numPrefix = regexp.MustCompile(`^\d{1,4}_`)

// "014_IMG_5862.JPEG" -> "IMG_5862.JPEG"
func stripNum(name string) string {
	if loc := numPrefix.FindStringIndex(name); loc != nil && loc[1] < len(name) {
		rest := name[loc[1]:]
		if strings.TrimSuffix(rest, filepath.Ext(rest)) != "" {
			return rest
		}
	}
	return name
}

type MoveRec struct {
	From string `json:"from"`
	To   string `json:"to"`
}

type EditRec struct {
	Path   string `json:"path"`   // 보정본이 저장된 최종 경로
	Backup string `json:"backup"` // 원본을 옮겨 둔 경로
	Key    string `json:"key"`    // 저장 전 경로 (되돌릴 때 보정 대기 상태로 복귀)
}

type SaveLog struct {
	App         string    `json:"app"`
	Version     int       `json:"version"`
	Kind        string    `json:"kind,omitempty"` // "save" | "convert"(예전 구조 → 새 구조). 비어 있으면 예전 버전의 저장
	Time        string    `json:"time"`
	Folder      string    `json:"folder"`
	Dirs        *dirNames `json:"dirs,omitempty"`      // 이 기록 이후 폴더가 쓰는 폴더 이름
	PrevNames   *dirNames `json:"prevNames,omitempty"` // 저장하면서 설정의 폴더 이름이 바뀌었다면 바뀌기 전 이름 (되돌릴 때 설정도 되돌림)
	Moves       []MoveRec `json:"moves"`
	Edits       []EditRec `json:"edits"`
	CreatedDirs []string  `json:"createdDirs"`
	RemovedDirs []string  `json:"removedDirs,omitempty"` // 비어서 지운 예전 폴더 (되돌릴 때 다시 만듦)
	Done        bool      `json:"done"`
}

type saveReq struct {
	Folder        string   `json:"folder"`
	Selected      []string `json:"selected"`
	Unselected    []string `json:"unselected"`
	SelectedDir   string   `json:"selectedDir"`
	UnselectedDir string   `json:"unselectedDir"`
	BackupDir     string   `json:"backupDir"`
	DryRun        bool     `json:"dryRun"`
}

type planOp struct {
	From, To string
	tmp      string
	kind     string // "sel" | "unsel" | "orig"(예전 원본 폴더 → 원본)
}

func (s *Server) apiSave(w http.ResponseWriter, r *http.Request) {
	var req saveReq
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, 400, "잘못된 요청")
		return
	}
	atomic.AddInt32(&s.busy, 1)
	defer atomic.AddInt32(&s.busy, -1)
	s.opMu.Lock()
	defer s.opMu.Unlock()
	res, err := s.doSave(req)
	if err != nil {
		log.Printf("save error: %v", err)
		writeErr(w, 400, err.Error())
		return
	}
	writeJSON(w, res)
}

func (s *Server) doSave(req saveReq) (map[string]any, error) {
	folder := filepath.Clean(req.Folder)
	if !s.inRoot(folder) || !dirExists(folder) {
		return nil, errors.New("폴더 경로가 올바르지 않아요")
	}
	lay := s.layoutOf(folder)
	nm := lay.dirNames
	if n := cleanDirName(req.SelectedDir); n != "" {
		nm.Sel = n
	}
	if n := cleanDirName(req.UnselectedDir); n != "" {
		nm.Und = n
	}
	if n := cleanDirName(req.BackupDir); n != "" {
		nm.Bk = n
	}
	if err := checkNames(nm); err != nil {
		return nil, err
	}
	if len(req.Selected) == 0 {
		return nil, errors.New("게시할 사진을 한 장 이상 골라 주세요")
	}
	selDir := filepath.Join(folder, nm.Sel)
	unDir := filepath.Join(folder, nm.Und)
	bkDir := filepath.Join(folder, nm.Bk)

	// 입력 검증: 폴더 본체 또는 바로 아래 하위 폴더의 실제 파일이어야 함
	seen := map[string]bool{}
	check := func(p string) (string, error) {
		p = filepath.Clean(p)
		if !fileExists(p) {
			return "", fmt.Errorf("파일을 찾을 수 없어요: %s (폴더를 다시 불러와 주세요)", filepath.Base(p))
		}
		d := filepath.Dir(p)
		if !samePath(d, folder) && !samePath(filepath.Dir(d), folder) {
			return "", fmt.Errorf("이 폴더의 사진이 아니에요: %s", p)
		}
		k := normKey(p)
		if seen[k] {
			return "", fmt.Errorf("같은 사진이 두 번 들어 있어요: %s", filepath.Base(p))
		}
		seen[k] = true
		return p, nil
	}
	var sel, unsel []string
	for _, p := range req.Selected {
		q, err := check(p)
		if err != nil {
			return nil, err
		}
		sel = append(sel, q)
	}
	for _, p := range req.Unselected {
		q, err := check(p)
		if err != nil {
			return nil, err
		}
		unsel = append(unsel, q)
	}

	// 계획 세우기: 고른 사진 → 선택된 사진/001_…, 나머지 → 미선택 사진, 예전 원본 폴더 → 원본
	pad := len(strconv.Itoa(len(sel)))
	if pad < 3 {
		pad = 3
	}
	var ops []planOp
	finalOf := map[string]string{} // 원래 경로 -> 최종 경로
	for i, p := range sel {
		to := filepath.Join(selDir, fmt.Sprintf("%0*d_%s", pad, i+1, stripNum(filepath.Base(p))))
		finalOf[normKey(p)] = to
		if p != to {
			ops = append(ops, planOp{From: p, To: to, kind: "sel"})
		}
	}
	var unOps []planOp
	for _, p := range unsel {
		if samePath(filepath.Dir(p), unDir) {
			finalOf[normKey(p)] = p
			continue
		}
		unOps = append(unOps, planOp{From: p, To: filepath.Join(unDir, filepath.Base(p)), kind: "unsel"})
	}
	var bkOps []planOp
	oldBks := oldBackupDirs(folder, []string{oldBkDir, lay.Bk}, nm)
	for _, old := range oldBks {
		for _, e := range listImages(old) {
			if from := filepath.Join(old, e.Name()); !seen[normKey(from)] {
				bkOps = append(bkOps, planOp{From: from, To: filepath.Join(bkDir, e.Name()), kind: "orig"})
			}
		}
	}
	sources := map[string]bool{}
	for _, g := range [][]planOp{ops, unOps, bkOps} {
		for _, op := range g {
			sources[normKey(op.From)] = true
		}
	}
	targets := map[string]bool{}
	occupied := func(q string) bool {
		k := normKey(q)
		if targets[k] {
			return true
		}
		return fileExists(q) && !sources[k] || dirExists(q)
	}
	for _, op := range ops {
		k := normKey(op.To)
		if targets[k] {
			return nil, fmt.Errorf("같은 이름이 두 번 만들어져요: %s", filepath.Base(op.To))
		}
		if occupied(op.To) {
			return nil, fmt.Errorf("이미 같은 이름의 파일이 있어요: %s", filepath.Base(op.To))
		}
		targets[k] = true
	}
	for i := range unOps {
		unOps[i].To = uniquePath(unOps[i].To, occupied)
		targets[normKey(unOps[i].To)] = true
		finalOf[normKey(unOps[i].From)] = unOps[i].To
	}
	for i := range bkOps {
		bkOps[i].To = uniquePath(bkOps[i].To, occupied)
		targets[normKey(bkOps[i].To)] = true
	}
	ops = append(append(ops, unOps...), bkOps...)

	// 보정본 적용 대상
	type editJob struct{ key, final, file string }
	var editJobs []editJob
	for _, p := range append(append([]string{}, sel...), unsel...) {
		if e, ok := s.edits.Get(p); ok {
			editJobs = append(editJobs, editJob{key: p, final: finalOf[normKey(p)], file: e.File})
		}
	}

	var oldBkNames []string
	for _, d := range oldBks {
		oldBkNames = append(oldBkNames, filepath.Base(d))
	}
	summary := map[string]any{
		"renamed": countKind(ops, "sel"), "moved": len(unOps), "origMoved": len(bkOps), "edited": len(editJobs),
		"selected": len(sel), "unselected": len(unsel),
		"selectedDir": selDir, "unselectedDir": unDir, "backupDir": bkDir, "oldBackupDirs": oldBkNames,
	}
	if req.DryRun {
		var plan []map[string]string
		for _, op := range ops {
			plan = append(plan, map[string]string{"from": op.From, "to": op.To, "kind": op.kind})
		}
		summary["plan"] = plan
		return summary, nil
	}

	// 새로 만들 폴더 (2단계 전에 만들고, 실패하면 지움)
	var mkdirs []string
	if countKind(ops, "sel") > 0 && !dirExists(selDir) {
		mkdirs = append(mkdirs, selDir)
	}
	if len(unOps) > 0 && !dirExists(unDir) {
		mkdirs = append(mkdirs, unDir)
	}
	if len(bkOps) > 0 && !dirExists(bkDir) {
		mkdirs = append(mkdirs, bkDir)
	}

	// 실행 기록을 먼저 남김 (중간에 멈춰도 되돌릴 수 있게)
	logPath := filepath.Join(folder, logName)
	names := nm
	lg := SaveLog{App: appID, Version: 3, Kind: "save", Time: time.Now().Format(time.RFC3339), Folder: folder, Dirs: &names}
	if prev := s.defaultNames(); prev != nm {
		lg.PrevNames = &prev
	}
	for _, op := range ops {
		lg.Moves = append(lg.Moves, MoveRec{From: op.From, To: op.To})
	}
	lg.CreatedDirs = append(lg.CreatedDirs, mkdirs...)
	if len(editJobs) > 0 && len(bkOps) == 0 && !dirExists(bkDir) {
		lg.CreatedDirs = append(lg.CreatedDirs, bkDir)
	}
	hist := readLogs(logPath)
	if err := writeLogs(logPath, append(hist, lg)); err != nil {
		return nil, fmt.Errorf("기록 파일을 쓸 수 없어요: %v", err)
	}
	// 1·2단계: 임시 이름 → 최종 이름 (실패하면 모두 원래대로, 이번 기록만 빼고 이전 기록은 유지)
	if err := runOps(ops, mkdirs); err != nil {
		_ = writeLogs(logPath, hist)
		return nil, err
	}

	// 3단계: 보정본 저장 (원본은 원본 폴더로). 보관할 이름을 먼저 정해 두고 여러 장을 동시에 처리
	var editErrs []string
	if len(editJobs) > 0 {
		if err := os.MkdirAll(bkDir, 0o755); err != nil {
			log.Printf("mkdir %s: %v", bkDir, err) // 아래에서 사진마다 오류로 알려 줌
		}
	}
	taken := map[string]bool{}
	type editRes struct {
		rec EditRec
		err error
	}
	res := make([]editRes, len(editJobs))
	backups := make([]string, len(editJobs))
	for i, j := range editJobs {
		backups[i] = uniquePath(filepath.Join(bkDir, stripNum(filepath.Base(j.final))), func(q string) bool {
			_, e := os.Stat(q)
			return e == nil || taken[normKey(q)]
		})
		taken[normKey(backups[i])] = true
	}
	_ = eachFile(len(editJobs), func(i int) error {
		res[i].rec, res[i].err = applyEdit(editJobs[i].final, editJobs[i].file, backups[i])
		return nil
	})
	var applied []string
	for i, j := range editJobs {
		if err := res[i].err; err != nil {
			editErrs = append(editErrs, fmt.Sprintf("%s: %v", filepath.Base(j.final), err))
			s.edits.Rekey(j.key, j.final)
			continue
		}
		rec := res[i].rec
		rec.Key = j.key
		lg.Edits = append(lg.Edits, rec)
		applied = append(applied, j.key)
	}
	// 이름을 바꿔 저장했거나 예전 구조였다면, 비게 된 예전 폴더 정리
	var stale []string
	for _, n := range []string{lay.Sel, lay.Und, lay.Bk, oldBkDir} {
		if n != "" && !strings.EqualFold(n, nm.Sel) && !strings.EqualFold(n, nm.Und) && !strings.EqualFold(n, nm.Bk) {
			stale = append(stale, filepath.Join(folder, n))
		}
	}
	lg.RemovedDirs = removeEmptyDirs(stale)
	lg.Done = true
	_ = writeLogs(logPath, append(hist, lg))
	var changed []string
	for _, e := range lg.Edits {
		changed = append(changed, e.Path)
	}
	s.photos.moved(ops, changed)
	s.infos.moved(ops, changed)
	s.edits.Remove(applied...) // 기록까지 남긴 뒤에 보정 대기 파일을 지움

	s.mu.Lock()
	delete(s.drafts, normKey(folder))
	s.settings.SelectedDir, s.settings.UnselectedDir, s.settings.BackupDir = nm.Sel, nm.Und, nm.Bk
	s.mu.Unlock()
	s.saveDrafts()
	s.saveSettings()

	summary["editErrors"] = editErrs
	summary["edited"] = len(lg.Edits)
	return summary, nil
}

func countKind(ops []planOp, k string) int {
	n := 0
	for _, o := range ops {
		if o.kind == k {
			n++
		}
	}
	return n
}

// 저장할 때마다 기록을 쌓아서 여러 번 되돌릴 수 있게 함 (최근 30번)
const maxHistory = 30

type LogFile struct {
	App     string    `json:"app"`
	Version int       `json:"version"`
	History []SaveLog `json:"history"`
}

func readLogs(p string) []SaveLog {
	b, err := os.ReadFile(p)
	if err != nil {
		return nil
	}
	var lf LogFile
	if json.Unmarshal(b, &lf) == nil && lf.App == appID && lf.History != nil {
		return lf.History
	}
	var one SaveLog // 예전(한 번만 기록) 형식
	if json.Unmarshal(b, &one) == nil && one.App == appID && (len(one.Moves) > 0 || len(one.Edits) > 0) {
		return []SaveLog{one}
	}
	return nil
}

func writeLogs(p string, h []SaveLog) error {
	if len(h) == 0 {
		unhideFile(p)
		if err := os.Remove(p); err != nil && !os.IsNotExist(err) {
			return err
		}
		return nil
	}
	if len(h) > maxHistory {
		h = h[len(h)-maxHistory:]
	}
	b, err := json.MarshalIndent(LogFile{App: appID, Version: 3, History: h}, "", " ")
	if err != nil {
		return err
	}
	unhideFile(p)
	if err := os.WriteFile(p, b, 0o644); err != nil {
		return err
	}
	hideFile(p)
	return nil
}

// 보정본을 최종 경로에 쓰고 원본은 보관 폴더로 옮김. 메타데이터와 파일 날짜는 원본 그대로.
func applyEdit(final, editFile, backup string) (EditRec, error) {
	orig, err := os.ReadFile(final)
	if err != nil {
		return EditRec{}, err
	}
	times, terr := getFileTimes(final)
	edited, err := os.ReadFile(editFile)
	if err != nil {
		return EditRec{}, err
	}
	out := edited
	if isJPEGName(final) || (len(orig) > 2 && orig[0] == 0xFF && orig[1] == 0xD8) {
		if sp, err := spliceMeta(edited, orig); err == nil {
			out = sp
		} else {
			log.Printf("splice %s: %v", final, err)
		}
	}
	tmp := final + ".~gpt_edit.tmp"
	if err := os.WriteFile(tmp, out, 0o644); err != nil {
		return EditRec{}, err
	}
	if err := renameRetry(final, backup); err != nil {
		os.Remove(tmp)
		return EditRec{}, err
	}
	if err := renameRetry(tmp, final); err != nil {
		_ = renameRetry(backup, final)
		os.Remove(tmp)
		return EditRec{}, err
	}
	if terr == nil {
		if err := setFileTimes(final, times); err != nil {
			log.Printf("settimes %s: %v", final, err)
		}
	}
	return EditRec{Path: final, Backup: backup}, nil
}

/* ---------- 마지막 저장 되돌리기 ---------- */

func (s *Server) apiRestore(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Folder string `json:"folder"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || !s.inRoot(req.Folder) {
		writeErr(w, 400, "잘못된 요청")
		return
	}
	atomic.AddInt32(&s.busy, 1)
	defer atomic.AddInt32(&s.busy, -1)
	s.opMu.Lock()
	defer s.opMu.Unlock()
	n, errs, err := s.doRestore(filepath.Clean(req.Folder))
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	s.mu.Lock()
	st := s.settings
	s.mu.Unlock()
	writeJSON(w, map[string]any{"ok": len(errs) == 0, "restored": n, "errors": errs, "settings": st})
}

func (s *Server) doRestore(folder string) (int, []string, error) {
	logPath := filepath.Join(folder, logName)
	hist := readLogs(logPath)
	if len(hist) == 0 {
		return 0, nil, errors.New("되돌릴 저장 기록이 없어요")
	}
	lg := hist[len(hist)-1]
	// 저장한 뒤 폴더를 다른 곳(예: C: → D:)으로 옮겼다면 기록의 경로를 지금 위치로 바꿔서 되돌림
	if lg.Folder != "" && !samePath(lg.Folder, folder) {
		old := lg.Folder
		re := func(p string) string { return rebasePath(p, old, folder) }
		for i := range lg.Moves {
			lg.Moves[i].From, lg.Moves[i].To = re(lg.Moves[i].From), re(lg.Moves[i].To)
		}
		for i := range lg.Edits {
			lg.Edits[i].Path, lg.Edits[i].Backup, lg.Edits[i].Key = re(lg.Edits[i].Path), re(lg.Edits[i].Backup), re(lg.Edits[i].Key)
		}
		for i := range lg.CreatedDirs {
			lg.CreatedDirs[i] = re(lg.CreatedDirs[i])
		}
		for i := range lg.RemovedDirs {
			lg.RemovedDirs[i] = re(lg.RemovedDirs[i])
		}
		lg.Folder = folder
	}
	var errs []string
	// 1) 보정본 → 다시 '보정 대기' 상태로, 원본 복귀
	for i := len(lg.Edits) - 1; i >= 0; i-- {
		e := lg.Edits[i]
		if !fileExists(e.Backup) {
			errs = append(errs, "원본 보관 파일이 없어요: "+filepath.Base(e.Backup))
			continue
		}
		if data, err := os.ReadFile(e.Path); err == nil {
			if _, err := s.edits.Put(e.Key, data); err != nil {
				log.Printf("restore keep edit: %v", err)
			}
		}
		if err := os.Remove(e.Path); err != nil && !os.IsNotExist(err) {
			errs = append(errs, fmt.Sprintf("%s: %v", filepath.Base(e.Path), err))
			continue
		}
		if err := renameRetry(e.Backup, e.Path); err != nil {
			errs = append(errs, fmt.Sprintf("%s: %v", filepath.Base(e.Path), err))
		}
	}
	// 2) 이름/위치 되돌리기 (2단계). 저장하면서 비어서 지운 예전 폴더는 다시 만듦
	for _, d := range lg.RemovedDirs {
		_ = os.MkdirAll(d, 0o755)
	}
	tag := strconv.FormatInt(time.Now().UnixNano(), 36)
	type mv struct{ cur, tmp, back, to string }
	var list []mv
	for i, m := range lg.Moves {
		cur := m.To
		if !fileExists(cur) {
			// 1단계 도중 멈춘 경우: 임시 이름으로 남아 있을 수 있음
			matches, _ := filepath.Glob(filepath.Join(filepath.Dir(m.From), ".~gpt_*_"+strconv.Itoa(i)+".tmp"))
			if len(matches) == 1 {
				cur = matches[0]
			} else if fileExists(m.From) {
				continue
			} else {
				errs = append(errs, "파일을 찾을 수 없어요: "+filepath.Base(m.To))
				continue
			}
		}
		list = append(list, mv{cur: cur, tmp: filepath.Join(filepath.Dir(cur), fmt.Sprintf(".~gpt_r%s_%d.tmp", tag, i)), back: m.From, to: m.To})
	}
	moved := 0
	moveErr := make([]error, len(list))
	_ = eachFile(len(list), func(i int) error {
		moveErr[i] = renameRetry(list[i].cur, list[i].tmp)
		return nil
	})
	for i, err := range moveErr {
		if err != nil {
			errs = append(errs, fmt.Sprintf("%s: %v", filepath.Base(list[i].cur), err))
			list[i].tmp = ""
		}
	}
	pairs := map[string]string{} // 저장 후 경로 → 되돌린 경로 (보정 대기·고른 순서가 따라가게)
	backTaken := map[string]bool{}
	occupied := func(q string) bool { return backTaken[normKey(q)] || fileExists(q) }
	for i := range list {
		m := &list[i]
		if m.tmp == "" {
			continue
		}
		_ = os.MkdirAll(filepath.Dir(m.back), 0o755)
		if occupied(m.back) {
			alt := uniquePath(m.back, occupied)
			errs = append(errs, fmt.Sprintf("%s 이름이 이미 있어서 %s(으)로 되돌렸어요", filepath.Base(m.back), filepath.Base(alt)))
			m.back = alt
		}
		backTaken[normKey(m.back)] = true
	}
	_ = eachFile(len(list), func(i int) error {
		if list[i].tmp != "" {
			moveErr[i] = renameRetry(list[i].tmp, list[i].back)
		}
		return nil
	})
	for i, m := range list {
		if m.tmp == "" {
			continue
		}
		if err := moveErr[i]; err != nil {
			errs = append(errs, fmt.Sprintf("%s: %v", filepath.Base(m.back), err))
			continue
		}
		pairs[normKey(m.to)] = m.back
		moved++
	}
	for i := len(lg.CreatedDirs) - 1; i >= 0; i-- {
		_ = os.Remove(lg.CreatedDirs[i]) // 비어 있을 때만 지워짐
	}
	_ = writeLogs(logPath, hist[:len(hist)-1])
	s.photos.clear()
	s.infos.clear()
	s.followMoves(folder, pairs)
	// 그 저장에서 폴더 이름을 바꿨다면 설정도 그 전 이름으로 (그 뒤에 이름을 또 바꾸지 않았을 때만)
	if lg.PrevNames != nil && lg.Dirs != nil && s.defaultNames() == *lg.Dirs {
		s.mu.Lock()
		s.settings.SelectedDir, s.settings.UnselectedDir, s.settings.BackupDir = lg.PrevNames.Sel, lg.PrevNames.Und, lg.PrevNames.Bk
		s.mu.Unlock()
		s.saveSettings()
	}
	return moved, errs, nil
}

// oldRoot 아래 경로 p를 newRoot 아래 같은 위치로 (윈도우 경로 구분자·대소문자 모두 처리)
func rebasePath(p, oldRoot, newRoot string) string {
	norm := func(x string) string { return strings.ReplaceAll(x, "\\", "/") }
	np, no := norm(p), strings.TrimRight(norm(oldRoot), "/")
	if len(np) >= len(no) && strings.EqualFold(np[:len(no)], no) && (len(np) == len(no) || np[len(no)] == '/') {
		rel := strings.TrimLeft(np[len(no):], "/")
		if rel == "" {
			return newRoot
		}
		return filepath.Join(newRoot, filepath.FromSlash(rel))
	}
	return p
}
