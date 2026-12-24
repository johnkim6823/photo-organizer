package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"
)

func callAPI(t *testing.T, h http.HandlerFunc, method, u string, body any) map[string]any {
	t.Helper()
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	w := httptest.NewRecorder()
	h(w, httptest.NewRequest(method, u, rd))
	if w.Code != 200 {
		t.Fatalf("%s %s: %d %s", method, u, w.Code, w.Body.String())
	}
	var out map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &out)
	return out
}

func mustRead(t *testing.T, p string) []byte {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func mv(t *testing.T, from, to string) {
	t.Helper()
	os.MkdirAll(filepath.Dir(to), 0o755)
	if err := os.Rename(from, to); err != nil {
		t.Fatal(err)
	}
}

// 예전 버전이 저장한 상태를 그대로 만듦: 고른 사진은 폴더 바로 아래 번호, 나머지는 '미선택 사진',
// 보정한 사진의 원본은 '보정 전 원본', 기록에는 Kind·Dirs가 없음
func makeLegacyFolder(t *testing.T, root string) (f string, orig []string, content map[string][]byte) {
	t.Helper()
	f, orig = makeFolder(t, root, 6)
	content = map[string][]byte{}
	for _, p := range orig {
		content[filepath.Base(p)] = mustRead(t, p)
	}
	un, bk := filepath.Join(f, "미선택 사진"), filepath.Join(f, "보정 전 원본")
	moves := []MoveRec{
		{orig[2], filepath.Join(f, "001_IMG_103.JPG")}, {orig[0], filepath.Join(f, "002_IMG_101.JPG")}, {orig[4], filepath.Join(f, "003_IMG_105.JPG")},
		{orig[1], filepath.Join(un, "002_IMG_102.JPG")}, {orig[3], filepath.Join(un, "004_IMG_104.JPG")}, {orig[5], filepath.Join(un, "006_IMG_106.JPG")},
	}
	tmp := map[string]string{}
	for i, m := range moves { // 이름이 겹치므로 임시 이름을 거쳐서
		tmp[m.From] = filepath.Join(f, ".t"+pad3(i))
		mv(t, m.From, tmp[m.From])
	}
	for _, m := range moves {
		mv(t, tmp[m.From], m.To)
	}
	// 002_IMG_101 은 보정됨: 원본은 '보정 전 원본'으로
	final := filepath.Join(f, "002_IMG_101.JPG")
	mv(t, final, filepath.Join(bk, "IMG_101.JPG"))
	os.WriteFile(final, encodeJPEG(40, 30), 0o644)
	old := SaveLog{App: appID, Version: 2, Time: "2026-12-01T10:00:00+09:00", Folder: f, Moves: moves,
		Edits:       []EditRec{{Path: final, Backup: filepath.Join(bk, "IMG_101.JPG"), Key: orig[0]}},
		CreatedDirs: []string{un, bk}, Done: true}
	if err := writeLogs(filepath.Join(f, logName), []SaveLog{old}); err != nil {
		t.Fatal(err)
	}
	return f, orig, content
}

var legacyListing = []string{"001_IMG_103.JPG", "002_IMG_101.JPG", "003_IMG_105.JPG", logName,
	"미선택 사진/002_IMG_102.JPG", "미선택 사진/004_IMG_104.JPG", "미선택 사진/006_IMG_106.JPG", "보정 전 원본/IMG_101.JPG"}

func same(t *testing.T, what string, got, want []string) {
	t.Helper()
	g, w := append([]string{}, got...), append([]string{}, want...)
	sort.Strings(g)
	sort.Strings(w)
	if strings.Join(g, "|") != strings.Join(w, "|") {
		t.Fatalf("%s:\n got %v\nwant %v", what, g, w)
	}
}

func TestLegacyConvertAndUndo(t *testing.T) {
	s, root := newTestServer(t)
	f, orig, content := makeLegacyFolder(t, root)
	same(t, "legacy setup", listRel(t, f), legacyListing)

	lay := s.layoutOf(f)
	if !lay.Legacy || lay.New || !lay.Processed || lay.LastKind != "save" {
		t.Fatalf("legacy not detected: %+v", lay)
	}
	if fi := s.folderInfo(f, false); fi.Count != 3 || fi.Unselected != 3 || !fi.Legacy {
		t.Fatalf("folderInfo %+v", fi)
	}
	// 정리 안 한 폴더(이름에 번호가 있어도)는 예전 구조로 보지 않음
	plain, _ := makeFolderNamed(t, root, "02 안 한 폴더", 3)
	if l := s.layoutOf(plain); l.Legacy || l.Processed {
		t.Fatalf("unprocessed folder flagged: %+v", l)
	}

	// 보정 대기 중인 사진과 임시로 고른 순서도 따라가야 함
	pend := filepath.Join(f, "003_IMG_105.JPG")
	if _, err := s.edits.Put(pend, encodeJPEG(20, 20)); err != nil {
		t.Fatal(err)
	}
	s.drafts[normKey(f)] = []string{pend, filepath.Join(f, "001_IMG_103.JPG")}

	r := callAPI(t, s.apiLegacy, "GET", "/api/legacy?root="+url.QueryEscape(root), nil)
	fl := r["folders"].([]any)
	if len(fl) != 1 {
		t.Fatalf("legacy list %v", r)
	}
	if x := fl[0].(map[string]any); x["selected"].(float64) != 3 || x["backups"].(float64) != 1 || x["oldBk"] != "보정 전 원본" {
		t.Fatalf("legacy counts %v", x)
	}

	r = callAPI(t, s.apiConvert, "POST", "/api/convert", map[string]any{"root": root})
	if r["ok"] != true || len(r["converted"].([]any)) != 1 {
		t.Fatalf("convert %v", r)
	}
	same(t, "after convert", listRel(t, f), []string{"선택된 사진/001_IMG_103.JPG", "선택된 사진/002_IMG_101.JPG", "선택된 사진/003_IMG_105.JPG", logName,
		"미선택 사진/002_IMG_102.JPG", "미선택 사진/004_IMG_104.JPG", "미선택 사진/006_IMG_106.JPG", "원본/IMG_101.JPG"})
	if dirExists(filepath.Join(f, "보정 전 원본")) {
		t.Error("old backup dir left")
	}
	lay = s.layoutOf(f)
	if lay.Legacy || !lay.New || lay.LastKind != "convert" {
		t.Fatalf("after convert layout %+v", lay)
	}
	newPend := filepath.Join(f, "선택된 사진", "003_IMG_105.JPG")
	if _, ok := s.edits.Get(newPend); !ok {
		t.Error("pending edit did not follow")
	}
	if d := s.drafts[normKey(f)]; len(d) != 2 || d[0] != newPend {
		t.Errorf("draft not rebased: %v", d)
	}
	// 폴더 내용: 선택된 사진 = 고른 사진
	r = callAPI(t, s.apiFolder, "GET", "/api/folder?path="+url.QueryEscape(f), nil)
	nSel, nSub := 0, 0
	for _, it := range r["items"].([]any) {
		m := it.(map[string]any)
		if m["inSel"] == true {
			nSel++
		}
		if m["inSub"] == true {
			nSub++
		}
	}
	if nSel != 3 || nSub != 3 || r["processed"] != true || r["lastKind"] != "convert" {
		t.Fatalf("folder api: sel %d sub %d %v", nSel, nSub, r["lastKind"])
	}
	// 두 번째 바꾸기는 할 것이 없음
	if r = callAPI(t, s.apiLegacy, "GET", "/api/legacy?root="+url.QueryEscape(root), nil); len(r["folders"].([]any)) != 0 {
		t.Fatalf("still legacy: %v", r)
	}

	// 바꾸기 되돌리기 → 예전 구조 그대로
	r = callAPI(t, s.apiConvertUndo, "POST", "/api/convert/undo", map[string]any{"folders": []string{f}})
	if r["ok"] != true || r["restored"].(float64) != 1 {
		t.Fatalf("undo convert %v", r)
	}
	same(t, "after undo convert", listRel(t, f), legacyListing)
	if _, ok := s.edits.Get(pend); !ok {
		t.Error("pending edit did not come back")
	}
	if d := s.drafts[normKey(f)]; d[0] != pend {
		t.Errorf("draft not restored: %v", d)
	}
	// 그 전(예전 버전) 저장도 되돌릴 수 있어야 함 → 처음 상태
	if _, errs, err := s.doRestore(f); err != nil || len(errs) > 0 {
		t.Fatal(err, errs)
	}
	var want []string
	for _, p := range orig {
		want = append(want, filepath.Base(p))
	}
	same(t, "after undoing old save", listRel(t, f), want)
	for _, p := range orig {
		if !bytes.Equal(mustRead(t, p), content[filepath.Base(p)]) {
			t.Errorf("%s content changed", filepath.Base(p))
		}
	}
	if _, ok := s.edits.Get(orig[0]); !ok {
		t.Error("old edit not back to pending")
	}
}

func makeFolderNamed(t *testing.T, root, name string, n int) (string, []string) {
	t.Helper()
	sub := filepath.Join(root, ".mk")
	f, p := makeFolder(t, sub, n)
	dst := filepath.Join(root, name)
	if err := os.Rename(f, dst); err != nil {
		t.Fatal(err)
	}
	os.RemoveAll(sub)
	for i := range p {
		p[i] = filepath.Join(dst, filepath.Base(p[i]))
	}
	return dst, p
}

func TestConvertUndoSkipsAfterLaterSave(t *testing.T) {
	s, root := newTestServer(t)
	f, _, _ := makeLegacyFolder(t, root)
	callAPI(t, s.apiConvert, "POST", "/api/convert", map[string]any{"root": root})
	sd := filepath.Join(f, "선택된 사진")
	if _, err := s.doSave(saveReq{Folder: f, Selected: []string{filepath.Join(sd, "003_IMG_105.JPG")},
		Unselected: []string{filepath.Join(sd, "001_IMG_103.JPG"), filepath.Join(sd, "002_IMG_101.JPG"),
			filepath.Join(f, "미선택 사진", "002_IMG_102.JPG"), filepath.Join(f, "미선택 사진", "004_IMG_104.JPG"), filepath.Join(f, "미선택 사진", "006_IMG_106.JPG")}}); err != nil {
		t.Fatal(err)
	}
	before := listRel(t, f)
	r := callAPI(t, s.apiConvertUndo, "POST", "/api/convert/undo", map[string]any{"folders": []string{f}})
	if r["ok"] == true || r["restored"].(float64) != 0 {
		t.Fatalf("undo should skip: %v", r)
	}
	same(t, "unchanged", listRel(t, f), before)
	// 저장 되돌리기 → 바꾸기 되돌리기 순서로는 됨
	if _, errs, err := s.doRestore(f); err != nil || len(errs) > 0 {
		t.Fatal(err, errs)
	}
	if r = callAPI(t, s.apiConvertUndo, "POST", "/api/convert/undo", map[string]any{"folders": []string{f}}); r["ok"] != true {
		t.Fatalf("undo convert after undo save: %v", r)
	}
	same(t, "legacy again", listRel(t, f), legacyListing)
}

// 예전 구조 폴더를 바꾸지 않고 그대로 저장해도 새 구조로 정리되고, 되돌리면 예전 구조로
func TestSaveLegacyFolderMigrates(t *testing.T) {
	s, root := newTestServer(t)
	f, _, _ := makeLegacyFolder(t, root)
	sel := []string{filepath.Join(f, "001_IMG_103.JPG"), filepath.Join(f, "002_IMG_101.JPG"), filepath.Join(f, "003_IMG_105.JPG")}
	unsel := []string{filepath.Join(f, "미선택 사진", "002_IMG_102.JPG"), filepath.Join(f, "미선택 사진", "004_IMG_104.JPG"), filepath.Join(f, "미선택 사진", "006_IMG_106.JPG")}
	res, err := s.doSave(saveReq{Folder: f, Selected: sel, Unselected: unsel, DryRun: true})
	if err != nil {
		t.Fatal(err)
	}
	if res["renamed"].(int) != 3 || res["origMoved"].(int) != 1 || res["moved"].(int) != 0 {
		t.Fatalf("dry run %v", res)
	}
	if _, err := s.doSave(saveReq{Folder: f, Selected: sel, Unselected: unsel}); err != nil {
		t.Fatal(err)
	}
	same(t, "after save", listRel(t, f), []string{"선택된 사진/001_IMG_103.JPG", "선택된 사진/002_IMG_101.JPG", "선택된 사진/003_IMG_105.JPG", logName,
		"미선택 사진/002_IMG_102.JPG", "미선택 사진/004_IMG_104.JPG", "미선택 사진/006_IMG_106.JPG", "원본/IMG_101.JPG"})
	if l := s.layoutOf(f); l.Legacy || !l.New {
		t.Fatalf("layout %+v", l)
	}
	if _, errs, err := s.doRestore(f); err != nil || len(errs) > 0 {
		t.Fatal(err, errs)
	}
	same(t, "after undo", listRel(t, f), legacyListing)
}

// 저장 창에서 폴더 이름을 바꿔 다시 저장 → 파일이 새 이름 폴더로, 빈 예전 폴더는 지움. 설정이 바뀌어도 그 폴더는 기록의 이름으로 알아봄
func TestResaveWithRenamedDirs(t *testing.T) {
	s, root := newTestServer(t)
	f, p := makeFolder(t, root, 4)
	if _, err := s.edits.Put(p[1], encodeJPEG(30, 20)); err != nil {
		t.Fatal(err)
	}
	if _, err := s.doSave(saveReq{Folder: f, Selected: []string{p[1], p[0]}, Unselected: []string{p[2], p[3]}}); err != nil {
		t.Fatal(err)
	}
	first := listRel(t, f)
	sd, ud := filepath.Join(f, "선택된 사진"), filepath.Join(f, "미선택 사진")
	sel := []string{filepath.Join(sd, "001_IMG_102.JPG"), filepath.Join(sd, "002_IMG_101.JPG")}
	unsel := []string{filepath.Join(ud, "003_IMG_103.JPG"), filepath.Join(ud, "004_IMG_104.JPG")}
	if _, err := s.doSave(saveReq{Folder: f, Selected: sel, Unselected: unsel, SelectedDir: "인스타그램 게시용", UnselectedDir: "안 고른 사진", BackupDir: "원본 사진"}); err != nil {
		t.Fatal(err)
	}
	same(t, "renamed", listRel(t, f), []string{"인스타그램 게시용/001_IMG_102.JPG", "인스타그램 게시용/002_IMG_101.JPG", logName,
		"안 고른 사진/003_IMG_103.JPG", "안 고른 사진/004_IMG_104.JPG", "원본 사진/IMG_102.JPG"})
	// 설정을 기본 이름으로 되돌려도 이 폴더는 기록대로
	s.settings.SelectedDir, s.settings.UnselectedDir, s.settings.BackupDir = defSelDir, defUnselDir, defBkDir
	if l := s.layoutOf(f); l.Sel != "인스타그램 게시용" || l.Und != "안 고른 사진" || l.Bk != "원본 사진" || !l.New || l.Legacy {
		t.Fatalf("layout from log %+v", l)
	}
	if fi := s.folderInfo(f, false); fi.Count != 2 || fi.Unselected != 2 {
		t.Fatalf("folderInfo %+v", fi)
	}
	// 다시 이름 바꾼 상태의 설정으로 두고 되돌리면 설정도 그 전 이름으로
	s.settings.SelectedDir, s.settings.UnselectedDir, s.settings.BackupDir = "인스타그램 게시용", "안 고른 사진", "원본 사진"
	if _, errs, err := s.doRestore(f); err != nil || len(errs) > 0 {
		t.Fatal(err, errs)
	}
	same(t, "undo rename", listRel(t, f), first)
	if s.settings.SelectedDir != defSelDir || s.settings.UnselectedDir != defUnselDir || s.settings.BackupDir != defBkDir {
		t.Errorf("settings not reverted: %+v", s.settings)
	}
}

// 새 구조로 정리한 뒤 폴더에 새 사진을 넣으면: 고른 사진은 그대로, 새 사진은 '아직 안 고른 사진'
func TestNewPhotosAfterSave(t *testing.T) {
	s, root := newTestServer(t)
	f, p := makeFolder(t, root, 3)
	if _, err := s.doSave(saveReq{Folder: f, Selected: []string{p[0]}, Unselected: []string{p[1], p[2]}}); err != nil {
		t.Fatal(err)
	}
	os.WriteFile(filepath.Join(f, "IMG_900.JPG"), mustRead(t, sample), 0o644)
	if fi := s.folderInfo(f, false); fi.Count != 2 || fi.Unselected != 2 || fi.Legacy || !fi.Processed {
		t.Fatalf("folderInfo %+v", fi)
	}
	r := callAPI(t, s.apiFolder, "GET", "/api/folder?path="+url.QueryEscape(f), nil)
	for _, it := range r["items"].([]any) {
		m := it.(map[string]any)
		want := strings.Contains(m["path"].(string), "선택된 사진")
		if m["inSel"] != want {
			t.Errorf("%v inSel=%v", m["name"], m["inSel"])
		}
	}
	// 폴더 목록에 '선택된 사진' 같은 정리용 폴더가 따로 나오면 안 됨 (연 폴더가 사진 폴더 자체일 때도)
	s.root = f
	r = callAPI(t, s.apiScan, "GET", "/api/scan?root="+url.QueryEscape(f), nil)
	if fl := r["folders"].([]any); len(fl) != 1 {
		t.Fatalf("scan of photo folder lists %d folders: %v", len(fl), fl)
	}
}

func TestSettingsMigration(t *testing.T) {
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, "settings.json"), []byte(`{"unselectedDir":"미선택 사진","backupDir":"보정 전 원본","recent":["/x"]}`), 0o644)
	s := newServer(dir)
	if s.settings.SelectedDir != defSelDir || s.settings.BackupDir != defBkDir || s.settings.UnselectedDir != defUnselDir || s.settings.Layout != 2 || len(s.settings.Recent) != 1 {
		t.Fatalf("migrated %+v", s.settings)
	}
	// 직접 정한 이름은 그대로
	dir2 := t.TempDir()
	os.WriteFile(filepath.Join(dir2, "settings.json"), []byte(`{"unselectedDir":"버린 사진","backupDir":"원래 사진","layout":2}`), 0o644)
	if s2 := newServer(dir2); s2.settings.BackupDir != "원래 사진" || s2.settings.UnselectedDir != "버린 사진" || s2.settings.SelectedDir != defSelDir {
		t.Fatalf("custom kept %+v", s2.settings)
	}
}

