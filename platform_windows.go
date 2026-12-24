//go:build windows

package main

import (
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unicode/utf16"
	"unsafe"
)

const createNoWindow = 0x08000000

func appDataDir() string {
	if d := os.Getenv("LOCALAPPDATA"); d != "" {
		return filepath.Join(d, "GunplaPhotoTool")
	}
	d, _ := os.UserCacheDir()
	return filepath.Join(d, "GunplaPhotoTool")
}

func hiddenCmd(name string, args ...string) *exec.Cmd {
	c := exec.Command(name, args...)
	c.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: createNoWindow}
	return c
}

// Edge(또는 Chrome)를 주소창 없는 앱 창으로 연다
func openAppWindow(url string) {
	pf, pf86, lad := os.Getenv("ProgramFiles"), os.Getenv("ProgramFiles(x86)"), os.Getenv("LOCALAPPDATA")
	cands := []string{
		filepath.Join(pf86, `Microsoft\Edge\Application\msedge.exe`),
		filepath.Join(pf, `Microsoft\Edge\Application\msedge.exe`),
		filepath.Join(pf, `Google\Chrome\Application\chrome.exe`),
		filepath.Join(pf86, `Google\Chrome\Application\chrome.exe`),
		filepath.Join(lad, `Google\Chrome\Application\chrome.exe`),
	}
	for _, p := range cands {
		if fileExists(p) {
			if err := exec.Command(p, "--app="+url, "--start-maximized").Start(); err == nil {
				return
			}
		}
	}
	openDefaultBrowser(url)
}

func openDefaultBrowser(url string) {
	_ = hiddenCmd("rundll32", "url.dll,FileProtocolHandler", url).Start()
}

func openExplorer(p string) {
	_ = exec.Command("explorer.exe", p).Start()
}

var (
	kernel32         = syscall.NewLazyDLL("kernel32.dll")
	procGetDrives    = kernel32.NewProc("GetLogicalDrives")
	procGetDriveType = kernel32.NewProc("GetDriveTypeW")
	procSetErrorMode = kernel32.NewProc("SetErrorMode")
	procCopyFile     = kernel32.NewProc("CopyFileW")
	procFileOp       = syscall.NewLazyDLL("shell32.dll").NewProc("SHFileOperationW")
)

func init() {
	// 빈 카드리더 등에 접근할 때 윈도우 오류 창이 뜨지 않게
	_, _, _ = procSetErrorMode.Call(0x0001 | 0x8000)
}

