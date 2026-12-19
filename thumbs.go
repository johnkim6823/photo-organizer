package main

import (
	"bufio"
	"bytes"
	"crypto/sha1"
	"encoding/hex"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	_ "image/png"
	"log"
	"os"
	"path/filepath"
	"sort"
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
	s.thumbSem <- struct{}{}
	defer func() { <-s.thumbSem }()
	if b, err := os.ReadFile(cache); err == nil {
		return b, nil
	}
	b, err := makeThumb(src)
	if err != nil {
		return nil, err
	}
	_ = os.MkdirAll(dir, 0o755)
	_ = os.WriteFile(cache, b, 0o644)
	return b, nil
}

func makeThumb(path string) ([]byte, error) {
	info, _ := readImageInfo(path)
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	img, _, err := image.Decode(bufio.NewReaderSize(f, 256<<10))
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
	for x := 0; x < W; x++ {
		xmap[x] = x * ow / W
	}
	if yc, ok := src.(*image.YCbCr); ok {
		for y := 0; y < H; y++ {
			row := (y * oh / H) * ow
			yo := y * yc.YStride
			var crow int
			switch yc.SubsampleRatio {
			case image.YCbCrSubsampleRatio420, image.YCbCrSubsampleRatio440:
				crow = (y / 2) * yc.CStride
			default:
				crow = y * yc.CStride
			}
			for x := 0; x < W; x++ {
				var ci int
				switch yc.SubsampleRatio {
				case image.YCbCrSubsampleRatio420, image.YCbCrSubsampleRatio422:
					ci = crow + x/2
				case image.YCbCrSubsampleRatio411:
					ci = crow + x/4
				case image.YCbCrSubsampleRatio410:
					ci = (y/2)*yc.CStride + x/4
				default:
					ci = crow + x
				}
				o := row + xmap[x]
				sy[o] += uint32(yc.Y[yo+x])
				scb[o] += uint32(yc.Cb[ci])
				scr[o] += uint32(yc.Cr[ci])
				cnt[o]++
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
