package main

import (
	"fmt"
	"image"
	"image/color"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func put(t *testing.T, p, body string) string {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	return p
}

func want(t *testing.T, p, body string) {
	t.Helper()
	if b, err := os.ReadFile(p); err != nil || string(b) != body {
		t.Errorf("%s = %q, %v (바라던 것 %q)", filepath.Base(p), b, err, body)
	}
}

// 자리가 서로 맞물린 사진(1→2→3→1)과 빈 자리로 가는 사진이 섞여 있어도 내용이 섞이지 않음
func TestRunOpsCycle(t *testing.T) {
	d := t.TempDir()
	const n = 60
	var ops []planOp
	at := func(i int) string { return filepath.Join(d, fmt.Sprintf("%03d.jpg", i)) }
	for i := 0; i < n; i++ {
		put(t, at(i), fmt.Sprint("p", i))
		to := at((i + 1) % (n / 2)) // 앞 절반은 한 칸씩 돌아감
		if i >= n/2 {
			to = filepath.Join(d, "새 폴더", fmt.Sprintf("%03d.jpg", i))
		}
		ops = append(ops, planOp{From: at(i), To: to})
	}
	if err := runOps(ops, []string{filepath.Join(d, "새 폴더")}); err != nil {
		t.Fatal(err)
	}
	for i, op := range ops {
		want(t, op.To, fmt.Sprint("p", i))
	}
	if left, _ := filepath.Glob(filepath.Join(d, ".~gpt_*")); len(left) > 0 {
		t.Errorf("임시 파일이 남음: %v", left)
	}
}

// 한 장이라도 실패하면 모두 원래 자리로 (맞바뀌던 것, 바로 옮긴 것 모두)
func TestRunOpsRollback(t *testing.T) {
	d := t.TempDir()
	a, b := put(t, filepath.Join(d, "a.jpg"), "A"), put(t, filepath.Join(d, "b.jpg"), "B")
	ops := []planOp{{From: a, To: b}, {From: b, To: a}}
	for i := 0; i < 20; i++ {
		p := put(t, filepath.Join(d, fmt.Sprintf("x%02d.jpg", i)), fmt.Sprint(i))
		ops = append(ops, planOp{From: p, To: filepath.Join(d, "새", filepath.Base(p))})
	}
	ops = append(ops, planOp{From: filepath.Join(d, "없는 사진.jpg"), To: filepath.Join(d, "새", "z.jpg")})
	if err := runOps(ops, []string{filepath.Join(d, "새")}); err == nil {
		t.Fatal("실패해야 함")
	}
	want(t, a, "A")
	want(t, b, "B")
	for i := 0; i < 20; i++ {
		want(t, filepath.Join(d, fmt.Sprintf("x%02d.jpg", i)), fmt.Sprint(i))
	}
	if dirExists(filepath.Join(d, "새")) {
		t.Error("새로 만든 폴더가 남음")
	}
}

// 보정 대기 목록: 두 사진의 이름이 맞바뀌어도 보정본이 섞이지 않음
func TestEditRekeySwap(t *testing.T) {
	d := t.TempDir()
	es := newEditStore(filepath.Join(d, "edits"))
	a, b := filepath.Join(d, "a.jpg"), filepath.Join(d, "b.jpg")
	ea, _ := es.Put(a, []byte("A"))
	eb, _ := es.Put(b, []byte("B"))
	es.RekeyAll(map[string]string{a: b, b: a})
	es = newEditStore(filepath.Join(d, "edits")) // 다시 켜도 그대로
	if x, ok := es.Get(a); !ok || x.File != eb.File {
		t.Error("a가 b의 보정본을 가리켜야 함")
	}
	if x, ok := es.Get(b); !ok || x.File != ea.File {
		t.Error("b가 a의 보정본을 가리켜야 함")
	}
	es.Remove(a, b)
	if fileExists(ea.File) || fileExists(eb.File) || es.CountUnder(d) != 0 {
		t.Error("모두 지워져야 함")
	}
}

// 하위 폴더의 이름이 같은 사진들을 한꺼번에 보정해 저장해도 원본이 하나도 덮이지 않고, 되돌리면 그대로 돌아옴
func TestSaveManyEdits(t *testing.T) {
	root := t.TempDir()
	s := newServer(t.TempDir())
	s.root = root
	orig := map[string]string{}
	var sel []string
	for i := 0; i < 24; i++ {
		p := filepath.Join(root, fmt.Sprintf("d%d", i%3), fmt.Sprintf("IMG_%d.jpg", i/3))
		b := encodeJPEG(40+i, 30)
		put(t, p, string(b))
		if _, err := s.edits.Put(p, encodeJPEG(40+i, 20)); err != nil {
			t.Fatal(err)
		}
		orig[p] = string(b)
		sel = append(sel, p)
	}
	r, err := s.doSave(saveReq{Folder: root, Selected: sel})
	if err != nil || r["edited"] != 24 {
		t.Fatal(r, err)
	}
	kept := map[string]bool{}
	for _, e := range listImages(filepath.Join(root, "원본")) {
		b, _ := os.ReadFile(filepath.Join(root, "원본", e.Name()))
		kept[string(b)] = true
	}
	for p, b := range orig {
		if !kept[b] {
			t.Errorf("원본이 없어짐: %s", p)
		}
	}
	for i := range sel {
		m, _ := filepath.Glob(filepath.Join(root, "선택된 사진", fmt.Sprintf("%03d_*", i+1)))
		if len(m) != 1 {
			t.Fatal(i, m)
		}
		if info, err := readImageInfo(m[0]); err != nil || info.W != 40+i || info.H != 20 {
			t.Errorf("%s: 다른 사진의 보정본 %+v %v", m[0], info, err)
		}
	}
	if n, errs, err := s.doRestore(root); err != nil || len(errs) > 0 || n != 24 {
		t.Fatal(n, errs, err)
	}
	for p, b := range orig {
		want(t, p, b)
		if _, ok := s.edits.Get(p); !ok {
			t.Errorf("보정 대기로 돌아와야 함: %s", p)
		}
	}
}

// 줄 단위로 빠르게 더하는 축소가 한 점씩 더하는 방식과 똑같은 결과를 냄
func TestDownscaleExact(t *testing.T) {
	for _, ratio := range []image.YCbCrSubsampleRatio{image.YCbCrSubsampleRatio444, image.YCbCrSubsampleRatio422, image.YCbCrSubsampleRatio420, image.YCbCrSubsampleRatio440, image.YCbCrSubsampleRatio411, image.YCbCrSubsampleRatio410} {
		for _, sz := range [][2]int{{1203, 901}, {701, 1500}, {90, 61}, {563, 3}} {
			im := image.NewYCbCr(image.Rect(0, 0, sz[0], sz[1]), ratio)
			v := uint32(7)
			for _, pl := range [][]byte{im.Y, im.Cb, im.Cr} {
				for i := range pl {
					v = v*1664525 + 1013904223
					pl[i] = byte(v >> 24)
				}
			}
			got := downscale(im, thumbMax)
			W, H, ow, oh := sz[0], sz[1], got.Rect.Dx(), got.Rect.Dy()
			sum := make([][4]uint32, ow*oh)
			for y := 0; y < H; y++ {
				for x := 0; x < W; x++ {
					c := im.YCbCrAt(x, y)
					o := &sum[(y*oh/H)*ow+x*ow/W]
					o[0] += uint32(c.Y)
					o[1] += uint32(c.Cb)
					o[2] += uint32(c.Cr)
					o[3]++
				}
			}
			for i, o := range sum {
				r, g, b := color.YCbCrToRGB(uint8(o[0]/o[3]), uint8(o[1]/o[3]), uint8(o[2]/o[3]))
				if p := got.Pix[i*4:]; p[0] != r || p[1] != g || p[2] != b {
					t.Fatalf("%v %v 점 %d: %v != %d %d %d", ratio, sz, i, p[:3], r, g, b)
				}
			}
		}
	}
}

// 다른 프로그램이 사진을 잠깐 열고 있어도 놓아줄 때까지 기다렸다가 저장됨 (윈도우는 열린 파일의 이름을 못 바꿈)
func TestRunOpsWaitsForLock(t *testing.T) {
	d := t.TempDir()
	a := put(t, filepath.Join(d, "a.jpg"), "A")
	f, err := os.Open(a)
	if err != nil {
		t.Fatal(err)
	}
	time.AfterFunc(700*time.Millisecond, func() { f.Close() })
	to := filepath.Join(d, "b.jpg")
	t0 := time.Now()
	if err := runOps([]planOp{{From: a, To: to}}, nil); err != nil {
		t.Fatal(err)
	}
	want(t, to, "A")
	t.Logf("기다린 시간 %v", time.Since(t0))
}
