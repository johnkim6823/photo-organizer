package main

import (
	"errors"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

// 백신이 막는 상황 흉내: block을 켜면 읽기가 gate가 열릴 때까지 안 끝남
func slowCache() (c *lateCache[[]byte], block *atomic.Bool, gate chan struct{}, n *atomic.Int32) {
	block, gate, n = new(atomic.Bool), make(chan struct{}), new(atomic.Int32)
	c = &lateCache[[]byte]{cost: func(b []byte) int64 { return int64(len(b)) }}
	c.load = func(p string) ([]byte, error) {
		n.Add(1)
		if block.Load() {
			<-gate
		}
		return os.ReadFile(p)
	}
	return
}

func TestPhotoCacheBlocked(t *testing.T) {
	c, block, gate, n := slowCache()
	p := put(t, filepath.Join(t.TempDir(), "a.jpg"), "처음")
	is := func(what, body string) {
		t.Helper()
		if b, err := c.get(p, 0); err != nil || string(b) != body {
			t.Errorf("%s: %q %v", what, b, err)
		}
	}
	is("처음 읽기", "처음")
	is("기억한 것", "처음")
	if n.Load() != 1 {
		t.Errorf("한 번만 읽어야 함: %d", n.Load())
	}
	// 검사가 날짜만 바꾸고 파일을 막음 → 읽어 둔 것을 곧바로
	block.Store(true)
	os.Chtimes(p, time.Now(), time.Now().Add(time.Hour))
	t0 := time.Now()
	is("막힌 동안", "처음")
	is("막힌 동안 또", "처음")
	if d := time.Since(t0); d > 3*staleWait {
		t.Errorf("너무 오래 기다림: %v", d)
	}
	if n.Load() != 2 {
		t.Errorf("막힌 파일을 여러 번 열면 안 됨: %d", n.Load())
	}
	// 다른 내용(크기가 다름)으로 바뀐 파일은 읽어 둔 것을 쓰지 않음
	put(t, p, "바뀐 내용")
	if _, err := c.get(p, 50*time.Millisecond); !errors.Is(err, errLate) {
		t.Errorf("바뀐 파일에 예전 것을 주면 안 됨: %v", err)
	}
	close(gate)
	block.Store(false)
	is("풀린 뒤", "바뀐 내용")
}

func TestPhotoCacheMoved(t *testing.T) {
	c, _, _, n := slowCache()
	d := t.TempDir()
	a, b, e := put(t, filepath.Join(d, "a"), "AA"), put(t, filepath.Join(d, "b"), "BB"), put(t, filepath.Join(d, "e"), "EE")
	for _, p := range []string{a, b, e} {
		c.get(p, 0)
	}
	ops := []planOp{{From: a, To: b}, {From: b, To: a}}
	if err := runOps(ops, nil); err != nil {
		t.Fatal(err)
	}
	put(t, e, "ZZ") // 크기가 같은 보정본
	c.moved(ops, []string{e})
	for p, body := range map[string]string{a: "BB", b: "AA", e: "ZZ"} {
		if x, err := c.get(p, 0); err != nil || string(x) != body {
			t.Errorf("%s = %q %v", p, x, err)
		}
	}
	if n.Load() != 4 {
		t.Errorf("바뀐 것만 다시 읽어야 함: %d", n.Load())
	}
	c.clear()
	if c.total != 0 || len(c.m) != 0 {
		t.Error("비워져야 함")
	}
}