func TestSaveRejectsSameDirNames(t *testing.T) {
	s, root := newTestServer(t)
	f, p := makeFolder(t, root, 2)
	if _, err := s.doSave(saveReq{Folder: f, Selected: []string{p[0]}, Unselected: []string{p[1]}, SelectedDir: "A", UnselectedDir: "a"}); err == nil {
		t.Error("same names accepted")
	}
	if got := listRel(t, f); len(got) != 2 {
		t.Errorf("files changed: %v", got)
	}
}

// 실제 D:\건담 사진 의 예전 방식 폴더 3개 (파일 이름·하위 폴더·저장 기록 그대로, 내용만 작은 가짜)
func TestRealLegacyFolders(t *testing.T) {
	b, err := os.ReadFile("testdata/real/layout.json")
	if err != nil {
		t.Skip("fixture missing")
	}
	var spec map[string][]string
	if err := json.Unmarshal(b, &spec); err != nil {
		t.Fatal(err)
	}
	s, root := newTestServer(t)
	content := func(p string) string { b, _ := os.ReadFile(p); return string(b) }
	for name, files := range spec {
		f := filepath.Join(root, name)
		for _, rel := range files {
			p := filepath.Join(f, filepath.FromSlash(rel))
			os.MkdirAll(filepath.Dir(p), 0o755)
			os.WriteFile(p, []byte(name+"|"+rel), 0o644)
		}
		lb, err := os.ReadFile(filepath.Join("testdata/real", name+".log.json"))
		if err != nil {
			t.Fatal(err)
		}
		os.WriteFile(filepath.Join(f, logName), lb, 0o644)
	}
	r := callAPI(t, s.apiLegacy, "GET", "/api/legacy?root="+url.QueryEscape(root), nil)
	got := map[string][3]float64{}
	for _, x := range r["folders"].([]any) {
		m := x.(map[string]any)
		got[m["name"].(string)] = [3]float64{m["selected"].(float64), m["backups"].(float64), m["kept"].(float64)}
	}
	want := map[string][3]float64{"01 자쿠2 샤아전용기": {14, 6, 0}, "02 RX-78 건담": {8, 8, 1}, "03 사자비 메탈릭 코팅": {14, 13, 0}}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("%s: got %v want %v (선택·원본·그대로)", k, got[k], v)
		}
	}
	// 02: 저장한 뒤에 넣은 016_IMG_5864 는 고른 사진이 아님
	f2 := filepath.Join(root, "02 RX-78 건담")
	fr := callAPI(t, s.apiFolder, "GET", "/api/folder?path="+url.QueryEscape(f2), nil)
	for _, it := range fr["items"].([]any) {
		m := it.(map[string]any)
		if (m["name"] == "016_IMG_5864.JPEG") == (m["inSel"] == true) && !(m["inSub"] == true) {
			t.Errorf("02 %v inSel=%v", m["name"], m["inSel"])
		}
	}
	before := map[string][]string{}
	for name := range spec {
		before[name] = listRel(t, filepath.Join(root, name))
	}

	if r = callAPI(t, s.apiConvert, "POST", "/api/convert", map[string]any{"root": root}); r["ok"] != true {
		t.Fatalf("convert %v", r)
	}
	for name, files := range spec {
		f := filepath.Join(root, name)
		var exp []string
		newOf := map[string]string{}
		for _, rel := range files {
			switch {
			case strings.HasPrefix(rel, "보정 전 원본/"):
				newOf[rel] = "원본/" + strings.TrimPrefix(rel, "보정 전 원본/")
			case strings.Contains(rel, "/") || rel == "016_IMG_5864.JPEG":
				newOf[rel] = rel
			default:
				newOf[rel] = "선택된 사진/" + rel
			}
			exp = append(exp, newOf[rel])
		}
		exp = append(exp, logName)
		same(t, name+" converted", listRel(t, f), exp)
		for rel, nr := range newOf { // 내용이 이름을 따라감
			if c := content(filepath.Join(f, filepath.FromSlash(nr))); c != name+"|"+rel {
				t.Errorf("%s: %s has %q", name, nr, c)
			}
		}
		if s.layoutOf(f).Legacy {
			t.Errorf("%s still legacy", name)
		}
	}
	// 바꾸기 되돌리기 → 그대로
	var folders []string
	for name := range spec {
		folders = append(folders, filepath.Join(root, name))
	}
	if r = callAPI(t, s.apiConvertUndo, "POST", "/api/convert/undo", map[string]any{"folders": folders}); r["ok"] != true {
		t.Fatalf("undo %v", r)
	}
	for name := range spec {
		same(t, name+" after undo", listRel(t, filepath.Join(root, name)), before[name])
	}
	// 예전 버전의 실제 저장 기록도 되돌릴 수 있어야 함 (C:/D: 경로·윈도우 구분자 그대로) → 저장하기 전 이름으로
	for name := range spec {
		f := filepath.Join(root, name)
		h := readLogs(filepath.Join(f, logName))
		if len(h) != 1 {
			t.Fatalf("%s history %d", name, len(h))
		}
		lg := h[0]
		re := func(p string) string { return rebasePath(p, lg.Folder, f) }
		cur := map[string]string{} // 지금 경로 → 내용
		for _, rel := range before[name] {
			cur[filepath.Join(f, filepath.FromSlash(rel))] = content(filepath.Join(f, filepath.FromSlash(rel)))
		}
		edited := map[string]string{}
		for _, e := range lg.Edits {
			edited[re(e.Path)] = cur[re(e.Backup)]
		}
		expect := map[string]string{} // 되돌린 뒤 경로 → 내용
		movedFrom := map[string]bool{}
		for _, m := range lg.Moves {
			c := cur[re(m.To)]
			if e, ok := edited[re(m.To)]; ok {
				c = e
			}
			expect[re(m.From)] = c
			movedFrom[re(m.To)] = true
		}
		for p, c := range cur {
			if movedFrom[p] || strings.Contains(p, "보정 전 원본") || strings.HasSuffix(p, logName) {
				continue
			}
			if e, ok := edited[p]; ok {
				c = e
			}
			expect[p] = c
		}
		if _, errs, err := s.doRestore(f); err != nil || len(errs) > 0 {
			t.Fatal(name, err, errs)
		}
		var gotRel, expRel []string
		for p, c := range expect {
			r, _ := filepath.Rel(f, p)
			r = filepath.ToSlash(r)
			expRel = append(expRel, r)
			if content(p) != c {
				t.Errorf("%s: %s has %q want %q", name, r, content(p), c)
			}
		}
		gotRel = listRel(t, f)
		same(t, name+" pre-save state", gotRel, expRel)
		for _, d := range []string{"미선택 사진", "보정 전 원본", "선택된 사진", "원본"} {
			if dirExists(filepath.Join(f, d)) {
				t.Errorf("%s: %s left", name, d)
			}
		}
	}
}

