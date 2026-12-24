package main

import (
	"bytes"
	"cmp"
	"encoding/json"
	"image"
	"image/color"
	"image/jpeg"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"
)

// 실제 아이폰 사진 (EXIF·GPS·방향 6). 다른 PC에서는 환경 변수 GPT_TEST_SAMPLE로 사진 경로를 알려 줌 (없으면 관련 시험은 건너뜀)
var sample = cmp.Or(os.Getenv("GPT_TEST_SAMPLE"), "/home/claude/samples/s7.JPG")

func newTestServer(t *testing.T) (*Server, string) {
	t.Helper()
	root := t.TempDir()
	s := newServer(filepath.Join(t.TempDir(), "data"))
	s.root = root
	return s, root
}

func makeFolder(t *testing.T, root string, n int) (string, []string) {
	t.Helper()
	orig, err := os.ReadFile(sample)
	if err != nil {
		t.Skip("sample missing")
	}
	f := filepath.Join(root, "01 테스트")
	os.MkdirAll(f, 0o755)
	var paths []string
	ts := time.Date(2024, 3, 5, 10, 20, 30, 0, time.Local)
	for i := 1; i <= n; i++ {
		p := filepath.Join(f, pad3(i)+"_IMG_"+pad3(100+i)+".JPG")
		os.WriteFile(p, append(append([]byte{}, orig...), byte(i)), 0o644) // 내용이 서로 다르게
		os.Chtimes(p, ts, ts)
		paths = append(paths, p)
	}
	return f, paths
}

func pad3(i int) string { s := itoa64(int64(i)); return strings.Repeat("0", 3-len(s)) + s }

func listRel(t *testing.T, dir string) []string {
	var out []string
	filepath.Walk(dir, func(p string, fi os.FileInfo, err error) error {
		if err == nil && !fi.IsDir() {
			r, _ := filepath.Rel(dir, p)
			r = filepath.ToSlash(r)
			out = append(out, r)
		}
		return nil
	})
	sort.Strings(out)
	return out
}

func TestStripNum(t *testing.T) {
	cases := map[string]string{
		"014_IMG_5862.JPEG": "IMG_5862.JPEG", "IMG_1.JPG": "IMG_1.JPG", "001_.jpg": "001_.jpg",
		"20240101_123456.jpg": "20240101_123456.jpg", "1_a.jpg": "a.jpg", "001_72DF5A7F-4C27.JPEG": "72DF5A7F-4C27.JPEG",
	}
	for in, want := range cases {
		if got := stripNum(in); got != want {
			t.Errorf("stripNum(%q)=%q want %q", in, got, want)
		}
	}
}

