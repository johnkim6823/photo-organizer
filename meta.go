package main

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"errors"
	"image"
	"io"
	"os"
	"regexp"
)

type imgInfo struct {
	W, H   int // 회전(EXIF Orientation) 반영한 크기
	RawW   int
	RawH   int
	Orient int
	Date   string
}

var errNotJPEG = errors.New("not a jpeg")

// 파일 앞부분만 읽어서 크기·방향·촬영 시각 파악
func readImageInfo(path string) (imgInfo, error) {
	f, err := os.Open(path)
	if err != nil {
		return imgInfo{}, err
	}
	defer f.Close()
	br := bufio.NewReaderSize(f, 64<<10)
	if b, _ := br.Peek(2); len(b) == 2 && b[0] == 0xFF && b[1] == 0xD8 {
		return readJPEGInfo(br)
	}
	cfg, _, err := image.DecodeConfig(br)
	if err != nil {
		return imgInfo{}, err
	}
	return imgInfo{W: cfg.Width, H: cfg.Height, RawW: cfg.Width, RawH: cfg.Height, Orient: 1}, nil
}

func readJPEGInfoBytes(b []byte) (imgInfo, error) {
	return readJPEGInfo(bufio.NewReader(bytes.NewReader(b)))
}

func readJPEGInfo(br *bufio.Reader) (imgInfo, error) {
	info := imgInfo{Orient: 1}
	var hdr [2]byte
	if _, err := io.ReadFull(br, hdr[:]); err != nil || hdr[0] != 0xFF || hdr[1] != 0xD8 {
		return info, errNotJPEG
	}
	for {
		c, err := br.ReadByte()
		if err != nil {
			return info, err
		}
		if c != 0xFF {
			continue
		}
		m, err := br.ReadByte()
		if err != nil {
			return info, err
		}
		for m == 0xFF {
			if m, err = br.ReadByte(); err != nil {
				return info, err
			}
		}
		if m == 0xD8 || m == 0x01 || (m >= 0xD0 && m <= 0xD7) {
			continue
		}
		if m == 0xD9 || m == 0xDA {
			break
		}
		var lb [2]byte
		if _, err := io.ReadFull(br, lb[:]); err != nil {
			return info, err
		}
		L := int(lb[0])<<8 | int(lb[1])
		if L < 2 {
			return info, errNotJPEG
		}
		n := L - 2
		isSOF := m >= 0xC0 && m <= 0xCF && m != 0xC4 && m != 0xC8 && m != 0xCC
		if m == 0xE1 || isSOF {
			buf := make([]byte, n)
			if _, err := io.ReadFull(br, buf); err != nil {
				return info, err
			}
			if isSOF && n >= 5 {
				info.RawH = int(buf[1])<<8 | int(buf[2])
				info.RawW = int(buf[3])<<8 | int(buf[4])
				break
			}
			if m == 0xE1 && len(buf) > 14 && string(buf[:6]) == "Exif\x00\x00" {
				o, d := parseExifBasics(buf[6:])
				if o >= 1 && o <= 8 {
					info.Orient = o
				}
				info.Date = d
			}
		} else if _, err := br.Discard(n); err != nil {
			return info, err
		}
	}
	info.W, info.H = info.RawW, info.RawH
	if info.Orient >= 5 && info.Orient <= 8 {
		info.W, info.H = info.RawH, info.RawW
	}
	if info.RawW == 0 {
		return info, errors.New("no SOF")
	}
	return info, nil
}

type tiffReader struct {
	t  []byte
	bo binary.ByteOrder
}

func newTiff(t []byte) *tiffReader {
	if len(t) < 8 {
		return nil
	}
	switch string(t[:2]) {
	case "II":
		return &tiffReader{t, binary.LittleEndian}
	case "MM":
		return &tiffReader{t, binary.BigEndian}
	}
	return nil
}

func (r *tiffReader) u16(o int) int {
	if o < 0 || o+2 > len(r.t) {
		return -1
	}
	return int(r.bo.Uint16(r.t[o:]))
}

func (r *tiffReader) u32(o int) int {
	if o < 0 || o+4 > len(r.t) {
		return -1
	}
	return int(r.bo.Uint32(r.t[o:]))
}