func TestLegacySelRun(t *testing.T) {
	f := t.TempDir()
	for _, n := range []string{"001_A.JPG", "002_B.JPG", "002_C.JPG", "003_D.JPG", "005_E.JPG", "IMG_9.JPG"} {
		os.WriteFile(filepath.Join(f, n), []byte(n), 0o644)
	}
	lg := &SaveLog{Folder: f, Moves: []MoveRec{{From: filepath.Join(f, "009_A.JPG"), To: filepath.Join(f, "001_A.JPG")}, {From: filepath.Join(f, "007_B.JPG"), To: filepath.Join(f, "002_B.JPG")},
		{From: filepath.Join(f, "004_X.JPG"), To: filepath.Join(f, "미선택 사진", "002_C.JPG")}}}
	got := legacySel(f, lg)
	if len(got) != 3 || !got["001_A.JPG"] || !got["002_B.JPG"] || !got["003_D.JPG"] {
		t.Errorf("with log: %v", got)
	}
	if got := legacySel(f, nil); len(got) != 1 || !got["001_A.JPG"] {
		t.Errorf("without log: %v", got)
	}
	// 윈도우 경로로 남은 기록 (다른 드라이브에서 저장 후 옮김)도 이름으로 맞춤
	lw := &SaveLog{Folder: `D:\건담 사진\01`, Moves: []MoveRec{{From: `D:\건담 사진\01\007_B.JPG`, To: `D:\건담 사진\01\002_B.JPG`}}}
	if got := legacySel(f, lw); len(got) != 3 {
		t.Errorf("windows log: %v", got)
	}
}

