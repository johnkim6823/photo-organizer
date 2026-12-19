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
	"sync"
	"time"
)

// 배경 분리용 ISNet(general-use, Apache-2.0) — 처음 쓸 때 한 번만 내려받음
const (
	modelName = "isnet-general-use.onnx"
	modelURL  = "https://github.com/danielgatis/rembg/releases/download/v0.0.0/isnet-general-use.onnx"
	modelSize = 178648008
	modelSHA  = "60920e99c45464f2ba57bee2ad08c919a52bbf852739e96947fbb4358c0d964a"
)

type ModelMgr struct {
	dir        string
	mu         sync.Mutex
	running    bool
	got, total int64
	err        string
}

func newModelMgr(dir string) *ModelMgr { return &ModelMgr{dir: dir, total: modelSize} }

func (m *ModelMgr) Path() string { return filepath.Join(m.dir, modelName) }

func (m *ModelMgr) ready() bool {
	fi, err := os.Stat(m.Path())
	return err == nil && fi.Size() == modelSize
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
	return map[string]any{"status": st, "got": m.got, "total": m.total, "error": m.err, "url": modelURL, "path": m.Path()}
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
		err := m.download()
		m.mu.Lock()
		m.running = false
		if err != nil {
			m.err = err.Error()
			log.Printf("model download: %v", err)
		}
		m.mu.Unlock()
	}()
}

func (m *ModelMgr) download() error {
	_ = os.MkdirAll(m.dir, 0o755)
	part := m.Path() + ".part"
	client := &http.Client{Timeout: 30 * time.Minute}
	resp, err := client.Get(modelURL)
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
			return fmt.Errorf("내려받는 중 끊겼어요 (%v)", rerr)
		}
	}
	f.Close()
	if hex.EncodeToString(h.Sum(nil)) != modelSHA {
		os.Remove(part)
		return fmt.Errorf("받은 파일이 손상됐어요. 다시 시도해 주세요")
	}
	return os.Rename(part, m.Path())
}
