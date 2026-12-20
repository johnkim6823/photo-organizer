package main

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// AI 모델 — 처음 쓸 때 한 번만 내려받음. 받은 뒤 SHA-256으로 확인하고, 주소가 여러 개면 앞에서부터 시도
type modelSpec struct {
	File string
	URLs []string
	Size int64
	SHA  string
}

var modelSpecs = map[string]modelSpec{
	// 배경 분리: ISNet general-use (rembg, Apache-2.0)
	"isnet": {File: "isnet-general-use.onnx", Size: 178648008,
		SHA:  "60920e99c45464f2ba57bee2ad08c919a52bbf852739e96947fbb4358c0d964a",
		URLs: []string{"https://github.com/danielgatis/rembg/releases/download/v0.0.0/isnet-general-use.onnx"}},
	// AI 지우개: LaMa (big-lama, Apache-2.0) ONNX 변환본 Carve/LaMa-ONNX lama_fp32.onnx. 둘째 주소는 같은 파일(해시 동일)의 GitHub 사본
	"lama": {File: "lama_fp32.onnx", Size: 208044816,
		SHA: "1faef5301d78db7dda502fe59966957ec4b79dd64e16f03ed96913c7a4eb68d6",
		URLs: []string{"https://huggingface.co/Carve/LaMa-ONNX/resolve/main/lama_fp32.onnx",
			"https://github.com/neureps/carousel-fit-models/releases/download/lama-v1/lama-fp32-1faef5301d78.onnx"}},
}

type ModelMgr struct {
	dir        string
	spec       modelSpec
	mu         sync.Mutex
	running    bool
	got, total int64
	err        string
}

func newModelMgr(dir string, spec modelSpec) *ModelMgr {
	return &ModelMgr{dir: dir, spec: spec, total: spec.Size}
}

func newModels(dir string) map[string]*ModelMgr {
	m := map[string]*ModelMgr{}
	for k, sp := range modelSpecs {
		m[k] = newModelMgr(dir, sp)
	}
	return m
}

func (m *ModelMgr) Path() string { return filepath.Join(m.dir, m.spec.File) }

func (m *ModelMgr) ready() bool {
	fi, err := os.Stat(m.Path())
	return err == nil && fi.Size() == m.spec.Size
}

func (m *ModelMgr) State() map[string]any {
	m.mu.Lock()
	defer m.mu.Unlock()
	st := "missing"
	if m.ready() {
		st = "ready"
	} else if m.running {
		st = "downloading"
	} else if m.err != "" {
		st = "error"
	}
	return map[string]any{"status": st, "got": m.got, "total": m.total, "error": m.err, "url": m.spec.URLs[0], "path": m.Path()}
}

func (m *ModelMgr) Start() {
	m.mu.Lock()
	if m.running || m.ready() {
		m.mu.Unlock()
		return
	}
	m.running, m.got, m.err = true, 0, ""
	m.mu.Unlock()
	go func() {
		var errs []string
		for _, u := range m.spec.URLs {
			err := m.download(u)
			if err == nil {
				errs = nil
				break
			}
			log.Printf("model download %s: %v", u, err)
			errs = append(errs, err.Error())
			m.mu.Lock()
			m.got = 0
			m.mu.Unlock()
		}
		m.mu.Lock()
		m.running = false
		if len(errs) > 0 {
			m.err = errs[len(errs)-1]
		}
		m.mu.Unlock()
	}()
}

func (m *ModelMgr) download(url string) error {
	_ = os.MkdirAll(m.dir, 0o755)
	part := m.Path() + ".part"
	client := &http.Client{Timeout: 30 * time.Minute}
	resp, err := client.Get(url)
	if err != nil {
		return fmt.Errorf("인터넷 연결을 확인해 주세요 (%v)", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return fmt.Errorf("내려받기 실패 (HTTP %d)", resp.StatusCode)
	}
	f, err := os.Create(part)
	if err != nil {
		return err
	}
	h := sha256.New()
	buf := make([]byte, 256<<10)
	for {
		n, rerr := resp.Body.Read(buf)
		if n > 0 {
			if _, err := f.Write(buf[:n]); err != nil {
				f.Close()
				os.Remove(part)
				return err
			}
			h.Write(buf[:n])
			m.mu.Lock()
			m.got += int64(n)
			m.mu.Unlock()
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			f.Close()
			os.Remove(part)
			return fmt.Errorf("내려받는 중 끊겼어요 (%v)", rerr)
		}
	}
	f.Close()
	if !strings.EqualFold(hex.EncodeToString(h.Sum(nil)), m.spec.SHA) {
		os.Remove(part)
		return fmt.Errorf("받은 파일이 손상됐어요. 다시 시도해 주세요")
	}
	return os.Rename(part, m.Path())
}