func TestRemoveEmptyDirsJunk(t *testing.T) {
	d := t.TempDir()
	a, b, c := filepath.Join(d, "a"), filepath.Join(d, "b"), filepath.Join(d, "c")
	for _, x := range []string{a, b, c} {
		os.MkdirAll(x, 0o755)
	}
	os.WriteFile(filepath.Join(b, "Thumbs.db"), []byte("x"), 0o644)
	os.WriteFile(filepath.Join(c, "메모.txt"), []byte("x"), 0o644)
	got := removeEmptyDirs([]string{a, b, c, filepath.Join(d, "없음")})
	if len(got) != 2 || dirExists(a) || dirExists(b) || !dirExists(c) {
		t.Errorf("removed %v", got)
	}
}

// 모델 내려받기: 첫 주소가 실패하면 다음 주소, 해시가 다르면 거절
func TestModelDownloadFallback(t *testing.T) {
	data := []byte("가짜 모델 내용")
	good := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write(data) }))
	defer good.Close()
	bad := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { http.Error(w, "x", 500) }))
	defer bad.Close()
	sum := sha256.Sum256(data)
	dir := t.TempDir()
	m := newModelMgr(dir, modelSpec{File: "m.onnx", Size: int64(len(data)), SHA: hex.EncodeToString(sum[:]), URLs: []string{bad.URL, good.URL}})
	m.Start()
	for i := 0; i < 200 && m.State()["status"] != "ready" && m.State()["status"] != "error"; i++ {
		time.Sleep(10 * time.Millisecond)
	}
	if st := m.State(); st["status"] != "ready" {
		t.Fatalf("state %v", st)
	}
	wrong := newModelMgr(t.TempDir(), modelSpec{File: "w.onnx", Size: int64(len(data)), SHA: strings.Repeat("0", 64), URLs: []string{good.URL}})
	wrong.Start()
	for i := 0; i < 200 && wrong.State()["status"] == "downloading"; i++ {
		time.Sleep(10 * time.Millisecond)
	}
	if st := wrong.State(); st["status"] != "error" || fileExists(wrong.Path()) {
		t.Fatalf("bad hash accepted %v", st)
	}
	if _, ok := modelSpecs["lama"]; !ok || modelSpecs["lama"].Size != 208044816 {
		t.Error("lama spec")
	}
}

