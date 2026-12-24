package main

import (
	"bytes"
	"crypto/sha1"
	"encoding/hex"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	_ "image/png"
	"log"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"sync/atomic"
	"time"
)

const thumbMax = 560

func (s *Server) thumbnail(p string) ([]byte, error) {
	src := p
	var stamp int64
	if e, ok := s.edits.Get(p); ok {
		src, stamp = e.File, e.Stamp
	}
	fi, err := os.Stat(src)
	if err != nil {
		return nil, err
	}
	// 이름(번호)이 바뀌어도 다시 만들지 않도록 번호를 뺀 이름·크기·수정시각으로 구분
	h := sha1.Sum([]byte(fmt.Sprintf("%s|%d|%d|%d|v3", normKey(stripNum(filepath.Base(src))), fi.Size(), fi.ModTime().UnixNano(), stamp)))
	dir := filepath.Join(s.dataDir, "thumbs")
	cache := filepath.Join(dir, hex.EncodeToString(h[:10])+".jpg")
	if b, err := os.ReadFile(cache); err == nil {
		return b, nil
	}
	return s.thumbRun.do(cache, func() ([]byte, error) {
		if b, err := os.ReadFile(cache); err == nil {
			return b, nil
		}
		data, err := s.photos.get(src, 0) // 오래 걸릴 수 있으니 차례(thumbSem)를 잡기 전에 읽음
		if err != nil {
			return nil, err
		}
		s.thumbSem <- struct{}{}
		defer func() { <-s.thumbSem }()
		b, err := makeThumbFrom(data)
		if err != nil {
			return nil, err
		}
		_ = os.MkdirAll(dir, 0o755)
		_ = os.WriteFile(cache, b, 0o644)
		return b, nil
	})
}

// 같은 미리보기를 화면과 '미리 만들기'가 동시에 달라고 하면 한 번만 만들고 결과를 나눠 씀
type thumbFlight struct {
	mu sync.Mutex
	m  map[string]*thumbCall
}
type thumbCall struct {
	done chan struct{}
	b    []byte
	err  error
}

func (t *thumbFlight) do(key string, f func() ([]byte, error)) ([]byte, error) {
	t.mu.Lock()
	if c, ok := t.m[key]; ok {
		t.mu.Unlock()
		<-c.done
		return c.b, c.err
	}
	if t.m == nil {
		t.m = map[string]*thumbCall{}
	}
	c := &thumbCall{done: make(chan struct{}), err: errors.New("미리보기를 만들지 못했어요")}
	t.m[key] = c
	t.mu.Unlock()
	defer func() {
		t.mu.Lock()
		delete(t.m, key)
		t.mu.Unlock()
		close(c.done)
	}()
	c.b, c.err = f()
	return c.b, c.err
}

// 연 폴더의 미리보기를 뒤에서 차례로 만들어 둠 → 아래로 내려도 바로 보임. 다른 폴더를 열거나 저장하면 멈춤.
// 화면이 기다리는 미리보기가 있으면(thumbWant) 그것이 끝날 때까지 쉼
func (s *Server) warmThumbs(paths []string) {
	gen := s.warmGen.Add(1)
	stopped := func() bool { return s.warmGen.Load() != gen || atomic.LoadInt32(&s.busy) > 0 }
	go func() {
		time.Sleep(400 * time.Millisecond) // 화면에 보이는 것부터 달라고 할 시간
		// 먼저 사진 파일을 읽어 둠 (0.1~0.2초면 끝남) → 나중에 백신이 검사하느라 막아도 바로 보여 줄 수 있음
		_ = eachFile(len(paths), func(i int) error {
			if !stopped() && !s.photos.full() {
				src := paths[i]
				if e, ok := s.edits.Get(src); ok {
					src = e.File
				}
				_, _ = s.photos.get(src, 2*time.Second)
			}
			return nil
		})
		var next atomic.Int64
		for w := 0; w < max(1, cap(s.thumbSem)/2); w++ {
			go func() {
				for {
					for s.thumbWant.Load() > 0 && !stopped() {
						time.Sleep(15 * time.Millisecond)
					}
					i := int(next.Add(1)) - 1
					if i >= len(paths) || stopped() {
						return
					}
					_, _ = s.thumbnail(paths[i])
				}
			}()
		}
	}()
}

func makeThumb(path string) ([]byte, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	return makeThumbFrom(data)
}