func listDrives() []string {
	var out []string
	mask, _, _ := procGetDrives.Call()
	for i := 0; i < 26; i++ {
		if mask&(1<<uint(i)) == 0 {
			continue
		}
		d := string(rune('A'+i)) + `:\`
		p, _ := syscall.UTF16PtrFromString(d)
		t, _, _ := procGetDriveType.Call(uintptr(unsafe.Pointer(p)))
		if t == 2 || t == 3 || t == 4 { // 이동식, 고정, 네트워크
			out = append(out, d)
		}
	}
	return out
}

func isHiddenDir(p string) bool {
	ptr, err := syscall.UTF16PtrFromString(p)
	if err != nil {
		return false
	}
	a, err := syscall.GetFileAttributes(ptr)
	if err != nil {
		return false
	}
	return a&(syscall.FILE_ATTRIBUTE_HIDDEN|syscall.FILE_ATTRIBUTE_SYSTEM) != 0
}

func hideFile(p string)   { setAttr(p, true) }
func unhideFile(p string) { setAttr(p, false) }

func setAttr(p string, hidden bool) {
	ptr, err := syscall.UTF16PtrFromString(p)
	if err != nil {
		return
	}
	a, err := syscall.GetFileAttributes(ptr)
	if err != nil {
		return
	}
	if hidden {
		a |= syscall.FILE_ATTRIBUTE_HIDDEN
	} else {
		a &^= syscall.FILE_ATTRIBUTE_HIDDEN
	}
	_ = syscall.SetFileAttributes(ptr, a)
}

type fileTimes struct{ C, A, M syscall.Filetime }

func getFileTimes(p string) (fileTimes, error) {
	fi, err := os.Stat(p)
	if err != nil {
		return fileTimes{}, err
	}
	d, ok := fi.Sys().(*syscall.Win32FileAttributeData)
	if !ok {
		return fileTimes{}, errors.New("no times")
	}
	return fileTimes{C: d.CreationTime, A: d.LastAccessTime, M: d.LastWriteTime}, nil
}

// 만든 날짜·수정한 날짜·액세스한 날짜를 원본과 똑같이
func setFileTimes(p string, t fileTimes) error {
	ptr, err := syscall.UTF16PtrFromString(p)
	if err != nil {
		return err
	}
	h, err := syscall.CreateFile(ptr, syscall.FILE_WRITE_ATTRIBUTES,
		syscall.FILE_SHARE_READ|syscall.FILE_SHARE_WRITE|syscall.FILE_SHARE_DELETE, nil,
		syscall.OPEN_EXISTING, syscall.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		return err
	}
	defer syscall.CloseHandle(h)
	return syscall.SetFileTime(h, &t.C, &t.A, &t.M)
}

// 탐색기로 복사한 것과 똑같이 복사 (파일에 붙은 표시와 날짜까지 그대로). 이미 있으면 실패
func copyPhoto(from, to string) error {
	f, err := syscall.UTF16PtrFromString(from)
	if err != nil {
		return err
	}
	t, err := syscall.UTF16PtrFromString(to)
	if err != nil {
		return err
	}
	if r, _, e := procCopyFile.Call(uintptr(unsafe.Pointer(f)), uintptr(unsafe.Pointer(t)), 1); r == 0 {
		return e
	}
	return nil
}

type shFileOp struct {
	hwnd     uintptr
	fn       uint32
	from, to *uint16
	flags    uint16
	aborted  int32
	names    uintptr
	title    *uint16
}

// 휴지통으로 보내기. 휴지통이 없는 드라이브(USB·네트워크)에서는 바로 지워져 버리므로 하지 않음
func recycleFiles(files []string) error {
	var list []uint16
	for _, f := range files {
		root, err := syscall.UTF16PtrFromString(filepath.VolumeName(f) + `\`)
		if err != nil {
			return err
		}
		if t, _, _ := procGetDriveType.Call(uintptr(unsafe.Pointer(root))); t != 3 {
			return errors.New("휴지통이 없는 드라이브")
		}
		u, err := syscall.UTF16FromString(f)
		if err != nil {
			return err
		}
		list = append(list, u...)
	}
	list = append(list, 0)
	// 삭제(3) · 되돌리기 가능(0x40) · 물어보지 않음(0x10) · 진행 창 없음(0x4) · 오류 창 없음(0x400) · 바로 지워질 것 같으면 경고(0x4000)
	op := shFileOp{fn: 3, from: &list[0], flags: 0x40 | 0x10 | 0x4 | 0x400 | 0x4000}
	if r, _, _ := procFileOp.Call(uintptr(unsafe.Pointer(&op))); r != 0 || op.aborted != 0 {
		return fmt.Errorf("SHFileOperation %#x", r)
	}
	return nil
}

func nativePickerAvailable() bool { return true }

// 윈도우 기본 폴더 선택 창 (PowerShell + WinForms)
func pickFolder(initial, title string, newDir bool) (string, error) {
	out := filepath.Join(os.TempDir(), "gpt_pick_"+itoa64(time.Now().UnixNano())+".txt")
	defer os.Remove(out)
	script := `
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Application]::EnableVisualStyles()
$f = New-Object System.Windows.Forms.FolderBrowserDialog
$f.Description = $env:GPT_TITLE
$f.ShowNewFolderButton = $env:GPT_NEW -eq '1'
if ($env:GPT_INIT -and (Test-Path -LiteralPath $env:GPT_INIT)) { $f.SelectedPath = $env:GPT_INIT }
$o = New-Object System.Windows.Forms.Form
$o.TopMost = $true; $o.ShowInTaskbar = $false; $o.Opacity = 0
$o.StartPosition = 'CenterScreen'; $o.Width = 10; $o.Height = 10
$o.Show(); $o.Activate()
$r = $f.ShowDialog($o)
$o.Close()
if ($r -eq [System.Windows.Forms.DialogResult]::OK) {
  [IO.File]::WriteAllText($env:GPT_OUT, $f.SelectedPath, (New-Object System.Text.UTF8Encoding($false)))
}
`
	if title == "" {
		title = "사진 폴더를 선택하세요"
	}
	allowNew := "0"
	if newDir {
		allowNew = "1"
	}
	u := utf16.Encode([]rune(script))
	b := make([]byte, len(u)*2)
	for i, v := range u {
		b[i*2], b[i*2+1] = byte(v), byte(v>>8)
	}
	cmd := hiddenCmd("powershell.exe", "-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden",
		"-EncodedCommand", base64.StdEncoding.EncodeToString(b))
	cmd.Env = append(os.Environ(), "GPT_INIT="+initial, "GPT_OUT="+out, "GPT_TITLE="+title, "GPT_NEW="+allowNew)
	if err := cmd.Run(); err != nil {
		return "", errors.New("폴더 선택 창을 열지 못했어요. 아래 목록에서 골라 주세요")
	}
	res, err := os.ReadFile(out)
	if err != nil {
		return "", nil // 취소
	}
	return strings.TrimSpace(string(res)), nil
}

func fatalBox(msg string) {
	user32 := syscall.NewLazyDLL("user32.dll")
	mb := user32.NewProc("MessageBoxW")
	t, _ := syscall.UTF16PtrFromString("사진 정리 도구")
	m, _ := syscall.UTF16PtrFromString(msg)
	_, _, _ = mb.Call(0, uintptr(unsafe.Pointer(m)), uintptr(unsafe.Pointer(t)), 0x10)
}