// 끌어다 놓은 폴더 찾기: 이름 + 안의 파일 이름으로 최근 폴더 근처에서 찾음, 시작 폴더 지정
func TestLocateDropped(t *testing.T) {
	s, root := newTestServer(t)
	a := filepath.Join(root, "사진들", "06 뉴 건담")
	b := filepath.Join(root, "다른곳", "06 뉴 건담") // 같은 이름, 다른 내용
	for _, d := range []string{a, b} {
		os.MkdirAll(filepath.Join(d, "미선택 사진"), 0o755)
	}
	for _, n := range []string{"001_IMG_1.JPEG", "002_IMG_2.JPEG", "003_IMG_3.JPEG"} {
		os.WriteFile(filepath.Join(a, n), []byte("x"), 0o644)
	}
	os.WriteFile(filepath.Join(b, "999_X.JPEG"), []byte("x"), 0o644)
	s.settings.Recent = []string{filepath.Join(root, "사진들")}
	r := callAPI(t, s.apiLocate, "POST", "/api/locate", map[string]any{"name": "06 뉴 건담", "files": []string{"001_IMG_1.JPEG", "002_IMG_2.JPEG", "003_IMG_3.JPEG"}, "dirs": []string{"미선택 사진"}})
	m := r["matches"].([]any)
	if len(m) != 1 || m[0] != a {
		t.Fatalf("matches %v", m)
	}
	r = callAPI(t, s.apiStartDir, "POST", "/api/startdir", map[string]any{"path": a})
	if s.settings.StartDir != a {
		t.Fatalf("start dir %v", r)
	}
	ir := callAPI(t, s.apiInit, "GET", "/api/init", nil)
	if ir["start"] != a {
		t.Errorf("init start %v", ir["start"])
	}
	callAPI(t, s.apiStartDir, "POST", "/api/startdir", map[string]any{"path": ""})
	if ir = callAPI(t, s.apiInit, "GET", "/api/init", nil); ir["start"] != filepath.Join(root, "사진들") {
		t.Errorf("fallback start %v", ir["start"])
	}
}

