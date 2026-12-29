package cdp

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// DiscoveryBytes bounds the inspector's target-list response. The list the inspector
// serves is a few KiB; a larger body is refused rather than buffered.
const DiscoveryBytes int64 = 64 << 10

// Endpoint is a validated loopback inspector origin.
type Endpoint struct {
	Host string
	Port int
}

// DefaultPort is the port the Node inspector binds with no configuration.
const DefaultPort = 9229

// ParseEndpoint validates an http://127.0.0.1:<port> origin. Only literal loopback
// is accepted: the inspector is a code-execution surface and must never be reached
// over anything but the local host.
func ParseEndpoint(raw string) (Endpoint, error) {
	parsed, err := url.Parse(raw)
	if err != nil {
		return Endpoint{}, fmt.Errorf("inspector endpoint %q: %w", raw, err)
	}
	if parsed.Scheme != "http" {
		return Endpoint{}, fmt.Errorf("inspector endpoint %q: only http:// loopback is supported", raw)
	}
	if parsed.Hostname() != "127.0.0.1" && parsed.Hostname() != "::1" {
		return Endpoint{}, fmt.Errorf("inspector endpoint %q: only 127.0.0.1 or ::1 is allowed", raw)
	}
	if parsed.User != nil || parsed.Path != "" && parsed.Path != "/" || parsed.RawQuery != "" || parsed.Fragment != "" {
		return Endpoint{}, fmt.Errorf("inspector endpoint %q: a bare origin is required", raw)
	}
	port, err := strconv.Atoi(parsed.Port())
	if err != nil || port < 1 || port > 65535 {
		return Endpoint{}, fmt.Errorf("inspector endpoint %q: an explicit port is required", raw)
	}
	return Endpoint{Host: parsed.Hostname(), Port: port}, nil
}

// Origin renders the endpoint as the HTTP origin discovery is sent to.
func (e Endpoint) Origin() string {
	host := e.Host
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	return fmt.Sprintf("http://%s:%d", host, e.Port)
}

// Discover asks the inspector for its target list and returns the WebSocket address
// of its one Node target.
//
// The requirement names `POST /json/list`; Node's inspector serves that path over GET
// only — a POST is answered `400 WebSockets request was expected` (measured against
// Node 24.21.0) — so discovery sends GET, which is what the shipped Node collector
// does too.
func Discover(ctx context.Context, endpoint Endpoint, timeout time.Duration) (string, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint.Origin()+"/json/list", nil)
	if err != nil {
		return "", err
	}
	transport := &http.Transport{
		DialContext: func(dialCtx context.Context, network, _ string) (net.Conn, error) {
			var dialer net.Dialer
			return dialer.DialContext(dialCtx, network, net.JoinHostPort(endpoint.Host, strconv.Itoa(endpoint.Port)))
		},
	}
	defer transport.CloseIdleConnections()
	client := &http.Client{
		Timeout:   timeout,
		Transport: transport,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return fmt.Errorf("inspector discovery must not redirect")
		},
	}
	response, err := client.Do(request)
	if err != nil {
		return "", fmt.Errorf("inspector is not open at %s: %w", endpoint.Origin(), err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return "", fmt.Errorf("inspector discovery at %s answered HTTP %d", endpoint.Origin(), response.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, DiscoveryBytes+1))
	if err != nil {
		return "", fmt.Errorf("inspector discovery read: %w", err)
	}
	if int64(len(body)) > DiscoveryBytes {
		return "", fmt.Errorf("inspector discovery exceeded %d bytes", DiscoveryBytes)
	}
	return ValidateTargetList(body, endpoint)
}

// ValidateTargetList picks the single Node target out of a `/json/list` body and
// checks its WebSocket address is on the same loopback origin.
func ValidateTargetList(body []byte, endpoint Endpoint) (string, error) {
	var targets []struct {
		Type                 string `json:"type"`
		WebSocketDebuggerURL string `json:"webSocketDebuggerUrl"`
	}
	if err := json.Unmarshal(body, &targets); err != nil {
		return "", fmt.Errorf("inspector target list is not JSON: %w", err)
	}
	var nodes []string
	for _, one := range targets {
		if one.Type == "node" {
			nodes = append(nodes, one.WebSocketDebuggerURL)
		}
	}
	if len(nodes) != 1 {
		return "", fmt.Errorf("inspector lists %d node targets; refuse to guess", len(nodes))
	}
	parsed, err := url.Parse(nodes[0])
	if err != nil {
		return "", fmt.Errorf("inspector WebSocket address %q: %w", nodes[0], err)
	}
	if parsed.Scheme != "ws" || parsed.Hostname() != endpoint.Host || parsed.Port() != strconv.Itoa(endpoint.Port) {
		return "", fmt.Errorf("inspector WebSocket address %q is not on %s", nodes[0], endpoint.Origin())
	}
	if parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" || !strings.HasPrefix(parsed.Path, "/") {
		return "", fmt.Errorf("inspector WebSocket address %q is not a bare path", nodes[0])
	}
	return nodes[0], nil
}
