package main

import (
	"errors"
	"os"
	"sync"
	"time"
)

/*
사진 미리 읽어 두기.

백신은 새로 받은 사진(인터넷에서 받은 표시가 있는 파일)을 작업 도중에 한 장씩 골라 검사하고,
그동안 30초쯤 그 파일을 아무도 못 열게 함. 그때 화면이 멈추지 않도록 폴더를 열 때 읽어 둔 것을 보여 줌.
백신이 검사하면서 파일의 '수정한 날짜'만 바꾸기도 해서, 크기가 같으면 잠깐 기다려 보고 읽어 둔 것을 씀.
*/

const (
	photoCacheMax  = 256 << 20              // 읽어 둔 사진이 이보다 커지면 오래 안 쓴 것부터 버림
	photoCacheIdle = 30 * time.Minute       // 이만큼 아무것도 안 하면 모두 버리고 메모리를 돌려줌
	staleWait      = 500 * time.Millisecond // 읽어 둔 것이 있을 때, 새로 읽기를 기다려 보는 시간
)

var errLate = errors.New("다른 프로그램(백신 등)이 사진을 검사하고 있어요")

type lateEntry[T any] struct {
	v     T
	size  int64
	mtime time.Time
	used  time.Time
}
type lateCall[T any] struct {
	done chan struct{}
	v    T
	err  error
}

// 파일에서 얻은 값(T)을 기억. load는 파일 하나에 동시에 한 번만 부름
type lateCache[T any] struct {
	mu    sync.Mutex
	load  func(p string) (T, error)
	cost  func(T) int64 // nil이면 크기 제한 없음
	total int64
	m     map[string]lateEntry[T]
	calls map[string]*lateCall[T]
	timer *time.Timer
}

// limit 0 = 읽을 때까지 기다림. 그 안에 못 읽으면 errLate (읽기는 뒤에서 계속되어 다음에 바로 씀)
func (c *lateCache[T]) get(p string, limit time.Duration) (T, error) {
	var zero T
	fi, err := os.Stat(p)
	if err != nil {
		return zero, err
	}
	k := normKey(p)
	c.mu.Lock()
	e, ok := c.m[k]
	ok = ok && e.size == fi.Size()
	if ok {
		e.used = time.Now()
		c.m[k] = e
		if e.mtime.Equal(fi.ModTime()) {
			c.mu.Unlock()
			return e.v, nil
		}
		limit = staleWait
	}
	call := c.calls[k]
	if call == nil {
		call = &lateCall[T]{done: make(chan struct{})}
		if c.calls == nil {
			c.calls = map[string]*lateCall[T]{}
		}
		c.calls[k] = call
		go c.run(p, k, call)
	}
	c.mu.Unlock()
	var late <-chan time.Time
	if limit > 0 {
		t := time.NewTimer(limit)
		defer t.Stop()
		late = t.C
	}
	select {
	case <-call.done:
		if call.err != nil && ok {
			return e.v, nil // 지금 못 여는 파일이면 읽어 둔 것
		}
		return call.v, call.err
	case <-late:
		if ok {
			return e.v, nil
		}
		return zero, errLate
	}
}

func (c *lateCache[T]) run(p, k string, call *lateCall[T]) {
	call.err = errors.New("파일을 읽지 못했어요")
	defer func() {
		// 읽는 동안 백신이 날짜를 바꿀 수 있으니 다 읽은 뒤의 날짜로 기억
		fi, err := os.Stat(p)
		c.mu.Lock()
		if c.calls[k] == call { // forget된 것은 기억하지 않음
			delete(c.calls, k)
			if call.err == nil && err == nil {
				c.putLocked(k, lateEntry[T]{v: call.v, size: fi.Size(), mtime: fi.ModTime(), used: time.Now()})
			}
		}
		c.mu.Unlock()
		close(call.done)
	}()
	call.v, call.err = c.load(p)
}

func (c *lateCache[T]) putLocked(k string, e lateEntry[T]) {
	if c.m == nil {
		c.m = map[string]lateEntry[T]{}
	}
	c.dropLocked(k)
	c.m[k] = e
	if c.cost == nil {
		return
	}
	c.total += c.cost(e.v)
	for c.total > photoCacheMax && len(c.m) > 1 {
		old, at := "", time.Time{}
		for kk, x := range c.m {
			if kk != k && (old == "" || x.used.Before(at)) {
				old, at = kk, x.used
			}
		}
		c.dropLocked(old)
	}
	if c.timer == nil {
		c.timer = time.AfterFunc(photoCacheIdle, c.clear)
	} else {
		c.timer.Reset(photoCacheIdle)
	}
}

func (c *lateCache[T]) dropLocked(k string) {
	if e, ok := c.m[k]; ok {
		if c.cost != nil {
			c.total -= c.cost(e.v)
		}
		delete(c.m, k)
	}
}

func (c *lateCache[T]) full() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.total > photoCacheMax*3/4
}

func (c *lateCache[T]) clear() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.m, c.calls, c.total = nil, nil, 0
}

// 저장으로 이름이 바뀐 사진은 읽어 둔 것도 새 이름으로 따라감 (서로 맞바뀌어도 섞이지 않게 모두 꺼낸 뒤 넣음).
// 내용이 바뀐 사진(changed: 보정본을 저장한 것)은 버림
func (c *lateCache[T]) moved(ops []planOp, changed []string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.calls = nil // 옮기는 동안 읽던 것은 기억하지 않음
	type mv struct {
		k string
		e lateEntry[T]
	}
	var list []mv
	for _, op := range ops {
		if e, ok := c.m[normKey(op.From)]; ok {
			list = append(list, mv{normKey(op.To), e})
		}
	}
	for _, op := range ops {
		c.dropLocked(normKey(op.From))
	}
	for _, x := range list {
		c.putLocked(x.k, x.e)
	}
	for _, p := range changed {
		c.dropLocked(normKey(p))
	}
}