// 학습 기록 저장과 예전 보정 사진 쌍 찾기
func TestLearnStoreAndPairs(t *testing.T) {
	s, root := newTestServer(t)
	s.dataDir = t.TempDir()
	f := filepath.Join(root, "05 자쿠")
	for _, d := range []string{"선택된 사진", "원본", "미선택 사진"} {
		os.MkdirAll(filepath.Join(f, d), 0o755)
	}
	for _, n := range []string{"선택된 사진/001_IMG_1.JPG", "선택된 사진/002_IMG_2.JPG", "원본/IMG_1.JPG", "미선택 사진/IMG_3.JPG"} {
		os.WriteFile(filepath.Join(f, n), []byte("x"), 0o644)
	}
	s.root = root
	r := callAPI(t, s.apiLearnPairs, "GET", "/api/learn/pairs", nil)
	ps := r["pairs"].([]any)
	if len(ps) != 1 || ps[0].(map[string]any)["orig"] != filepath.Join(f, "원본", "IMG_1.JPG") || ps[0].(map[string]any)["edited"] != filepath.Join(f, "선택된 사진", "001_IMG_1.JPG") {
		t.Fatalf("pairs %v", ps)
	}
	callAPI(t, s.apiLearn, "POST", "/api/learn", map[string]any{"add": []any{map[string]any{"f": []float64{1, 2}, "y": 1, "src": "review"}, map[string]any{"f": []float64{3}, "y": 5}}, "past": []string{"a"}, "model": map[string]any{"w": []float64{1}}})
	g := callAPI(t, s.apiLearn, "GET", "/api/learn", nil)
	if len(g["samples"].([]any)) != 1 || len(g["past"].([]any)) != 1 || g["model"] == nil {
		t.Fatalf("store %v", g)
	}
	callAPI(t, s.apiLearn, "POST", "/api/learn", map[string]any{"reset": true})
	if g = callAPI(t, s.apiLearn, "GET", "/api/learn", nil); len(g["samples"].([]any)) != 0 {
		t.Fatalf("reset %v", g)
	}
}

