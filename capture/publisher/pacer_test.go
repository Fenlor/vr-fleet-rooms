package main

import (
	"testing"
	"time"

	"github.com/pion/rtp"
)

func TestGroupsSmallFrameGoesAtOnce(t *testing.T) {
	if n, gap := groups(10, 16, 10*time.Millisecond, time.Millisecond); n != 10 || gap != 0 {
		t.Fatalf("got %d, %v", n, gap)
	}
}

func TestGroupsSpreadsLargeFrameWithinBudget(t *testing.T) {
	// A ~300 KB keyframe (250 packets) at 72 fps: 0.7 x 13.9 ms ~ 9.7 ms budget, groups >= 1 ms apart.
	per, gap := groups(250, 16, 9700*time.Microsecond, time.Millisecond)
	g := (250 + per - 1) / per
	if g < 2 || g > 9 || gap < time.Millisecond || time.Duration(g)*gap > 9700*time.Microsecond {
		t.Fatalf("per=%d gap=%v groups=%d", per, gap, g)
	}
	// 40 packets: only as many groups as needed (16 per group -> 3).
	if per, _ := groups(40, 16, 9700*time.Microsecond, time.Millisecond); (40+per-1)/per != 3 {
		t.Fatalf("40 packets: per=%d", per)
	}
}

func TestPacerTimestampsSequenceAndMarker(t *testing.T) {
	var got []*rtp.Packet
	var at []time.Time
	p := newPacer(func(pkt *rtp.Packet) error { got = append(got, pkt); at = append(at, time.Now()); return nil })
	big := append([]byte{0, 0, 0, 1, 0x65, 0x88}, make([]byte, 250*1200)...) // one IDR NAL, ~250 packets
	if err := p.send(big, 14*time.Millisecond); err != nil {
		t.Fatal(err)
	}
	n := len(got)
	if n < 200 {
		t.Fatalf("only %d packets", n)
	}
	for i, pkt := range got {
		if pkt.Timestamp != got[0].Timestamp || pkt.SequenceNumber != got[0].SequenceNumber+uint16(i) || pkt.Marker != (i == n-1) {
			t.Fatalf("packet %d: ts %d seq %d marker %v", i, pkt.Timestamp, pkt.SequenceNumber, pkt.Marker)
		}
	}
	spread := at[n-1].Sub(at[0])
	if spread < 4*time.Millisecond || spread > 25*time.Millisecond {
		t.Fatalf("frame spread over %v", spread)
	}
	// Next frame 14 ms later: timestamp advances by 14 ms of the 90 kHz clock.
	first := got[0].Timestamp
	got = nil
	if err := p.send([]byte{0, 0, 0, 1, 0x41, 0x9a, 1, 2}, 14*time.Millisecond); err != nil {
		t.Fatal(err)
	}
	if d := got[0].Timestamp - first; d != 1260 {
		t.Fatalf("timestamp advanced %d, want 1260", d)
	}
}
