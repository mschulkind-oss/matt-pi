package cdp

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"sync"
	"time"
)

// MaxMessageBytes bounds one inspector response. A CPU profile is a single large
// text frame; 32 MiB is the bound the shipped Node collector uses, and a frame past
// it is reported rather than allocated.
const MaxMessageBytes int64 = 32 << 20

// Conn is one inspector WebSocket session.
type Conn struct {
	conn       net.Conn
	reader     *bufio.Reader
	writeMu    sync.Mutex
	mu         sync.Mutex
	next       int
	pending    map[int]chan callResult
	closed     error
	closedOnce sync.Once
	done       chan struct{}
}

type callResult struct {
	payload json.RawMessage
	err     error
}

// Dial opens one inspector WebSocket, validating the handshake proof before any RPC
// is sent. The URL must be loopback ws://; discovery has already checked that.
func Dial(ctx context.Context, rawURL string, timeout time.Duration) (*Conn, error) {
	parsed, err := url.Parse(rawURL)
	if err != nil {
		return nil, fmt.Errorf("inspector address %q: %w", rawURL, err)
	}
	if parsed.Scheme != "ws" {
		return nil, fmt.Errorf("inspector address %q: only ws:// is supported", rawURL)
	}
	host := dialHost(parsed)
	dialer := net.Dialer{Timeout: timeout}
	netConn, err := dialer.DialContext(ctx, "tcp", host)
	if err != nil {
		return nil, fmt.Errorf("inspector is not reachable at %s: %w", parsed.Host, err)
	}
	key, err := newKey()
	if err != nil {
		netConn.Close()
		return nil, err
	}
	path := parsed.RequestURI()
	if path == "" {
		path = "/"
	}
	request := fmt.Sprintf("GET %s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\n"+
		"Connection: Upgrade\r\nSec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n",
		path, parsed.Host, key)
	deadline := time.Now().Add(timeout)
	if err := netConn.SetDeadline(deadline); err != nil {
		netConn.Close()
		return nil, err
	}
	if _, err := netConn.Write([]byte(request)); err != nil {
		netConn.Close()
		return nil, fmt.Errorf("inspector handshake write: %w", err)
	}
	reader := bufio.NewReaderSize(netConn, 64<<10)
	response, err := http.ReadResponse(reader, &http.Request{Method: http.MethodGet})
	if err != nil {
		netConn.Close()
		return nil, fmt.Errorf("inspector handshake read: %w", err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusSwitchingProtocols {
		netConn.Close()
		return nil, fmt.Errorf("inspector refused the handshake with HTTP %d", response.StatusCode)
	}
	if got := response.Header.Get("Sec-WebSocket-Accept"); got != acceptKey(key) {
		netConn.Close()
		return nil, fmt.Errorf("inspector handshake proof did not match")
	}
	if err := netConn.SetDeadline(time.Time{}); err != nil {
		netConn.Close()
		return nil, err
	}
	conn := &Conn{conn: netConn, reader: reader, pending: map[int]chan callResult{}, done: make(chan struct{})}
	go conn.readLoop()
	return conn, nil
}

// Call sends one JSON-RPC request and waits for its reply. A transport failure fails
// every pending call rather than leaving one waiting on a dead socket forever.
func (c *Conn) Call(ctx context.Context, method string, params any) (json.RawMessage, error) {
	body := map[string]any{"method": method}
	if params != nil {
		body["params"] = params
	}
	c.mu.Lock()
	if c.closed != nil {
		err := c.closed
		c.mu.Unlock()
		return nil, err
	}
	c.next++
	id := c.next
	waiter := make(chan callResult, 1)
	c.pending[id] = waiter
	c.mu.Unlock()

	body["id"] = id
	encoded, err := json.Marshal(body)
	if err != nil {
		c.mu.Lock()
		delete(c.pending, id)
		c.mu.Unlock()
		return nil, err
	}
	c.writeMu.Lock()
	_, writeErr := c.conn.Write(encodeClientFrame(opText, encoded))
	c.writeMu.Unlock()
	if writeErr != nil {
		c.fail(fmt.Errorf("inspector write: %w", writeErr))
		return nil, fmt.Errorf("inspector write: %w", writeErr)
	}
	select {
	case result := <-waiter:
		return result.payload, result.err
	case <-ctx.Done():
		c.mu.Lock()
		delete(c.pending, id)
		c.mu.Unlock()
		return nil, ctx.Err()
	case <-c.done:
		return nil, fmt.Errorf("inspector disconnected before %s answered", method)
	}
}

// Close ends the session. It is safe to call more than once; the close frame is
// best-effort because a peer that has already gone away cannot acknowledge it.
func (c *Conn) Close() error {
	c.writeMu.Lock()
	_, _ = c.conn.Write(encodeClientFrame(opClose, []byte{0x03, 0xE8}))
	c.writeMu.Unlock()
	c.fail(fmt.Errorf("inspector session closed"))
	return c.conn.Close()
}

func (c *Conn) fail(err error) {
	c.closedOnce.Do(func() {
		c.mu.Lock()
		c.closed = err
		pending := c.pending
		c.pending = map[int]chan callResult{}
		c.mu.Unlock()
		for _, waiter := range pending {
			waiter <- callResult{err: err}
		}
		close(c.done)
	})
}

func (c *Conn) readLoop() {
	var loopErr error
	defer func() {
		if loopErr == nil {
			loopErr = fmt.Errorf("inspector stream ended")
		}
		c.fail(loopErr)
	}()
	var message []byte
	var messageOpcode byte
	for {
		frame, err := readFrame(c.reader, MaxMessageBytes)
		if err != nil {
			loopErr = fmt.Errorf("inspector read: %w", err)
			return
		}
		switch {
		case isControl(frame.opcode):
			switch frame.opcode {
			case opPing:
				c.writeMu.Lock()
				_, _ = c.conn.Write(encodeClientFrame(opPong, frame.payload))
				c.writeMu.Unlock()
			case opClose:
				return
			}
		case frame.opcode == opContinuation:
			if int64(len(message))+int64(len(frame.payload)) > MaxMessageBytes {
				loopErr = fmt.Errorf("inspector message exceeded %d bytes", MaxMessageBytes)
				return
			}
			message = append(message, frame.payload...)
		default:
			messageOpcode = frame.opcode
			message = append(message[:0], frame.payload...)
		}
		if !frame.fin || isControl(frame.opcode) {
			continue
		}
		if messageOpcode != opText {
			continue
		}
		c.dispatch(message)
		message = nil
	}
}

func (c *Conn) dispatch(payload []byte) {
	var reply struct {
		ID     int             `json:"id"`
		Result json.RawMessage `json:"result"`
		Error  *struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(payload, &reply); err != nil {
		return
	}
	c.mu.Lock()
	waiter, ok := c.pending[reply.ID]
	delete(c.pending, reply.ID)
	c.mu.Unlock()
	if !ok {
		return
	}
	if reply.Error != nil {
		waiter <- callResult{err: fmt.Errorf("inspector rejected the call: %s", reply.Error.Message)}
		return
	}
	waiter <- callResult{payload: reply.Result}
}

func dialHost(parsed *url.URL) string {
	if parsed.Port() == "" {
		return net.JoinHostPort(parsed.Hostname(), "80")
	}
	return parsed.Host
}
