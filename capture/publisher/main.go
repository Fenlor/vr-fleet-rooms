// Command publisher sends one headset's raw H.264 (Annex B, as `adb exec-out screenrecord
// --output-format=h264 -` produces) to LiveKit as a video track, without re-encoding.
//
// screenrecord's stream carries no timestamps, so each frame is timestamped by when it arrives:
// the frame rate the dashboard sees is the rate the headset actually produced.
//
//	adb -s IP:5555 exec-out screenrecord ... - | publisher -identity cap-d_123 -track d_123
//	publisher -file test.h264 -fps 72 -identity sim-1 -track sim-1   # recorded footage, looped
//
// Stats go to stdout as one JSON line every -stats interval; logs go to stderr.
package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"os/signal"
	"sync/atomic"
	"time"

	"github.com/livekit/protocol/livekit"
	lksdk "github.com/livekit/server-sdk-go/v2"
	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
	"github.com/pion/webrtc/v4/pkg/media/h264reader"
)

func env(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

type stats struct {
	frames, bytes, keyframes atomic.Int64
}

func main() {
	url := flag.String("url", env("LIVEKIT_URL", "ws://127.0.0.1:7880"), "LiveKit server URL")
	room := flag.String("room", "fleet", "LiveKit room")
	identity := flag.String("identity", "", "participant identity (e.g. cap-<deviceId>)")
	trackName := flag.String("track", "", "track name (the device id)")
	file := flag.String("file", "", "loop this Annex-B .h264 file instead of reading stdin")
	fps := flag.Float64("fps", 72, "frame rate to pace -file at")
	every := flag.Duration("stats", 5*time.Second, "stats interval")
	meta := flag.String("meta", "", `participant metadata (JSON), e.g. {"crop":"device"}`)
	paced := flag.Bool("pace", true, "spread large frames over most of a frame interval instead of one burst (pacer.go)")
	flag.Parse()
	if *identity == "" || *trackName == "" {
		log.Fatal("-identity and -track are required")
	}
	key, secret := os.Getenv("LIVEKIT_API_KEY"), os.Getenv("LIVEKIT_API_SECRET")
	if key == "" || secret == "" {
		log.Fatal("set LIVEKIT_API_KEY and LIVEKIT_API_SECRET")
	}

	var src io.Reader = bufio.NewReaderSize(os.Stdin, 1<<20)
	if *file != "" {
		data, err := os.ReadFile(*file)
		if err != nil {
			log.Fatal(err)
		}
		src = &loopReader{data: data}
	}

	frames := make(chan []byte, 8)
	go func() {
		err := splitAccessUnits(src, frames)
		if err != nil && !errors.Is(err, io.EOF) {
			log.Printf("input: %v", err)
		}
		close(frames)
	}()

	// Wait for the first SPS so the track can advertise the real H.264 profile.
	var first []byte
	for f := range frames {
		if hasNAL(f, 7) {
			first = f
			break
		}
	}
	if first == nil {
		log.Fatal("input ended before any SPS")
	}
	profile := profileLevelID(first)
	log.Printf("H.264 profile-level-id %s", profile)

	r, err := lksdk.ConnectToRoom(*url, lksdk.ConnectInfo{
		APIKey: key, APISecret: secret, RoomName: *room,
		ParticipantIdentity: *identity, ParticipantName: *trackName, ParticipantMetadata: *meta,
	}, lksdk.NewRoomCallback(), lksdk.WithAutoSubscribe(false))
	if err != nil {
		log.Fatalf("connect: %v", err)
	}
	defer r.Disconnect()

	track, err := lksdk.NewLocalSampleTrack(webrtc.RTPCodecCapability{
		MimeType:    webrtc.MimeTypeH264,
		ClockRate:   90000,
		SDPFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=" + profile,
	})
	if err != nil {
		log.Fatalf("track: %v", err)
	}
	if _, err := r.LocalParticipant.PublishTrack(track, &lksdk.TrackPublicationOptions{
		Name: *trackName, Source: livekit.TrackSource_SCREEN_SHARE,
	}); err != nil {
		log.Fatalf("publish: %v", err)
	}
	log.Printf("publishing %s to room %s as %s", *trackName, *room, *identity)

	var st stats
	go report(&st, *every)
	p := newPacer(func(pkt *rtp.Packet) error { return track.WriteRTP(pkt, nil) })

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt)

	pace := time.Duration(0)
	if *file != "" {
		pace = time.Duration(float64(time.Second) / *fps)
	}
	last := time.Now()
	// Android's encoder sends SPS/PPS once, before the first frame; later keyframes don't repeat
	// them. LiveKit starts a new subscriber at a keyframe it recognises by its SPS, so without this a
	// dashboard that joins mid-stream never gets a picture. Keep the latest SPS/PPS and put them in
	// front of every IDR frame that lacks them.
	var paramSets []byte
	write := func(f []byte) {
		if ps := extractNALs(f, 7, 8); len(ps) > 0 {
			paramSets = ps
		} else if hasNAL(f, 5) && paramSets != nil {
			f = append(bytes.Clone(paramSets), f...)
		}
		now := time.Now()
		d := now.Sub(last)
		if d <= 0 || d > time.Second {
			d = time.Second / 72
		}
		last = now
		var err error
		if *paced {
			err = p.send(f, d)
		} else {
			err = track.WriteSample(media.Sample{Data: f, Duration: d}, nil)
		}
		if err != nil {
			log.Printf("write: %v", err)
		}
		st.frames.Add(1)
		st.bytes.Add(int64(len(f)))
		if hasNAL(f, 5) {
			st.keyframes.Add(1)
		}
	}
	write(first)
	next := time.Now()
	for {
		select {
		case <-stop:
			return
		case f, ok := <-frames:
			if !ok {
				log.Printf("input ended")
				return
			}
			if pace > 0 {
				next = next.Add(pace)
				time.Sleep(time.Until(next))
			}
			write(f)
		}
	}
}

