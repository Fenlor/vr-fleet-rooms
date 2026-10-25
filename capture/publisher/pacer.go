package main

import (
	"math/rand/v2"
	"time"

	"github.com/pion/rtp"
	"github.com/pion/rtp/codecs"
)

// pacer turns H.264 frames into RTP packets and sends a large frame in a few groups spread over
// most of one frame interval, instead of all at once.
//
// The LiveKit SDK's WriteSample packetizes a frame and writes every packet back to back. A
// keyframe or a frame after a sudden change can be 200-300 KB (~250 packets); sent in one burst,
// part of it was lost on the way to LiveKit (5 Oct: 111 packets in one second on Windows), and the
// browser then dropped frames and stalled until the next keyframe.
type pacer struct {
	write     func(*rtp.Packet) error
	payloader codecs.H264Payloader
	seq       uint16
	ts        uint32
	started   bool
	// Fraction of the frame interval to spread a frame over, and the most it may take.
	budgetFrac float64
	maxBudget  time.Duration
	// Groups are at least this far apart (timer resolution), and a frame of this many packets
	// or fewer goes in one group.
	minGap     time.Duration
	smallFrame int
}

const (
	rtpMTU       = 1200 // as the LiveKit SDK
	rtpHeaderLen = 12
	clockRate    = 90000
)

func newPacer(write func(*rtp.Packet) error) *pacer {
	return &pacer{
		write:      write,
		seq:        uint16(rand.Uint32()),
		ts:         rand.Uint32(),
		budgetFrac: 0.7,
		maxBudget:  20 * time.Millisecond,
		minGap:     time.Millisecond,
		smallFrame: 16,
	}
}

// groups splits n packets into groups to send `gap` apart within `budget`.
func groups(n, smallFrame int, budget, minGap time.Duration) (perGroup int, gap time.Duration) {
	if n <= smallFrame || budget < 2*minGap {
		return n, 0
	}
	g := int(budget / minGap)
	if need := (n + smallFrame - 1) / smallFrame; need < g {
		g = need
	}
	if g < 2 {
		return n, 0
	}
	return (n + g - 1) / g, budget / time.Duration(g)
}

// send writes one frame (Annex B) that arrived `sinceLast` after the previous one.
func (p *pacer) send(frame []byte, sinceLast time.Duration) error {
	if p.started {
		p.ts += uint32(sinceLast.Seconds() * clockRate)
	}
	p.started = true
	payloads := p.payloader.Payload(rtpMTU-rtpHeaderLen, frame)
	if len(payloads) == 0 {
		return nil // e.g. only SPS/PPS: the payloader holds them for the next frame
	}
	budget := time.Duration(float64(sinceLast) * p.budgetFrac)
	if budget > p.maxBudget {
		budget = p.maxBudget
	}
	perGroup, gap := groups(len(payloads), p.smallFrame, budget, p.minGap)

	start := time.Now()
	var firstErr error
	for i, payload := range payloads {
		if gap > 0 && i > 0 && i%perGroup == 0 {
			time.Sleep(time.Until(start.Add(time.Duration(i/perGroup) * gap)))
		}
		pkt := &rtp.Packet{
			Header: rtp.Header{
				Version:        2,
				Marker:         i == len(payloads)-1,
				SequenceNumber: p.seq,
				Timestamp:      p.ts,
				// SSRC and payload type are set per subscriber binding by pion.
			},
			Payload: payload,
		}
		p.seq++
		if err := p.write(pkt); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}
