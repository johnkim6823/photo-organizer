package main

import (
	"crypto/rand"
	"crypto/subtle"
	"embed"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

//go:embed web
var webRoot embed.FS

var appVersion = "2.13.0" // 시험용으로 -ldflags "-X main.appVersion=…"로 바꿀 수 있게 var

const (
	appID    = "gunpla-photo-tool"
	prefPort = 38517
)

type Settings struct {
	SelectedDir   string            `json:"selectedDir"`
	UnselectedDir string            `json:"unselectedDir"`
	BackupDir     string            `json:"backupDir"`
	Recent        []string          `json:"recent"`
	StartDir      string            `json:"startDir"`           // 처음 화면에서 시작할 폴더 (비면 가장 최근에 연 폴더)
	Layout        int               `json:"layout"`             // 2: 고른 사진도 하위 폴더('선택된 사진')에 모으는 구조
	CopyTo        map[string]string `json:"copyTo,omitempty"`   // 선택된 사진만 따로 모을 곳: 작업 폴더의 위 폴더 → 넣을 폴더
	CopyAuto      bool              `json:"copyAuto,omitempty"` // 저장할 때 함께 복사
}

// 기본 폴더 이름: 폴더 안을 '선택된 사진 / 미선택 사진 / 원본' 세 갈래로 정리
const (
	defSelDir   = "선택된 사진"
	defUnselDir = "미선택 사진"
	defBkDir    = "원본"
	oldBkDir    = "보정 전 원본" // 예전 버전의 원본 보관 폴더 이름
)

type Server struct {
	token    string
	port     int
	dataDir  string
	web      fs.FS
	mu       sync.Mutex
	settings Settings
	root     string
	drafts   map[string][]string

	clients       int
	everConnected bool
	lastZero      time.Time
	quit          chan struct{}
	quitOnce      sync.Once
	busy          int32

	thumbSem  chan struct{}
	thumbRun  thumbFlight
	warmGen   atomic.Int64 // 미리보기 미리 만들기: 다른 폴더를 열면 바뀜
	thumbWant atomic.Int32 // 화면이 지금 기다리는 미리보기 수
	edits     *EditStore
	models    map[string]*ModelMgr
	photos    lateCache[[]byte]  // 읽어 둔 사진 파일
	infos     lateCache[imgInfo] // 읽어 둔 촬영 날짜·크기
	opMu      sync.Mutex
}

func main() {
	dataDir := channelDataDir(appDataDir())
	_ = os.MkdirAll(dataDir, 0o755)
	logPath := filepath.Join(dataDir, "log.txt")
	if fi, err := os.Stat(logPath); err == nil && fi.Size() > 2<<20 {
		_ = os.Remove(logPath)
	}
	if lf, err := os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644); err == nil {
		log.SetOutput(lf)
	}
	log.Printf("start %s %s (%s)", appID, appVersion, channel)
	afterUpdate := false
	for _, a := range os.Args[1:] {
		afterUpdate = afterUpdate || a == "--after-update"
	}
	if afterUpdate {
		waitPort(channelPort(), 15*time.Second)
	}

	if url := existingInstance(dataDir); url != "" {
		log.Printf("already running: %s", url)
		openAppWindow(url)
		return
	}

	s := newServer(dataDir)
	go pruneThumbs(filepath.Join(dataDir, "thumbs"))
	go cleanupOld()
	var ln net.Listener
	var err error
	if os.Getenv("GPT_PORT") != "" {
		ln, err = net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", channelPort()))
	} else {
		ln, err = net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", channelPort()))
		if err != nil {
			ln, err = net.Listen("tcp", "127.0.0.1:0")
		}
	}
	if err != nil {
		log.Printf("listen: %v", err)
		fatalBox("프로그램을 시작하지 못했어요: " + err.Error())
		return
	}
	s.port = ln.Addr().(*net.TCPAddr).Port
	url := fmt.Sprintf("http://127.0.0.1:%d/", s.port)
	instFile := filepath.Join(dataDir, "instance.json")
	_ = writeJSONFile(instFile, map[string]any{"port": s.port, "pid": os.Getpid()})
	defer os.Remove(instFile)

	srv := &http.Server{Handler: s.routes(), ReadHeaderTimeout: 15 * time.Second}
	go func() {
		if err := srv.Serve(ln); err != nil && err != http.ErrServerClosed {
			log.Printf("serve: %v", err)
		}
	}()
	log.Printf("listening %s", url)
	if os.Getenv("GPT_NO_BROWSER") == "" {
		openAppWindow(url)
	} else {
		fmt.Println(url)
	}
	s.watchdog(url)
	log.Printf("exit")
}

