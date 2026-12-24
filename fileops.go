package main

import (
	"errors"
	"io/fs"
	"log"
	"os"
	"runtime"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

/*
파일 이름 바꾸기 도우미.

백신이 파일을 검사하는 동안에는 이름 바꾸기 한 번이 1~3초씩 걸리거나 '액세스가 거부되었습니다'로 실패하기도 함.
그래서 여러 장을 동시에 처리하고, 잠깐 막힌 것은 조금 기다렸다가 다시 해 봄.
*/

const fileWorkers = 8

// 0..n-1을 여러 장씩 동시에 처리. 하나라도 실패하면 새로 시작하지 않고, 하던 것이 모두 끝난 뒤 첫 오류를 돌려줌
func eachFile(n int, f func(i int) error) error {
	var (
		wg    sync.WaitGroup
		next  int64 = -1
		stop  atomic.Bool
		once  sync.Once
		first error
	)
	for w := 0; w < min(fileWorkers, n); w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for !stop.Load() {
				i := int(atomic.AddInt64(&next, 1))
				if i >= n {
					return
				}
				if err := f(i); err != nil {
					once.Do(func() { first = err })
					stop.Store(true)
				}
			}
		}()
	}
	wg.Wait()
	return first
}

// 다른 프로그램(백신 등)이 잠깐 잡고 있어서 난 오류인지
func isBusyErr(err error) bool {
	if runtime.GOOS != "windows" {
		return false
	}
	var no syscall.Errno
	return errors.Is(err, fs.ErrPermission) || errors.As(err, &no) && (no == 32 || no == 33) // 공유 위반 · 잠금 위반
}

// 백신이 한 장을 검사하며 막는 시간이 30초쯤이라, 그보다 조금 길게 기다림
const renameWait = 45 * time.Second

// 잠깐 막힌 것이면 풀릴 때까지 다시 해 보는 이름 바꾸기
func renameRetry(from, to string) error {
	wait := 30 * time.Millisecond
	for end := time.Now().Add(renameWait); ; {
		err := os.Rename(from, to)
		if err == nil || !isBusyErr(err) || time.Now().After(end) {
			return err
		}
		time.Sleep(wait)
		wait = min(wait*2, 400*time.Millisecond)
	}
}

type opState uint8

const (
	opNone   opState = iota
	opParked         // 임시 이름으로 비켜 둠
	opMoved          // 새 자리로 옮김
)

// 도중에 실패했을 때: 옮긴 것을 모두 원래 자리로. 자리가 겹치던 것은 임시 이름을 거쳐서 돌아감
func rollback(ops []planOp, st []opState) {
	for i := range ops {
		if st[i] == opMoved && ops[i].tmp != "" {
			if err := renameRetry(ops[i].To, ops[i].tmp); err != nil {
				log.Printf("rollback2 %s: %v", ops[i].To, err)
				continue
			}
			st[i] = opParked
		}
	}
	for i := range ops {
		from := ops[i].tmp
		if from == "" {
			from = ops[i].To
		}
		if st[i] == opNone || st[i] == opMoved && ops[i].tmp != "" {
			continue
		}
		if fileExists(ops[i].From) {
			log.Printf("rollback1 %s: 원래 자리에 다른 파일이 있음", from)
			continue
		}
		if err := renameRetry(from, ops[i].From); err != nil {
			log.Printf("rollback1 %s: %v", from, err)
		}
	}
}