// report prints frames/s, kbit/s and keyframes per interval as JSON lines.
func report(st *stats, every time.Duration) {
	enc := json.NewEncoder(os.Stdout)
	for range time.Tick(every) {
		secs := every.Seconds()
		_ = enc.Encode(map[string]any{
			"at":        time.Now().Format(time.RFC3339),
			"fps":       float64(st.frames.Swap(0)) / secs,
			"kbps":      float64(st.bytes.Swap(0)) * 8 / 1000 / secs,
			"keyframes": st.keyframes.Swap(0),
		})
	}
}

var startCode = []byte{0, 0, 0, 1}

// splitAccessUnits groups NAL units into whole frames (access units), handling frames made of
// several slices. A frame is complete when the next one starts: a slice with first_mb_in_slice == 0,
// or an AUD/SPS/PPS/SEI after a slice. That holds each frame back by one frame interval (~14 ms at
// 72 fps), small next to screenrecord's own latency.
func splitAccessUnits(r io.Reader, out chan<- []byte) error {
	rd, err := h264reader.NewReader(r)
	if err != nil {
		return err
	}
	var au bytes.Buffer
	hasSlice := false
	flush := func() {
		if au.Len() > 0 && hasSlice {
			out <- bytes.Clone(au.Bytes())
		}
		au.Reset()
		hasSlice = false
	}
	for {
		nal, err := rd.NextNAL()
		if err != nil {
			flush()
			return err
		}
		if len(nal.Data) < 2 {
			continue
		}
		t := nal.Data[0] & 0x1f
		isSlice := t == 1 || t == 5
		// first_mb_in_slice is the first ue(v) in the slice header; 0 is coded as a single 1 bit.
		startsFrame := (isSlice && nal.Data[1]&0x80 != 0) || (!isSlice && (t == 6 || t == 7 || t == 8 || t == 9))
		if startsFrame && hasSlice {
			flush()
		}
		au.Write(startCode)
		au.Write(nal.Data)
		if isSlice {
			hasSlice = true
		}
	}
}

// extractNALs returns the NAL units of the given types from an Annex-B frame (with start codes).
func extractNALs(frame []byte, types ...byte) []byte {
	var out []byte
	starts := []int{}
	for i := 0; i+3 < len(frame); i++ {
		if frame[i] == 0 && frame[i+1] == 0 && frame[i+2] == 0 && frame[i+3] == 1 {
			starts = append(starts, i)
		}
	}
	for n, s := range starts {
		end := len(frame)
		if n+1 < len(starts) {
			end = starts[n+1]
		}
		if s+4 >= end {
			continue
		}
		t := frame[s+4] & 0x1f
		for _, want := range types {
			if t == want {
				out = append(out, frame[s:end]...)
				break
			}
		}
	}
	return out
}

// hasNAL reports whether an Annex-B frame contains a NAL unit of type t.
func hasNAL(frame []byte, t byte) bool {
	for i := 0; i+4 < len(frame); i++ {
		if frame[i] == 0 && frame[i+1] == 0 && frame[i+2] == 0 && frame[i+3] == 1 && frame[i+4]&0x1f == t {
			return true
		}
	}
	return false
}

// profileLevelID reads profile_idc, constraint flags and level_idc from the frame's SPS.
func profileLevelID(frame []byte) string {
	for i := 0; i+7 < len(frame); i++ {
		if frame[i] == 0 && frame[i+1] == 0 && frame[i+2] == 0 && frame[i+3] == 1 && frame[i+4]&0x1f == 7 {
			return fmt.Sprintf("%02x%02x%02x", frame[i+5], frame[i+6], frame[i+7])
		}
	}
	return "42e01f"
}

// loopReader replays a byte slice forever (for recorded test footage).
type loopReader struct {
	data []byte
	pos  int
}

func (l *loopReader) Read(p []byte) (int, error) {
	if len(l.data) == 0 {
		return 0, io.EOF
	}
	n := copy(p, l.data[l.pos:])
	l.pos += n
	if l.pos >= len(l.data) {
		l.pos = 0
	}
	return n, nil
}
