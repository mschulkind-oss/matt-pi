// Package cdp is the profiler's DevTools Protocol client: the inspector's HTTP
// discovery endpoint and a minimal RFC 6455 WebSocket client for the handful of
// `Profiler` and `Runtime` calls the MVP makes.
//
// It is hand-written against the standard library on purpose. Which CDP client
// library the tool should depend on is OQ-PP4, and that decision is deliberately left
// open; four domains are used, so a minimal client keeps every call reviewable and
// adds no dependency to decide about.
package cdp

import (
	"crypto/rand"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"io"
)

const wsGUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

const (
	opContinuation = 0x0
	opText         = 0x1
	opBinary       = 0x2
	opClose        = 0x8
	opPing         = 0x9
	opPong         = 0xA
)

// acceptKey is the server's handshake proof, recomputed from the key we sent. A
// mismatch means the peer is not speaking RFC 6455.
func acceptKey(secWebSocketKey string) string {
	sum := sha1.Sum([]byte(secWebSocketKey + wsGUID))
	return base64.StdEncoding.EncodeToString(sum[:])
}

func newKey() (string, error) {
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(raw[:]), nil
}

// wsFrame is one decoded WebSocket frame.
type wsFrame struct {
	fin     bool
	opcode  byte
	payload []byte
}

// encodeClientFrame builds one complete, masked client frame. A client MUST mask
// (RFC 6455 §5.1), and the inspector rejects an unmasked frame.
func encodeClientFrame(opcode byte, payload []byte) []byte {
	out := make([]byte, 0, len(payload)+14)
	out = append(out, 0x80|opcode)
	length := len(payload)
	switch {
	case length < 126:
		out = append(out, 0x80|byte(length))
	case length <= 0xFFFF:
		out = append(out, 0x80|126, byte(length>>8), byte(length))
	default:
		out = append(out, 0x80|127)
		var size [8]byte
		binary.BigEndian.PutUint64(size[:], uint64(length))
		out = append(out, size[:]...)
	}
	var mask [4]byte
	mustRandom(mask[:])
	out = append(out, mask[:]...)
	offset := len(out)
	out = append(out, payload...)
	for i := range out[offset:] {
		out[offset+i] ^= mask[i%4]
	}
	return out
}

// readFrame decodes one server frame. Server frames are never masked; a masked one
// is a protocol error, not something to unmask and trust.
func readFrame(r io.Reader, maxPayload int64) (wsFrame, error) {
	var head [2]byte
	if _, err := io.ReadFull(r, head[:]); err != nil {
		return wsFrame{}, err
	}
	frame := wsFrame{fin: head[0]&0x80 != 0, opcode: head[0] & 0x0F}
	if head[0]&0x70 != 0 {
		return wsFrame{}, fmt.Errorf("frame declares an unsupported extension (rsv bits set)")
	}
	if head[1]&0x80 != 0 {
		return wsFrame{}, fmt.Errorf("server frame is masked")
	}
	length := int64(head[1] & 0x7F)
	switch length {
	case 126:
		var size [2]byte
		if _, err := io.ReadFull(r, size[:]); err != nil {
			return wsFrame{}, err
		}
		length = int64(binary.BigEndian.Uint16(size[:]))
	case 127:
		var size [8]byte
		if _, err := io.ReadFull(r, size[:]); err != nil {
			return wsFrame{}, err
		}
		value := binary.BigEndian.Uint64(size[:])
		if value > uint64(1)<<62 {
			return wsFrame{}, fmt.Errorf("frame length %d is out of range", value)
		}
		length = int64(value)
	}
	if maxPayload > 0 && length > maxPayload {
		return wsFrame{}, fmt.Errorf("frame of %d bytes exceeds the %d-byte cap", length, maxPayload)
	}
	frame.payload = make([]byte, length)
	if _, err := io.ReadFull(r, frame.payload); err != nil {
		return wsFrame{}, err
	}
	return frame, nil
}

func mustRandom(into []byte) {
	// crypto/rand.Read never returns an error on a healthy system; a failure here
	// would silently produce a predictable mask, so panic rather than degrade.
	if _, err := rand.Read(into); err != nil {
		panic(fmt.Sprintf("pi-profiler: entropy unavailable: %v", err))
	}
}

// isControl reports the opcodes a fragmented message may interrupt.
func isControl(opcode byte) bool { return opcode&0x8 != 0 }
