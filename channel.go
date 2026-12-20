package main

import (
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

/*
제품판 / 개발판 나누기
- 제품판(기본): 쓰는 사람이 실제로 쓰는 판. 새 버전은 exe 옆 '업데이트' 폴더에 '건프라사진정리_v2.10.0.exe'처럼 두면
  프로그램이 '새 버전 있음'을 알리고, 누르면 바꾼 뒤 다시 켬 (지금 판은 '업데이트/이전 버전'에 보관).
- 개발판(-ldflags "-X main.channel=dev"): 시험용. 앱 데이터·창 주소(포트)·창을 따로 써서 제품판과 동시에 켜도 안 부딪힘.
  처음 켤 때 제품판의 설정·학습 기록만 복사해 오고, AI 모델 파일은 제품판 것을 같이 씀.
*/

var channel = "product"

func isDev() bool { return channel == "dev" }

func channelPort() int {
	if p, err := strconv.Atoi(os.Getenv("GPT_PORT")); err == nil && p > 0 { // 시험용
		return p
	}
	if isDev() {
		return prefPort + 10
	}
	return prefPort
}

func channelLabel() string {
	if isDev() {
		return "개발판"
	}
	return "제품판"
}

// 개발판 데이터 폴더 (처음이면 제품판의 설정·학습 기록 복사)
func channelDataDir(base string) string {
	if !isDev() {
		return base
	}
	d := base + "-dev"
	_ = os.MkdirAll(d, 0o755)
	for _, f := range []string{"settings.json", "learn.json"} {
		if !fileExists(filepath.Join(d, f)) && fileExists(filepath.Join(base, f)) {
			_ = copyFile(filepath.Join(base, f), filepath.Join(d, f))
		}
	}
	return d
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	tmp := dst + ".part"
	out, err := os.Create(tmp)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		os.Remove(tmp)
		return err
	}
	if err := out.Close(); err != nil {
		os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, dst)
}

/* ---------- 버전 비교 ---------- */

func parseVer(v string) [3]int {
	var r [3]int
	for i, p := range strings.SplitN(strings.TrimPrefix(v, "v"), ".", 3) {
		n, _ := strconv.Atoi(strings.TrimFunc(p, func(c rune) bool { return c < '0' || c > '9' }))
		r[i] = n
	}
	return r
}

func newerVer(a, b string) bool { // a > b
	x, y := parseVer(a), parseVer(b)
	for i := 0; i < 3; i++ {
		if x[i] != y[i] {
			return x[i] > y[i]
		}
	}
	return false
}

var updName = regexp.MustCompile(`(?i)_v(\d+\.\d+\.\d+)\.exe$`)

type updInfo struct {
	Version string `json:"version"`
	Path    string `json:"path"`
}

func exePath() string {
	p, err := os.Executable()
	if err != nil {
		return ""
	}
	if r, err := filepath.EvalSymlinks(p); err == nil {
		p = r
	}
	return p
}

func updateDir() string {
	if d := os.Getenv("GPT_UPDATE_DIR"); d != "" { // 시험용
		return d
	}
	return filepath.Join(filepath.Dir(exePath()), "업데이트")
}

// 업데이트 폴더에서 지금보다 새 버전 중 가장 새 것
func findUpdate(dir, cur string) *updInfo {
	var best *updInfo
	ents, _ := os.ReadDir(dir)
	for _, e := range ents {
		if e.IsDir() {
			continue
		}
		m := updName.FindStringSubmatch(e.Name())
		if m == nil || !newerVer(m[1], cur) {
			continue
		}
		if best == nil || newerVer(m[1], best.Version) {
			best = &updInfo{Version: m[1], Path: filepath.Join(dir, e.Name())}
		}
	}
	return best
}

// GET /api/update → 지금 버전·판, 새 버전
func (s *Server) apiUpdate(w http.ResponseWriter, r *http.Request) {
	res := map[string]any{"version": appVersion, "channel": channel, "label": channelLabel()}
	if !isDev() {
		if u := findUpdate(updateDir(), appVersion); u != nil {
			res["update"] = u
		}
	}
	writeJSON(w, res)
}

// 실행 중인 exe를 새 버전으로 바꿈: 지금 exe → '이전 버전'에 복사 보관, 이름을 .old로 바꾸고, 새 exe를 그 자리로 옮김
// (Windows는 실행 중인 exe의 이름은 바꿀 수 있음). 중간에 실패하면 되돌림.
func swapExe(cur, upd, keepDir, curVer string) error {
	if cur == "" || !fileExists(cur) {
		return errors.New("지금 실행 중인 프로그램 파일을 찾지 못했어요")
	}
	if err := os.MkdirAll(keepDir, 0o755); err != nil {
		return err
	}
	base := strings.TrimSuffix(filepath.Base(cur), filepath.Ext(cur))
	keep := filepath.Join(keepDir, fmt.Sprintf("%s_v%s.exe", base, curVer))
	if err := copyFile(cur, keep); err != nil {
		return fmt.Errorf("지금 판을 보관하지 못했어요: %w", err)
	}
	old := cur + ".old"
	_ = os.Remove(old)
	if err := os.Rename(cur, old); err != nil {
		return fmt.Errorf("프로그램 파일을 바꾸지 못했어요: %w", err)
	}
	if err := os.Rename(upd, cur); err != nil {
		if err2 := copyFile(upd, cur); err2 != nil {
			_ = os.Rename(old, cur)
			return fmt.Errorf("새 버전을 옮기지 못했어요: %w", err2)
		}
		_ = os.Remove(upd)
	}
	return nil
}

// POST /api/update/apply : 바꾸고 다시 켜기
func (s *Server) apiUpdateApply(w http.ResponseWriter, r *http.Request) {
	if isDev() {
		writeErr(w, 400, "개발판은 업데이트하지 않아요")
		return
	}
	u := findUpdate(updateDir(), appVersion)
	if u == nil {
		writeErr(w, 400, "새 버전이 없어요")
		return
	}
	s.opMu.Lock() // 저장·바꾸기 중이면 끝날 때까지 기다림
	defer s.opMu.Unlock()
	cur := exePath()
	if err := swapExe(cur, u.Path, filepath.Join(updateDir(), "이전 버전"), appVersion); err != nil {
		log.Printf("update: %v", err)
		writeErr(w, 500, err.Error())
		return
	}
	log.Printf("update %s -> %s", appVersion, u.Version)
	writeJSON(w, map[string]any{"ok": true, "version": u.Version})
	go func() {
		time.Sleep(300 * time.Millisecond)
		// 새 판은 지금 판이 창 주소(포트)를 놓을 때까지 기다렸다가 같은 주소로 켜짐 → 화면 설정이 그대로 이어짐
		if err := exec.Command(cur, "--after-update").Start(); err != nil {
			log.Printf("restart: %v", err)
		}
		s.requestQuit()
	}()
}

// 업데이트 뒤 첫 실행: 예전 판이 포트를 놓을 때까지 잠깐 기다림
func waitPort(port int, d time.Duration) {
	end := time.Now().Add(d)
	for time.Now().Before(end) {
		if ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port)); err == nil {
			ln.Close()
			return
		}
		time.Sleep(200 * time.Millisecond)
	}
}

// 바꾸기 전 파일(.old) 정리 — 예전 판이 완전히 끝난 뒤 지워지도록 몇 번 시도
func cleanupOld() {
	cur := exePath()
	if cur == "" {
		return
	}
	for i := 0; i < 10; i++ {
		if !fileExists(cur+".old") || os.Remove(cur+".old") == nil {
			return
		}
		time.Sleep(2 * time.Second)
	}
}