// 제품판 업데이트: 새 버전 찾기, exe 바꾸기(이전 판 보관), 버전 비교
func TestUpdateSwap(t *testing.T) {
	if !newerVer("2.10.0", "2.9.0") || newerVer("2.9.0", "2.10.0") || newerVer("2.9.0", "2.9.0") {
		t.Fatal("version compare")
	}
	d := t.TempDir()
	upd := filepath.Join(d, "업데이트")
	os.MkdirAll(upd, 0o755)
	for _, n := range []string{"건프라사진정리_v2.9.0.exe", "건프라사진정리_v2.11.0.exe", "건프라사진정리_v2.10.3.exe", "메모.txt"} {
		os.WriteFile(filepath.Join(upd, n), []byte(n), 0o644)
	}
	u := findUpdate(upd, "2.10.0")
	if u == nil || u.Version != "2.11.0" {
		t.Fatalf("find %v", u)
	}
	if findUpdate(upd, "2.11.0") != nil {
		t.Fatal("no newer expected")
	}
	cur := filepath.Join(d, "건프라사진정리.exe")
	os.WriteFile(cur, []byte("old"), 0o644)
	if err := swapExe(cur, u.Path, filepath.Join(upd, "이전 버전"), "2.10.0"); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(cur); string(b) != "건프라사진정리_v2.11.0.exe" {
		t.Errorf("new exe %q", b)
	}
	if b, _ := os.ReadFile(filepath.Join(upd, "이전 버전", "건프라사진정리_v2.10.0.exe")); string(b) != "old" {
		t.Errorf("kept %q", b)
	}
	if fileExists(u.Path) {
		t.Error("update file should be moved")
	}
	if fileExists(cur + ".old") == false {
		t.Error(".old expected until cleanup")
	}
}