func newServer(dataDir string) *Server {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	sub, _ := fs.Sub(webRoot, "web")
	s := &Server{
		token:    hex.EncodeToString(b),
		dataDir:  dataDir,
		web:      sub,
		drafts:   map[string][]string{},
		quit:     make(chan struct{}),
		thumbSem: make(chan struct{}, min(8, max(2, runtime.NumCPU()))),
		lastZero: time.Now(),
	}
	s.photos.load, s.photos.cost = os.ReadFile, func(b []byte) int64 { return int64(len(b)) }
	s.infos.load = readImageInfo
	s.settings = Settings{SelectedDir: defSelDir, UnselectedDir: defUnselDir, BackupDir: defBkDir} // Layout은 파일에 없으면 0
	_ = readJSONFile(filepath.Join(dataDir, "settings.json"), &s.settings)
	if s.settings.Layout < 2 { // 예전 설정: 기본 이름이던 '보정 전 원본'은 새 이름 '원본'으로
		if s.settings.BackupDir == oldBkDir {
			s.settings.BackupDir = defBkDir
		}
		s.settings.Layout = 2
	}
	if s.settings.SelectedDir == "" {
		s.settings.SelectedDir = defSelDir
	}
	if s.settings.UnselectedDir == "" {
		s.settings.UnselectedDir = defUnselDir
	}
	if s.settings.BackupDir == "" {
		s.settings.BackupDir = defBkDir
	}
	_ = readJSONFile(filepath.Join(dataDir, "drafts.json"), &s.drafts)
	s.edits = newEditStore(filepath.Join(dataDir, "edits"))
	modelDir := filepath.Join(dataDir, "models")
	if isDev() { // 개발판은 제품판이 받아 둔 AI 모델을 같이 씀
		modelDir = filepath.Join(appDataDir(), "models")
	}
	s.models = newModels(modelDir)
	return s
}

func existingInstance(dataDir string) string {
	var inst struct {
		Port int `json:"port"`
	}
	if readJSONFile(filepath.Join(dataDir, "instance.json"), &inst) != nil || inst.Port == 0 {
		return ""
	}
	url := fmt.Sprintf("http://127.0.0.1:%d/", inst.Port)
	c := http.Client{Timeout: 1500 * time.Millisecond}
	resp, err := c.Get(url + "ping")
	if err != nil {
		return ""
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 100))
	if string(b) == appID {
		return url
	}
	return ""
}

/* ---------- 수명 관리: 창이 닫히면 종료 ---------- */

func (s *Server) clientDelta(d int) {
	s.mu.Lock()
	s.clients += d
	if d > 0 {
		s.everConnected = true
	}
	if s.clients == 0 {
		s.lastZero = time.Now()
	}
	s.mu.Unlock()
}

func (s *Server) requestQuit() { s.quitOnce.Do(func() { close(s.quit) }) }

