package rpc

import (
	"io"
	"os/exec"
)

// NewClientTransport creates a Client over a Transport and starts its read loop.
func NewClientTransport(t Transport) *Client {
	c := &Client{
		r:       t,
		w:       t,
		pending: make(map[string]chan Response),
		events:  make(chan Event, eventBufferSize),
		done:    make(chan struct{}),
		closers: []io.Closer{t},
	}
	go c.readLoop()
	return c
}

// StdioProcessTransport is the v1 Transport: NDJSON over a child process's
// stdin/stdout, with stderr exposed for diagnostics.
type StdioProcessTransport struct {
	cmd    *exec.Cmd
	stdin  io.WriteCloser
	stdout io.ReadCloser
	stderr io.ReadCloser
}

// Read reads NDJSON frames from the child's stdout.
func (t *StdioProcessTransport) Read(p []byte) (int, error) { return t.stdout.Read(p) }

// Write writes NDJSON frames to the child's stdin.
func (t *StdioProcessTransport) Write(p []byte) (int, error) { return t.stdin.Write(p) }

// Stderr returns the child's stderr stream.
func (t *StdioProcessTransport) Stderr() io.Reader { return t.stderr }

// Close closes the child's stdin and stdout pipes.
func (t *StdioProcessTransport) Close() error {
	err := t.stdin.Close()
	if cerr := t.stdout.Close(); err == nil {
		err = cerr
	}
	return err
}
