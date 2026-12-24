//go:build !windows

package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"time"
)

func appDataDir() string {
	if d := os.Getenv("GPT_DATA"); d != "" {
		return d
	}
	d, _ := os.UserCacheDir()
	return filepath.Join(d, "GunplaPhotoTool")
}

func openAppWindow(url string)      { fmt.Println("open:", url) }
func openDefaultBrowser(url string) { _ = exec.Command("xdg-open", url).Start() }
func openExplorer(p string)         {}
func listDrives() []string          { return []string{"/"} }
func isHiddenDir(p string) bool     { return false }
func hideFile(p string)             {}
func unhideFile(p string)           {}
func nativePickerAvailable() bool   { return false }
func fatalBox(msg string)           { fmt.Fprintln(os.Stderr, msg) }

type fileTimes struct{ A, M time.Time }

func getFileTimes(p string) (fileTimes, error) {
	fi, err := os.Stat(p)
	if err != nil {
		return fileTimes{}, err
	}
	return fileTimes{A: fi.ModTime(), M: fi.ModTime()}, nil
}

func copyPhoto(from, to string) error { return copyFile(from, to) }

func recycleFiles(files []string) error { return errors.New("휴지통을 쓸 수 없어요") }

func setFileTimes(p string, t fileTimes) error { return os.Chtimes(p, t.A, t.M) }

func pickFolder(initial, title string, newDir bool) (string, error) {
	return "", errors.New("이 환경에서는 폴더 선택 창을 쓸 수 없어요")
}