func (s *Server) watchdog(url string) {
	start := time.Now()
	noExit := os.Getenv("GPT_NO_AUTOEXIT") != ""
	fallbackOpened := false
	t := time.NewTicker(time.Second)
	defer t.Stop()
	for {
		select {
		case <-s.quit:
			for atomic.LoadInt32(&s.busy) > 0 {
				time.Sleep(200 * time.Millisecond)
			}
			time.Sleep(300 * time.Millisecond)
			return
		case <-t.C:
		}
		if noExit {
			continue
		}
		s.mu.Lock()
		c, ever, lz := s.clients, s.everConnected, s.lastZero
		s.mu.Unlock()
		if !ever {
			if !fallbackOpened && time.Since(start) > 25*time.Second {
				fallbackOpened = true
				log.Printf("no client yet, opening default browser")
				openDefaultBrowser(url)
			}
			if time.Since(start) > 10*time.Minute {
				return
			}
			continue
		}
		if c == 0 && time.Since(lz) > 10*time.Second && atomic.LoadInt32(&s.busy) == 0 {
			return
		}
	}
}

/* ---------- 라우팅 ---------- */

func (s *Server) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/ping", func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, appID) })
	mux.HandleFunc("/", s.handleIndex)
	mux.HandleFunc("/static/", s.handleStatic)
	api := map[string]http.HandlerFunc{
		"init":           s.apiInit,
		"ls":             s.apiLs,
		"pickfolder":     s.apiPickFolder,
		"scan":           s.apiScan,
		"folder":         s.apiFolder,
		"file":           s.apiFile,
		"thumb":          s.apiThumb,
		"edit":           s.apiEdit,
		"draft":          s.apiDraft,
		"save":           s.apiSave,
		"restore":        s.apiRestore,
		"legacy":         s.apiLegacy,
		"locate":         s.apiLocate,
		"learn":          s.apiLearn,
		"update":         s.apiUpdate,
		"upload":         s.apiUpload,
		"update/apply":   s.apiUpdateApply,
		"learn/pairs":    s.apiLearnPairs,
		"startdir":       s.apiStartDir,
		"convert":        s.apiConvert,
		"convert/undo":   s.apiConvertUndo,
		"settings":       s.apiSettings,
		"model":          s.apiModel,
		"model/download": s.apiModelDownload,
		"model/file":     s.apiModelFile,
		"events":         s.apiEvents,
		"quit":           s.apiQuit,
		"openexplorer":   s.apiOpenExplorer,
		"export/prepare": s.apiExportPrepare,
		"export":         s.apiExport,
		"copyout":        s.apiCopyOut,
		"copyout/target": s.apiCopyTarget,
	}
	for p, h := range api {
		mux.HandleFunc("/api/"+p, s.auth(h))
	}
	return s.guard(mux)
}

// 같은 PC의 다른 웹사이트가 이 서버를 건드리지 못하도록 Host 검사 + 토큰
func (s *Server) guard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host := r.Host
		okHost := host == fmt.Sprintf("127.0.0.1:%d", s.port) || host == fmt.Sprintf("localhost:%d", s.port)
		if !okHost {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		h := w.Header()
		h.Set("Cross-Origin-Opener-Policy", "same-origin")
		h.Set("Cross-Origin-Embedder-Policy", "require-corp")
		h.Set("Cross-Origin-Resource-Policy", "same-origin")
		h.Set("X-Content-Type-Options", "nosniff")
		next.ServeHTTP(w, r)
	})
}

func (s *Server) auth(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		t := r.Header.Get("X-Token")
		if t == "" {
			t = r.URL.Query().Get("t")
		}
		if subtle.ConstantTimeCompare([]byte(t), []byte(s.token)) != 1 {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		h(w, r)
	}
}

func (s *Server) handleIndex(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/" && r.URL.Path != "/index.html" {
		http.NotFound(w, r)
		return
	}
	b, err := fs.ReadFile(s.web, "index.html")
	if err != nil {
		http.Error(w, err.Error(), 500)
		return
	}
	html := strings.ReplaceAll(string(b), "{{TOKEN}}", s.token)
	html = strings.ReplaceAll(html, "{{VERSION}}", appVersion)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	io.WriteString(w, html)
}

var mimeByExt = map[string]string{
	".html":  "text/html; charset=utf-8",
	".js":    "text/javascript; charset=utf-8",
	".mjs":   "text/javascript; charset=utf-8",
	".css":   "text/css; charset=utf-8",
	".wasm":  "application/wasm",
	".json":  "application/json",
	".svg":   "image/svg+xml",
	".png":   "image/png",
	".txt":   "text/plain; charset=utf-8",
	".woff2": "font/woff2",
}