// 각 IFD 항목(태그 위치) 순회
func (r *tiffReader) entries(ifd int, fn func(tag, typ, cnt, e int)) int {
	n := r.u16(ifd)
	if n < 0 || n > 1000 {
		return -1
	}
	for k := 0; k < n; k++ {
		e := ifd + 2 + 12*k
		if e+12 > len(r.t) {
			return -1
		}
		fn(r.u16(e), r.u16(e+2), r.u32(e+4), e)
	}
	return ifd + 2 + 12*n // 다음 IFD 포인터 위치
}

func parseExifBasics(t []byte) (orient int, date string) {
	r := newTiff(t)
	if r == nil {
		return 0, ""
	}
	exifIFD := -1
	var dt0 string
	readStr := func(cnt, e int) string {
		off := e + 8
		if cnt > 4 {
			off = r.u32(e + 8)
		}
		if off < 0 || off+19 > len(t) {
			return ""
		}
		return string(t[off : off+19])
	}
	r.entries(r.u32(4), func(tag, typ, cnt, e int) {
		switch tag {
		case 0x0112:
			orient = r.u16(e + 8)
		case 0x8769:
			exifIFD = r.u32(e + 8)
		case 0x0132:
			dt0 = readStr(cnt, e)
		}
	})
	if exifIFD > 0 {
		r.entries(exifIFD, func(tag, typ, cnt, e int) {
			if tag == 0x9003 {
				date = readStr(cnt, e)
			}
		})
	}
	if date == "" {
		date = dt0
	}
	if !dateRe.MatchString(date) {
		date = ""
	}
	return
}

var dateRe = regexp.MustCompile(`^\d{4}:\d\d:\d\d \d\d:\d\d:\d\d$`)

/* ---------- 보정본에 원본 메타데이터 이식 ---------- */

type jseg struct {
	m    byte
	data []byte
}

func parseSegs(b []byte) ([]jseg, int, error) {
	if len(b) < 4 || b[0] != 0xFF || b[1] != 0xD8 {
		return nil, 0, errNotJPEG
	}
	var segs []jseg
	i := 2
	for i+4 <= len(b) {
		if b[i] != 0xFF {
			return nil, 0, errors.New("bad marker")
		}
		m := b[i+1]
		if m == 0xFF {
			i++
			continue
		}
		if m == 0xDA {
			return segs, i, nil
		}
		if m == 0xD8 || m == 0x01 || (m >= 0xD0 && m <= 0xD7) {
			i += 2
			continue
		}
		L := int(b[i+2])<<8 | int(b[i+3])
		if L < 2 || i+2+L > len(b) {
			return nil, 0, errors.New("bad length")
		}
		segs = append(segs, jseg{m, b[i+4 : i+2+L]})
		i += 2 + L
	}
	return nil, 0, errors.New("no SOS")
}

var xmpOrient1 = regexp.MustCompile(`tiff:Orientation="[2-8]"`)
var xmpOrient2 = regexp.MustCompile(`<tiff:Orientation>[2-8]</tiff:Orientation>`)

