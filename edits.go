package main

import (
	"crypto/sha1"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// 저장 전까지 보정본을 앱 데이터 폴더에 보관 (원본 파일은 건드리지 않음)
type EditEntry struct {
	Path  string `json:"path"`
	File  string `json:"file"`
	Stamp int64  `json:"stamp"`
	W     int    `json:"w"`
	H     int    `json:"h"`
}

type EditStore struct {
	dir string
	mu  sync.Mutex
	m   map[string]EditEntry
}

func newEditStore(dir string) *EditStore {
	_ = os.MkdirAll(dir, 0o755)
	es := &EditStore{dir: dir, m: map[string]EditEntry{}}
	var list []EditEntry
	if readJSONFile(filepath.Join(dir, "index.json"), &list) == nil {
		for _, e := range list {
			if fileExists(e.File) {
				es.m[normKey(e.Path)] = e
			}
		}
	}
	return es
}

func (es *EditStore) persistLocked() {
	list := make([]EditEntry, 0, len(es.m))
	for _, e := range es.m {
		list = append(list, e)
	}
	_ = writeJSONFile(filepath.Join(es.dir, "index.json"), list)
}

func (es *EditStore) Put(path string, data []byte) (EditEntry, error) {
	h := sha1.Sum([]byte(normKey(path)))
	stamp := time.Now().UnixMilli()
	file := filepath.Join(es.dir, hex.EncodeToString(h[:8])+"-"+itoa64(stamp)+".jpg")
	if err := os.WriteFile(file, data, 0o644); err != nil {
		return EditEntry{}, err
	}
	e := EditEntry{Path: path, File: file, Stamp: stamp}
	if info, err := readJPEGInfoBytes(data); err == nil {
		e.W, e.H = info.W, info.H
	}
	es.mu.Lock()
	if old, ok := es.m[normKey(path)]; ok && old.File != file {
		os.Remove(old.File)
	}
	es.m[normKey(path)] = e
	es.persistLocked()
	es.mu.Unlock()
	return e, nil
}

func (es *EditStore) Get(path string) (EditEntry, bool) {
	es.mu.Lock()
	defer es.mu.Unlock()
	e, ok := es.m[normKey(path)]
	if ok && !fileExists(e.File) {
		delete(es.m, normKey(path))
		return EditEntry{}, false
	}
	return e, ok
}

// 여러 장을 지워도 목록 파일은 한 번만 씀
func (es *EditStore) Remove(paths ...string) {
	es.mu.Lock()
	defer es.mu.Unlock()
	var files []string
	for _, p := range paths {
		if e, ok := es.m[normKey(p)]; ok {
			files = append(files, e.File)
			delete(es.m, normKey(p))
		}
	}
	if len(files) == 0 {
		return
	}
	es.persistLocked()
	_ = eachFile(len(files), func(i int) error { os.Remove(files[i]); return nil })
}

// 파일 이름이 바뀌었을 때 보정 대기 항목도 따라가게
func (es *EditStore) Rekey(from, to string) { es.RekeyAll(map[string]string{from: to}) }

// 여러 장의 이름이 서로 맞바뀌어도(1번↔2번) 섞이지 않게, 모두 꺼낸 뒤 새 이름으로 넣음
func (es *EditStore) RekeyAll(pairs map[string]string) {
	es.mu.Lock()
	defer es.mu.Unlock()
	var moved []EditEntry
	for from, to := range pairs {
		if e, ok := es.m[normKey(from)]; ok {
			delete(es.m, normKey(from))
			e.Path = to
			moved = append(moved, e)
		}
	}
	if len(moved) == 0 {
		return
	}
	for _, e := range moved {
		if old, ok := es.m[normKey(e.Path)]; ok && old.File != e.File {
			os.Remove(old.File) // 덮어쓰는 쪽(더 최근 보정)만 남김
		}
		es.m[normKey(e.Path)] = e
	}
	es.persistLocked()
}

func (es *EditStore) CountUnder(dir string) int {
	es.mu.Lock()
	defer es.mu.Unlock()
	k := normKey(filepath.Clean(dir)) + string(filepath.Separator)
	n := 0
	for key := range es.m {
		if strings.HasPrefix(key, k) {
			n++
		}
	}
	return n
}

func itoa64(v int64) string {
	if v == 0 {
		return "0"
	}
	var b [20]byte
	i := len(b)
	neg := v < 0
	if neg {
		v = -v
	}
	for v > 0 {
		i--
		b[i] = byte('0' + v%10)
		v /= 10
	}
	if neg {
		i--
		b[i] = '-'
	}
	return string(b[i:])
}