func (s *Server) handleStatic(w http.ResponseWriter, r *http.Request) {
	p := path.Clean(strings.TrimPrefix(r.URL.Path, "/static/"))
	if strings.HasPrefix(p, "..") || p == "." || p == "index.html" {
		http.NotFound(w, r)
		return
	}
	f, err := s.web.Open(p)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	ct := mimeByExt[strings.ToLower(path.Ext(p))]
	if ct == "" {
		ct = "application/octet-stream"
	}
	w.Header().Set("Content-Type", ct)
	w.Header().Set("Cache-Control", "no-cache")
	if rs, ok := f.(io.ReadSeeker); ok {
		http.ServeContent(w, r, "", time.Time{}, rs)
		return
	}
	io.Copy(w, f)
}

/* ---------- 공통 유틸 ---------- */

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, code int, msg string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(map[string]any{"error": msg})
}

func readJSONFile(p string, v any) error {
	b, err := os.ReadFile(p)
	if err != nil {
		return err
	}
	return json.Unmarshal(b, v)
}

func writeJSONFile(p string, v any) error {
	b, err := json.MarshalIndent(v, "", " ")
	if err != nil {
		return err
	}
	return writeFileSafe(p, b)
}

// 줄바꿈 없이 짧게 (학습 기록처럼 큰 파일용)
func writeJSONCompact(p string, v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return writeFileSafe(p, b)
}

// 임시 파일에 다 쓴 뒤 바꿔치기 → 쓰다가 멈춰도 예전 파일이 남음
func writeFileSafe(p string, b []byte) error {
	tmp := p + ".tmp"
	if err := os.WriteFile(tmp, b, 0o644); err != nil {
		return err
	}
	return renameRetry(tmp, p)
}

func (s *Server) saveSettings() {
	s.mu.Lock()
	st := s.settings
	s.mu.Unlock()
	_ = writeJSONFile(filepath.Join(s.dataDir, "settings.json"), st)
}

func (s *Server) saveDrafts() {
	s.mu.Lock()
	d := make(map[string][]string, len(s.drafts))
	for k, v := range s.drafts {
		d[k] = v
	}
	s.mu.Unlock()
	_ = writeJSONFile(filepath.Join(s.dataDir, "drafts.json"), d)
}

// 열린 루트 폴더 안의 경로만 허용
func (s *Server) inRoot(p string) bool {
	s.mu.Lock()
	root := s.root
	s.mu.Unlock()
	if root == "" || p == "" || !filepath.IsAbs(p) {
		return false
	}
	rel, err := filepath.Rel(normKey(root), normKey(filepath.Clean(p)))
	if err != nil {
		return false
	}
	return rel == "." || (!strings.HasPrefix(rel, "..") && !filepath.IsAbs(rel))
}

func (s *Server) apiEvents(w http.ResponseWriter, r *http.Request) {
	fl, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "no flush", 500)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store")
	s.clientDelta(1)
	defer s.clientDelta(-1)
	io.WriteString(w, ": hello\n\n")
	fl.Flush()
	t := time.NewTicker(15 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-s.quit:
			io.WriteString(w, "event: bye\ndata: 1\n\n")
			fl.Flush()
			return
		case <-t.C:
			io.WriteString(w, ": ping\n\n")
			fl.Flush()
		}
	}
}

func (s *Server) apiQuit(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, map[string]any{"ok": true})
	go func() { time.Sleep(200 * time.Millisecond); s.requestQuit() }()
}

func (s *Server) apiOpenExplorer(w http.ResponseWriter, r *http.Request) {
	var req struct{ Path string }
	_ = json.NewDecoder(r.Body).Decode(&req)
	if !s.inRoot(req.Path) && !s.inCopyTarget(req.Path) {
		writeErr(w, 400, "잘못된 경로")
		return
	}
	openExplorer(req.Path)
	writeJSON(w, map[string]any{"ok": true})
}