// 새 JPEG(브라우저에서 만든 보정본)에 원본의 EXIF/XMP/IPTC를 넣는다.
// 보정본 픽셀은 이미 똑바로 세워져 있으므로 Orientation=1, 크기 태그 갱신, 옛 미리보기 썸네일 제거.
func spliceMeta(newJ, orig []byte, noGPS ...bool) ([]byte, error) {
	dropGPS := len(noGPS) > 0 && noGPS[0]
	osegs, _, err := parseSegs(orig)
	if err != nil {
		return nil, err
	}
	nsegs, sos, err := parseSegs(newJ)
	if err != nil {
		return nil, err
	}
	w, h := 0, 0
	for _, sg := range nsegs {
		if sg.m >= 0xC0 && sg.m <= 0xCF && sg.m != 0xC4 && sg.m != 0xC8 && sg.m != 0xCC && len(sg.data) >= 5 {
			h = int(sg.data[1])<<8 | int(sg.data[2])
			w = int(sg.data[3])<<8 | int(sg.data[4])
		}
	}
	var out bytes.Buffer
	out.Write([]byte{0xFF, 0xD8})
	put := func(m byte, d []byte) {
		if len(d)+2 > 0xFFFF {
			return
		}
		out.Write([]byte{0xFF, m, byte((len(d) + 2) >> 8), byte(len(d) + 2)})
		out.Write(d)
	}
	for _, sg := range osegs {
		switch {
		case sg.m == 0xE1 && bytes.HasPrefix(sg.data, []byte("Exif\x00\x00")):
			d := patchExif(sg.data, w, h)
			if dropGPS {
				d = clearGPS(d)
			}
			put(0xE1, d)
		case sg.m == 0xE1 && bytes.HasPrefix(sg.data, []byte("http://ns.adobe.com/xap/1.0/\x00")):
			if dropGPS && bytes.Contains(sg.data, []byte("GPS")) {
				continue // 위치가 들어 있을 수 있는 XMP는 내보내기에서 뺌
			}
			d := xmpOrient1.ReplaceAll(sg.data, []byte(`tiff:Orientation="1"`))
			d = xmpOrient2.ReplaceAll(d, []byte(`<tiff:Orientation>1</tiff:Orientation>`))
			put(0xE1, d)
		case sg.m == 0xED: // IPTC
			put(0xED, sg.data)
		}
	}
	for _, sg := range nsegs {
		if sg.m == 0xE2 && bytes.HasPrefix(sg.data, []byte("ICC_PROFILE\x00")) {
			put(sg.m, sg.data) // 보정본의 색 프로필(sRGB)은 유지
			continue
		}
		if sg.m >= 0xE0 && sg.m <= 0xEF {
			continue // 그 밖에 브라우저가 넣은 APP 세그먼트는 버림
		}
		put(sg.m, sg.data)
	}
	out.Write(newJ[sos:])
	return out.Bytes(), nil
}

func patchExif(seg []byte, w, h int) []byte {
	d := append([]byte(nil), seg...)
	t := d[6:]
	r := newTiff(t)
	if r == nil {
		return d
	}
	exifIFD := -1
	set := func(e, typ, v int) {
		if v <= 0 {
			return
		}
		if typ == 3 && v <= 0xFFFF {
			r.bo.PutUint16(t[e+8:], uint16(v))
		} else if typ == 4 {
			r.bo.PutUint32(t[e+8:], uint32(v))
		}
	}
	next := r.entries(r.u32(4), func(tag, typ, cnt, e int) {
		switch tag {
		case 0x0112:
			if typ == 3 {
				r.bo.PutUint16(t[e+8:], 1)
			}
		case 0x8769:
			exifIFD = r.u32(e + 8)
		case 0x0100:
			set(e, typ, w)
		case 0x0101:
			set(e, typ, h)
		}
	})
	if next > 0 && next+4 <= len(t) {
		r.bo.PutUint32(t[next:], 0) // IFD1(옛 썸네일) 연결 끊기
	}
	if exifIFD > 0 {
		r.entries(exifIFD, func(tag, typ, cnt, e int) {
			switch tag {
			case 0xA002:
				set(e, typ, w)
			case 0xA003:
				set(e, typ, h)
			case 0xA001: // ColorSpace: 보정본은 sRGB
				if typ == 3 {
					r.bo.PutUint16(t[e+8:], 1)
				}
			}
		})
	}
	return d
}

// GPS IFD의 항목 수를 0으로 만들고 값 영역을 지워서 위치 정보 제거
func clearGPS(seg []byte) []byte {
	d := append([]byte(nil), seg...)
	t := d[6:]
	r := newTiff(t)
	if r == nil {
		return d
	}
	gps := -1
	r.entries(r.u32(4), func(tag, typ, cnt, e int) {
		if tag == 0x8825 {
			gps = r.u32(e + 8)
		}
	})
	if gps <= 0 {
		return d
	}
	end := r.entries(gps, func(tag, typ, cnt, e int) {
		sizes := map[int]int{1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8, 12: 8}
		n := sizes[typ] * cnt
		if n > 4 {
			off := r.u32(e + 8)
			if off > 0 && off+n <= len(t) {
				for i := off; i < off+n; i++ {
					t[i] = 0
				}
			}
		}
		for i := e; i < e+12; i++ {
			t[i] = 0
		}
	})
	if end > 0 && gps+2 <= len(t) {
		r.bo.PutUint16(t[gps:], 0)
	}
	return d
}