func TestCleanDirName(t *testing.T) {
	if cleanDirName(` ../a\b:c* `) != "..abc" && cleanDirName(` ../a\b:c* `) != "abc" {
		t.Errorf("got %q", cleanDirName(` ../a\b:c* `))
	}
	if strings.ContainsAny(cleanDirName(`x/y\z`), `/\`) {
		t.Error("separator left")
	}
}

func TestInRoot(t *testing.T) {
	s, root := newTestServer(t)
	if !s.inRoot(filepath.Join(root, "a", "b.jpg")) {
		t.Error("child rejected")
	}
	if s.inRoot(filepath.Join(root, "..", "etc", "passwd")) || s.inRoot("/etc/passwd") || s.inRoot("relative/x") {
		t.Error("outside accepted")
	}
	if s.inRoot(root + "x/evil.jpg") {
		t.Error("sibling with same prefix accepted")
	}
}

func TestSaveRestoreRoundTrip(t *testing.T) {
	s, root := newTestServer(t)
	f, p := makeFolder(t, root, 6)
	before := map[string]int64{}
	for _, x := range p {
		fi, _ := os.Stat(x)
		before[filepath.Base(x)] = fi.Size()
	}
	// 3번, 1번, 5번 순서로 고르기
	res, err := s.doSave(saveReq{Folder: f, Selected: []string{p[2], p[0], p[4]}, Unselected: []string{p[1], p[3], p[5]}})
	if err != nil {
		t.Fatal(err)
	}
	got := listRel(t, f)
	want := []string{"선택된 사진/001_IMG_103.JPG", "선택된 사진/002_IMG_101.JPG", "선택된 사진/003_IMG_105.JPG", logName,
		"미선택 사진/002_IMG_102.JPG", "미선택 사진/004_IMG_104.JPG", "미선택 사진/006_IMG_106.JPG"}
	sort.Strings(want)
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("after save:\n got %v\nwant %v", got, want)
	}
	if res["renamed"].(int) != 3 || res["moved"].(int) != 3 {
		t.Errorf("counts %v", res)
	}
	// 내용·수정시각 그대로
	sd := filepath.Join(f, "선택된 사진")
	fi, _ := os.Stat(filepath.Join(sd, "001_IMG_103.JPG"))
	if fi.Size() != before["003_IMG_103.JPG"] || fi.ModTime().Year() != 2024 {
		t.Error("content/mtime changed")
	}
	// 미선택에서 하나 다시 고르기 → 선택된 사진 폴더로 와야 함
	un := filepath.Join(f, "미선택 사진", "004_IMG_104.JPG")
	sel := []string{filepath.Join(sd, "001_IMG_103.JPG"), filepath.Join(sd, "002_IMG_101.JPG"), filepath.Join(sd, "003_IMG_105.JPG"), un}
	unsel := []string{filepath.Join(f, "미선택 사진", "002_IMG_102.JPG"), filepath.Join(f, "미선택 사진", "006_IMG_106.JPG")}
	if _, err := s.doSave(saveReq{Folder: f, Selected: sel, Unselected: unsel}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(sd, "004_IMG_104.JPG")); err != nil {
		t.Fatal("reselected file not in selected folder")
	}
	// 마지막 저장 되돌리기
	if _, errs, err := s.doRestore(f); err != nil || len(errs) > 0 {
		t.Fatal(err, errs)
	}
	got = listRel(t, f)
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("after restore:\n got %v\nwant %v", got, want)
	}
}

func TestSaveRejectsEmptyAndDuplicates(t *testing.T) {
	s, root := newTestServer(t)
	f, p := makeFolder(t, root, 3)
	if _, err := s.doSave(saveReq{Folder: f, Unselected: p}); err == nil {
		t.Error("empty selection accepted")
	}
	if _, err := s.doSave(saveReq{Folder: f, Selected: []string{p[0], p[0]}}); err == nil {
		t.Error("duplicate accepted")
	}
	if _, err := s.doSave(saveReq{Folder: f, Selected: []string{"/etc/passwd"}}); err == nil {
		t.Error("outside file accepted")
	}
	// 실패한 저장은 아무것도 바꾸지 않아야 함
	if got := listRel(t, f); len(got) != 3 {
		t.Errorf("files changed on failed save: %v", got)
	}
}

func TestUnselectedNameCollision(t *testing.T) {
	s, root := newTestServer(t)
	f, p := makeFolder(t, root, 2)
	un := filepath.Join(f, "미선택 사진")
	os.MkdirAll(un, 0o755)
	os.WriteFile(filepath.Join(un, filepath.Base(p[1])), []byte("다른 파일"), 0o644)
	if _, err := s.doSave(saveReq{Folder: f, Selected: []string{p[0]}, Unselected: []string{p[1], filepath.Join(un, filepath.Base(p[1]))}}); err != nil {
		t.Fatal(err)
	}
	got := listRel(t, un)
	if len(got) != 2 {
		t.Fatalf("collision lost a file: %v", got)
	}
}

func encodeJPEG(w, h int) []byte {
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for i := range img.Pix {
		img.Pix[i] = 128
	}
	img.Set(0, 0, color.RGBA{255, 0, 0, 255})
	var b bytes.Buffer
	jpeg.Encode(&b, img, &jpeg.Options{Quality: 90})
	return b.Bytes()
}

func TestEditApplyKeepsMetadataAndRestore(t *testing.T) {
	s, root := newTestServer(t)
	f, p := makeFolder(t, root, 2)
	origInfo, _ := readImageInfo(p[0])
	if _, err := s.edits.Put(p[0], encodeJPEG(300, 400)); err != nil {
		t.Fatal(err)
	}
	if _, err := s.doSave(saveReq{Folder: f, Selected: []string{p[0], p[1]}}); err != nil {
		t.Fatal(err)
	}
	final := filepath.Join(f, "선택된 사진", "001_IMG_101.JPG")
	info, err := readImageInfo(final)
	if err != nil {
		t.Fatal(err)
	}
	if info.Orient != 1 || info.W != 300 || info.H != 400 || info.Date == "" || info.Date != origInfo.Date {
		t.Errorf("edited meta wrong: %+v (orig %+v)", info, origInfo)
	}
	fi, _ := os.Stat(final)
	if fi.ModTime().Year() != 2024 {
		t.Error("edited file mtime not preserved")
	}
	if _, err := os.Stat(filepath.Join(f, "원본", "IMG_101.JPG")); err != nil {
		t.Error("backup missing")
	}
	if _, ok := s.edits.Get(p[0]); ok {
		t.Error("pending edit not cleared")
	}
	if _, errs, err := s.doRestore(f); err != nil || len(errs) > 0 {
		t.Fatal(err, errs)
	}
	if _, ok := s.edits.Get(p[0]); !ok {
		t.Error("edit not back to pending after restore")
	}
	b, _ := os.ReadFile(p[0])
	o, _ := os.ReadFile(sample)
	if len(b) != len(o)+1 {
		t.Error("original not restored")
	}
	for _, d := range []string{"원본", "선택된 사진"} {
		if _, err := os.Stat(filepath.Join(f, d)); err == nil {
			t.Errorf("empty %s dir left behind", d)
		}
	}
}

func TestSpliceDropsGPS(t *testing.T) {
	orig, err := os.ReadFile(sample)
	if err != nil {
		t.Skip()
	}
	out, err := spliceMeta(encodeJPEG(64, 48), orig, true)
	if err != nil {
		t.Fatal(err)
	}
	segs, _, _ := parseSegs(out)
	for _, sg := range segs {
		if sg.m == 0xE1 && bytes.HasPrefix(sg.data, []byte("Exif\x00\x00")) {
			r := newTiff(sg.data[6:])
			gps := -1
			r.entries(r.u32(4), func(tag, typ, cnt, e int) {
				if tag == 0x8825 {
					gps = r.u32(e + 8)
				}
			})
			if gps > 0 && r.u16(gps) != 0 {
				t.Error("GPS entries remain")
			}
		}
	}
	if _, err := jpeg.Decode(bytes.NewReader(out)); err != nil {
		t.Errorf("spliced jpeg not decodable: %v", err)
	}
}

func TestThumbnailOrientation(t *testing.T) {
	b, err := makeThumb(sample)
	if err != nil {
		t.Skip()
	}
	img, _ := jpeg.Decode(bytes.NewReader(b))
	if img.Bounds().Dx() >= img.Bounds().Dy() {
		t.Errorf("portrait photo thumbnail not rotated: %v", img.Bounds())
	}
}

func TestMultiLevelUndoAndLegacyLog(t *testing.T) {
	s, root := newTestServer(t)
	f, p := makeFolder(t, root, 3)
	orig := listRel(t, f)
	if _, err := s.doSave(saveReq{Folder: f, Selected: []string{p[2], p[0]}, Unselected: []string{p[1]}}); err != nil {
		t.Fatal(err)
	}
	cur := []string{filepath.Join(f, "선택된 사진", "001_IMG_103.JPG"), filepath.Join(f, "선택된 사진", "002_IMG_101.JPG")}
	if _, err := s.doSave(saveReq{Folder: f, Selected: []string{cur[1], cur[0]}, Unselected: []string{filepath.Join(f, "미선택 사진", "002_IMG_102.JPG")}}); err != nil {
		t.Fatal(err)
	}
	if n := len(readLogs(filepath.Join(f, logName))); n != 2 {
		t.Fatalf("history len %d", n)
	}
	for i := 0; i < 2; i++ {
		if _, errs, err := s.doRestore(f); err != nil || len(errs) > 0 {
			t.Fatal(i, err, errs)
		}
	}
	if got := listRel(t, f); strings.Join(got, "|") != strings.Join(orig, "|") {
		t.Fatalf("after 2 undos got %v want %v", got, orig)
	}
	if _, _, err := s.doRestore(f); err == nil {
		t.Error("third undo should fail")
	}
	// 예전 한 번짜리 기록 형식도 읽혀야 함
	old := SaveLog{App: appID, Version: 2, Folder: f, Moves: []MoveRec{{From: p[0], To: filepath.Join(f, "x.JPG")}}}
	b, _ := json.Marshal(old)
	os.WriteFile(filepath.Join(f, logName), b, 0o644)
	if h := readLogs(filepath.Join(f, logName)); len(h) != 1 || h[0].Moves[0].From != p[0] {
		t.Errorf("legacy log not read: %+v", h)
	}
}
