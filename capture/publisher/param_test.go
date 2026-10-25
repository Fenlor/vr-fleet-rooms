package main

import (
	"bytes"
	"testing"
)

func nal(t byte, body ...byte) []byte { return append([]byte{0, 0, 0, 1, t}, body...) }

func TestExtractNALs(t *testing.T) {
	frame := bytes.Join([][]byte{nal(0x67, 1, 2), nal(0x68, 3), nal(0x65, 9, 9, 9)}, nil)
	got := extractNALs(frame, 7, 8)
	want := bytes.Join([][]byte{nal(0x67, 1, 2), nal(0x68, 3)}, nil)
	if !bytes.Equal(got, want) {
		t.Fatalf("got %x want %x", got, want)
	}
	if extractNALs(nal(0x41, 1), 7, 8) != nil {
		t.Fatal("P-frame has no parameter sets")
	}
}

func TestSplitAccessUnitsMultiSlice(t *testing.T) {
	// SPS, PPS, IDR in two slices (first_mb 0 then non-zero), then a P frame.
	stream := bytes.Join([][]byte{
		nal(0x67, 1), nal(0x68, 2),
		nal(0x65, 0x80), nal(0x65, 0x40), // first_mb_in_slice = 0, then != 0
		nal(0x41, 0x80),
	}, nil)
	out := make(chan []byte, 4)
	_ = splitAccessUnits(bytes.NewReader(stream), out)
	close(out)
	var frames [][]byte
	for f := range out {
		frames = append(frames, f)
	}
	if len(frames) != 2 {
		t.Fatalf("want 2 frames, got %d", len(frames))
	}
	if !hasNAL(frames[0], 7) || !hasNAL(frames[0], 5) || hasNAL(frames[0], 1) {
		t.Fatalf("first frame should be SPS+PPS+IDR slices: %x", frames[0])
	}
}