func makeThumbFrom(data []byte) ([]byte, error) {
	info, _ := readJPEGInfoBytes(data) // JPEG가 아니면 방향 정보 없음
	img, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, fmt.Errorf("미리보기를 만들 수 없는 형식이에요")
	}
	small := downscale(img, thumbMax)
	small = orient(small, info.Orient)
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, small, &jpeg.Options{Quality: 82}); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// 면적 평균 축소 (YCbCr는 평면 그대로 평균 후 RGB 변환 → 빠름)
func downscale(src image.Image, maxSide int) *image.RGBA {
	b := src.Bounds()
	W, H := b.Dx(), b.Dy()
	ow, oh := W, H
	if W >= H && W > maxSide {
		ow, oh = maxSide, max(1, H*maxSide/W)
	} else if H > W && H > maxSide {
		ow, oh = max(1, W*maxSide/H), maxSide
	}
	n := ow * oh
	sy, scb, scr, cnt := make([]uint32, n), make([]uint32, n), make([]uint32, n), make([]uint32, n)
	xmap := make([]int, W)
	xs := make([]int, ow+1) // 결과 한 칸이 맡는 원본 가로 범위: xs[o] ~ xs[o+1]
	for x := W - 1; x >= 0; x-- {
		xmap[x] = x * ow / W
		xs[xmap[x]] = x
	}
	xs[ow] = W
	if yc, ok := src.(*image.YCbCr); ok {
		sx, sy2 := uint(0), 0 // 색 평면이 가로·세로로 얼마나 줄어 있는지
		switch yc.SubsampleRatio {
		case image.YCbCrSubsampleRatio420:
			sx, sy2 = 1, 1
		case image.YCbCrSubsampleRatio422:
			sx = 1
		case image.YCbCrSubsampleRatio440:
			sy2 = 1
		case image.YCbCrSubsampleRatio411:
			sx = 2
		case image.YCbCrSubsampleRatio410:
			sx, sy2 = 2, 1
		}
		for y := 0; y < H; y++ {
			row := (y * oh / H) * ow
			yr := yc.Y[y*yc.YStride:][:W]
			c0 := (y >> sy2) * yc.CStride
			br, rr := yc.Cb[c0:], yc.Cr[c0:]
			for o := 0; o < ow; o++ {
				a, z := xs[o], xs[o+1]
				var ty, tb, tr uint32
				for _, v := range yr[a:z] {
					ty += uint32(v)
				}
				for x := a; x < z; {
					c := x >> sx
					e := min((c+1)<<sx, z)
					k := uint32(e - x)
					tb += uint32(br[c]) * k
					tr += uint32(rr[c]) * k
					x = e
				}
				q := row + o
				sy[q] += ty
				scb[q] += tb
				scr[q] += tr
				cnt[q] += uint32(z - a)
			}
		}
		out := image.NewRGBA(image.Rect(0, 0, ow, oh))
		for i := 0; i < n; i++ {
			c := cnt[i]
			if c == 0 {
				c = 1
			}
			r, g, bb := color.YCbCrToRGB(uint8(sy[i]/c), uint8(scb[i]/c), uint8(scr[i]/c))
			out.Pix[i*4], out.Pix[i*4+1], out.Pix[i*4+2], out.Pix[i*4+3] = r, g, bb, 255
		}
		return out
	}
	// 일반 경로 (PNG 등)
	sa := make([]uint32, n)
	for y := 0; y < H; y++ {
		row := (y * oh / H) * ow
		for x := 0; x < W; x++ {
			r, g, bb, a := src.At(b.Min.X+x, b.Min.Y+y).RGBA()
			o := row + xmap[x]
			sy[o] += r >> 8
			scb[o] += g >> 8
			scr[o] += bb >> 8
			sa[o] += a >> 8
			cnt[o]++
		}
	}
	out := image.NewRGBA(image.Rect(0, 0, ow, oh))
	for i := 0; i < n; i++ {
		c := cnt[i]
		if c == 0 {
			c = 1
		}
		// 투명 부분은 흰 바탕 위에
		a := sa[i] / c
		bl := func(v uint32) uint8 { return uint8((v/c*a + 255*(255-a)) / 255) }
		out.Pix[i*4], out.Pix[i*4+1], out.Pix[i*4+2], out.Pix[i*4+3] = bl(sy[i]), bl(scb[i]), bl(scr[i]), 255
	}
	return out
}

// EXIF Orientation 적용
func orient(src *image.RGBA, o int) *image.RGBA {
	if o <= 1 || o > 8 {
		return src
	}
	W, H := src.Bounds().Dx(), src.Bounds().Dy()
	dw, dh := W, H
	if o >= 5 {
		dw, dh = H, W
	}
	dst := image.NewRGBA(image.Rect(0, 0, dw, dh))
	for y := 0; y < H; y++ {
		for x := 0; x < W; x++ {
			var dx, dy int
			switch o {
			case 2:
				dx, dy = W-1-x, y
			case 3:
				dx, dy = W-1-x, H-1-y
			case 4:
				dx, dy = x, H-1-y
			case 5:
				dx, dy = y, x
			case 6:
				dx, dy = H-1-y, x
			case 7:
				dx, dy = H-1-y, W-1-x
			case 8:
				dx, dy = y, W-1-x
			}
			si, di := y*src.Stride+x*4, dy*dst.Stride+dx*4
			copy(dst.Pix[di:di+4], src.Pix[si:si+4])
		}
	}
	return dst
}

// 썸네일 캐시가 500MB를 넘으면 오래된 것부터 지워서 300MB로 줄임
func pruneThumbs(dir string) {
	ents, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	type f struct {
		p string
		n int64
		t int64
	}
	var fs []f
	var total int64
	for _, e := range ents {
		if fi, err := e.Info(); err == nil && !fi.IsDir() {
			fs = append(fs, f{filepath.Join(dir, e.Name()), fi.Size(), fi.ModTime().UnixNano()})
			total += fi.Size()
		}
	}
	if total <= 500<<20 {
		return
	}
	sort.Slice(fs, func(i, j int) bool { return fs[i].t < fs[j].t })
	removed := 0
	for _, x := range fs {
		if total <= 300<<20 {
			break
		}
		if os.Remove(x.p) == nil {
			total -= x.n
			removed++
		}
	}
	log.Printf("thumb cache pruned: %d files", removed)
}
