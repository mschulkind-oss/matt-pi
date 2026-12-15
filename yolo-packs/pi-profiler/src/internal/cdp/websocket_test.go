package cdp

import (
	"bytes"
	"errors"
	"io"
	"strings"
	"testing"
)

// The RFC 6455 §1.3 handshake specimen: a fixed key and the accept the server must
// return for it.
func TestAcceptKeyMatchesTheRFCVector(t *testing.T) {
	got := acceptKey("dGhlIHNhbXBsZSBub25jZQ==")
	if want := "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="; got != want {
		t.Fatalf("acceptKey = %q, want %q", got, want)
	}
}

func TestClientFrameIsMaskedAndRoundTrips(t *testing.T) {
	payload := []byte(`{"id":1,"method":"Profiler.start"}`)
	encoded := encodeClientFrame(opText, payload)
	if encoded[0] != 0x80|opText {
		t.Fatalf("first byte = %#x, want FIN|text", encoded[0])
	}
	if encoded[1]&0x80 == 0 {
		t.Fatal("a client frame MUST be masked (RFC 6455 §5.1)")
	}
	mask := encoded[2:6]
	for i, value := range encoded[6:] {
		if value^mask[i%4] != payload[i] {
			t.Fatalf("byte %d did not unmask to the payload", i)
		}
	}
	// The encoding must also survive a decode once the mask is stripped, because the
	// inspector's own reply frames are the unmasked form of the same layout.
	server := append([]byte{0x80 | opText, byte(len(payload))}, payload...)
	frame, err := readFrame(bytes.NewReader(server), MaxMessageBytes)
	if err != nil {
		t.Fatalf("readFrame: %v", err)
	}
	if !frame.fin || frame.opcode != opText || string(frame.payload) != string(payload) {
		t.Fatalf("decoded frame = %+v, want the payload back", frame)
	}
}

func TestClientFrameUsesTheWideLengthForms(t *testing.T) {
	for _, size := range []int{125, 126, 70000} {
		payload := bytes.Repeat([]byte("x"), size)
		encoded := encodeClientFrame(opBinary, payload)
		var maskOffset int
		switch {
		case size < 126:
			if encoded[1]&0x7F != byte(size) {
				t.Fatalf("size %d: short length form lost", size)
			}
			maskOffset = 2
		case size <= 0xFFFF:
			if encoded[1]&0x7F != 126 {
				t.Fatalf("size %d: expected the 2-byte length form", size)
			}
			maskOffset = 4
		default:
			if encoded[1]&0x7F != 127 {
				t.Fatalf("size %d: expected the 8-byte length form", size)
			}
			maskOffset = 10
		}
		header := encoded[:maskOffset]
		// The server's own frames carry no mask, so this layout decodes once the mask
		// bit is cleared — which is exactly what readFrame expects to see.
		server := append([]byte{header[0], header[1] &^ 0x80}, header[2:]...)
		server = append(server, payload...)
		frame, err := readFrame(bytes.NewReader(server), MaxMessageBytes)
		if err != nil {
			t.Fatalf("size %d: readFrame: %v", size, err)
		}
		if len(frame.payload) != size {
			t.Fatalf("size %d: decoded %d bytes", size, len(frame.payload))
		}
	}
}

func TestReadFrameRefusesWhatItCannotTrust(t *testing.T) {
	cases := map[string]struct {
		wire []byte
		want string
	}{
		"a masked server frame":   {[]byte{0x80 | opText, 0x80 | 3, 1, 2, 3, 4, 'a', 'b', 'c'}, "masked"},
		"reserved extension bits": {[]byte{0x80 | 0x40 | opText, 0x01, 'x'}, "unsupported extension"},
		"a frame past the cap":    {[]byte{0x80 | opText, 0x7F, 0x00, 0x00, 0x00, 0x00, 0x00, 0x40, 0x00, 0x00}, "exceeds"},
	}
	for name, one := range cases {
		_, err := readFrame(bytes.NewReader(one.wire), 1<<20)
		if err == nil || !strings.Contains(err.Error(), one.want) {
			t.Errorf("%s: error = %v, want %q", name, err, one.want)
		}
	}
}

func TestReadFrameRefusesTruncatedInput(t *testing.T) {
	_, err := readFrame(bytes.NewReader([]byte{0x80 | opText, 0x05, 'a', 'b'}), MaxMessageBytes)
	if !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("error = %v, want an unexpected-EOF", err)
	}
}

func TestParseEndpointOnlyAcceptsBareLoopback(t *testing.T) {
	good, err := ParseEndpoint("http://127.0.0.1:9229")
	if err != nil || good.Port != 9229 || good.Host != "127.0.0.1" {
		t.Fatalf("ParseEndpoint = (%+v, %v)", good, err)
	}
	for _, raw := range []string{
		"https://127.0.0.1:9229", "http://0.0.0.0:9229", "http://example.com:9229",
		"http://127.0.0.1", "http://user:pw@127.0.0.1:9229", "http://127.0.0.1:9229/json",
	} {
		if _, err := ParseEndpoint(raw); err == nil {
			t.Errorf("ParseEndpoint(%q) must be refused", raw)
		}
	}
}

func TestValidateTargetListRequiresExactlyOneLoopbackNodeTarget(t *testing.T) {
	const good = `[{"type":"node","webSocketDebuggerUrl":"ws://127.0.0.1:9229/30565915-e617-4e1f-ac48-8033959a2427"}]`
	got, err := ValidateTargetList([]byte(good), Endpoint{Host: "127.0.0.1", Port: 9229})
	if err != nil || !strings.HasSuffix(got, "30565915-e617-4e1f-ac48-8033959a2427") {
		t.Fatalf("ValidateTargetList = (%q, %v)", got, err)
	}
	bad := []string{
		`[]`,
		`[{"type":"node","webSocketDebuggerUrl":"ws://127.0.0.1:9229/a"},{"type":"node","webSocketDebuggerUrl":"ws://127.0.0.1:9229/b"}]`,
		`[{"type":"page","webSocketDebuggerUrl":"ws://127.0.0.1:9229/a"}]`,
		`[{"type":"node","webSocketDebuggerUrl":"ws://127.0.0.1:9333/a"}]`,
		`[{"type":"node","webSocketDebuggerUrl":"ws://10.0.0.5:9229/a"}]`,
		`not json`,
	}
	for _, body := range bad {
		if _, err := ValidateTargetList([]byte(body), Endpoint{Host: "127.0.0.1", Port: 9229}); err == nil {
			t.Errorf("ValidateTargetList(%q) must be refused", body)
		}
	}
}
