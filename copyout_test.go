package main

import (
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

func copyServer(t *testing.T) (s *Server, folder, to string, trash *[]string) {
	t.Helper()
	d := t.TempDir()
	s = &Server{dataDir: filepath.Join(d, "data"), settings: Settings{SelectedDir: defSelDir, UnselectedDir: defUnselDir, BackupDir: defBkDir}}
	os.MkdirAll(s.dataDir, 0o755)
	folder, to = filepath.Join(d, "건담 사진", "컨셉", "2.RX-78 모음"), filepath.Join(d, "선택본", "모음")
	os.MkdirAll(to, 0o755)
	trash = &[]string{}
	recycle = func(fs []string) error {
		for _, f := range fs {
			b, _ := os.ReadFile(f)
			*trash = append(*trash, filepath.Base(f)+"="+string(b))
			os.Remove(f)
		}
		return nil
	}
	t.Cleanup(func() { recycle = recycleFiles })
	return
}

func dirList(t *testing.T, d string) string {
	t.Helper()
	ents, _ := os.ReadDir(d)
	var out []string
	for _, e := range ents {
		b, _ := os.ReadFile(filepath.Join(d, e.Name()))
		out = append(out, e.Name()+"="+string(b))
	}
	sort.Strings(out)
	return strings.Join(out, " ")
}

func mustCopy(t *testing.T, s *Server, folder, to string) *copyPlan {
	t.Helper()
	p, err := s.planCopy(folder, to)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := p.run(); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestCopyOut(t *testing.T) {
	s, folder, to, trash := copyServer(t)
	sel, dest := filepath.Join(folder, defSelDir), filepath.Join(to, "2.RX-78 모음")
	put(t, filepath.Join(sel, "001_A.jpg"), "aa")
	put(t, filepath.Join(sel, "002_B.jpg"), "bb")
	put(t, filepath.Join(sel, "003_C.jpg"), "cc")
	put(t, filepath.Join(folder, defUnselDir, "D.jpg"), "dd")
	put(t, filepath.Join(folder, defBkDir, "A.jpg"), "a0")
	mustCopy(t, s, folder, to)
	if got := dirList(t, dest); got != "001_A.jpg=aa 002_B.jpg=bb 003_C.jpg=cc" {
		t.Fatalf("선택된 사진만 있어야 함: %s", got)
	}
	a, _ := os.Stat(filepath.Join(sel, "001_A.jpg"))
	b, _ := os.Stat(filepath.Join(dest, "001_A.jpg"))
	if !a.ModTime().Equal(b.ModTime()) {
		t.Error("수정한 날짜가 같아야 함")
	}
	if p := mustCopy(t, s, folder, to); p.same != 3 || len(p.adds)+len(p.renames)+len(p.old) != 0 {
		t.Errorf("다시 복사하면 바뀌는 것이 없어야 함: %+v", p)
	}

	// 1·2번 순서를 맞바꾸고, C는 빼고, B는 다시 보정, D를 새로 고름. 직접 넣은 사진 두 장은 그대로 있어야 함
	put(t, filepath.Join(dest, "file (3).jpg"), "mine")
	put(t, filepath.Join(dest, "009_다른사진.jpg"), "mine2")
	put(t, filepath.Join(folder, "file (9).jpg"), "섞인 사진") // 고르지 않은 사진이 손으로 복사할 때 섞여 들어감
	put(t, filepath.Join(dest, "file (9).jpg"), "섞인 사진")
	os.RemoveAll(sel)
	put(t, filepath.Join(sel, "001_B.jpg"), "BB!")
	put(t, filepath.Join(sel, "002_A.jpg"), "aa")
	put(t, filepath.Join(sel, "003_D.jpg"), "dd")
	os.Remove(filepath.Join(folder, defUnselDir, "D.jpg"))
	put(t, filepath.Join(folder, defUnselDir, "C.jpg"), "cc")
	p := mustCopy(t, s, folder, to)
	if got := dirList(t, dest); got != "001_B.jpg=BB! 002_A.jpg=aa 003_D.jpg=dd 009_다른사진.jpg=mine2 file (3).jpg=mine" {
		t.Errorf("다시 복사한 결과: %s", got)
	}
	sort.Strings(*trash)
	if got := strings.Join(*trash, " "); got != "002_B.jpg=bb 003_C.jpg=cc file (9).jpg=섞인 사진" {
		t.Errorf("휴지통: %s", got)
	}
	if len(p.renames) != 1 || len(p.adds) != 2 || len(p.others) != 2 {
		t.Errorf("계획: %+v", p)
	}
	if got := dirList(t, sel); got != "001_B.jpg=BB! 002_A.jpg=aa 003_D.jpg=dd" {
		t.Errorf("작업 폴더가 바뀌면 안 됨: %s", got)
	}
}

// 번호끼리 서로 맞바뀌고 번호를 뺀 이름이 같은 사진이 둘 있어도 섞이지 않음
func TestCopyOutSwap(t *testing.T) {
	s, folder, to, trash := copyServer(t)
	sel, dest := filepath.Join(folder, defSelDir), filepath.Join(to, "2.RX-78 모음")
	put(t, filepath.Join(sel, "001_file.jpg"), "11")
	put(t, filepath.Join(sel, "002_file.jpg"), "22")
	put(t, filepath.Join(dest, "001_file.jpg"), "22")
	put(t, filepath.Join(dest, "002_file.jpg"), "11")
	p := mustCopy(t, s, folder, to)
	if got := dirList(t, dest); got != "001_file.jpg=11 002_file.jpg=22" || len(p.renames) != 2 || len(*trash) != 0 {
		t.Errorf("%s %+v %v", got, p, *trash)
	}
}

func TestCopyOutFailKeepsTarget(t *testing.T) {
	s, folder, to, trash := copyServer(t)
	sel, dest := filepath.Join(folder, defSelDir), filepath.Join(to, "2.RX-78 모음")
	put(t, filepath.Join(sel, "001_A.jpg"), "new")
	put(t, filepath.Join(sel, "002_B.jpg"), "bb")
	put(t, filepath.Join(dest, "001_A.jpg"), "old!")
	p, err := s.planCopy(folder, to)
	if err != nil {
		t.Fatal(err)
	}
	os.Remove(filepath.Join(sel, "002_B.jpg")) // 복사 도중 사라짐
	if _, err := p.run(); err == nil {
		t.Fatal("실패해야 함")
	}
	if got := dirList(t, dest); got != "001_A.jpg=old!" || len(*trash) != 0 {
		t.Errorf("넣을 곳이 그대로여야 함: %s %v", got, *trash)
	}
	// 휴지통을 못 쓰면 지우지 않고 폴더에 옮겨 둠
	recycle = func([]string) error { return errors.New("없음") }
	mustCopy(t, s, folder, to)
	if got := dirList(t, filepath.Join(dest, oldCopyDir)); got != "001_A.jpg=old!" {
		t.Errorf("옮겨 둔 사진: %s", got)
	}
}

func TestCopyOutRefuse(t *testing.T) {
	s, folder, to, _ := copyServer(t)
	if _, err := s.planCopy(folder, to); err == nil {
		t.Error("저장 전(선택된 사진 없음)에는 안 됨")
	}
	put(t, filepath.Join(folder, defSelDir, "001_A.jpg"), "aa")
	for _, bad := range []string{filepath.Dir(folder), folder, filepath.Join(folder, defSelDir), filepath.Join(to, "없는 폴더")} {
		if _, err := s.planCopy(folder, bad); err == nil {
			t.Errorf("막아야 함: %s", bad)
		}
	}
	if isUnder(`C:\사진 (선택본)`, `C:\사진`) || isUnder(filepath.Join(to, "..모음"), filepath.Join(to, "모음")) {
		t.Error("이름이 비슷한 다른 폴더")
	}
}
