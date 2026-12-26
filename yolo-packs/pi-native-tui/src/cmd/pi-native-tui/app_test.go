package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

type fakeRPCMsg struct {
	Type         string              `json:"type"`
	ID           string              `json:"id,omitempty"`
	Columns      int                 `json:"columns,omitempty"`
	Rows         int                 `json:"rows,omitempty"`
	Capabilities *rpc.UICapabilities `json:"capabilities,omitempty"`
	Text         string              `json:"text,omitempty"`
	Data         string              `json:"data,omitempty"`
}

// legacyUIHandshake answers the startup ui_attach with an unknown-command error,
// as a pre-ui_attach server does, and returns the viewport_resize fallback frame.
// Session hydration probes (get_state/get_messages) may interleave with the
// handshake, so they are skipped rather than mistaken for the fallback frame.
func legacyUIHandshake(t *testing.T, br *bufio.Reader, rpcToApp io.Writer) fakeRPCMsg {
	t.Helper()
	for {
		msg := readFakeRPCMsg(t, br, 2*time.Second)
		switch msg.Type {
		case "ui_attach":
			_, _ = io.WriteString(rpcToApp, `{"type":"response","id":"`+msg.ID+`","command":"ui_attach","success":false,"error":"unknown command: ui_attach"}`+"\n")
		case "get_state", "get_messages":
		default:
			return msg
		}
	}
}

var testANSIRe = regexp.MustCompile(`\x1b\][^\a\x1b]*(?:\a|\x1b\\)|\x1b\[[0-9;?=>]*[a-zA-Z]`)

func stripTestANSI(s string) string {
	return testANSIRe.ReplaceAllString(s, "")
}

func readFakeRPCMsg(t *testing.T, br *bufio.Reader, timeout time.Duration) fakeRPCMsg {
	t.Helper()
	type res struct {
		line []byte
		err  error
	}
	ch := make(chan res, 1)
	go func() {
		line, err := br.ReadBytes('\n')
		ch <- res{line: line, err: err}
	}()
	select {
	case r := <-ch:
		if r.err != nil {
			t.Fatalf("readFakeRPCMsg: %v", r.err)
		}
		var m fakeRPCMsg
		if err := json.Unmarshal(r.line, &m); err != nil {
			t.Fatalf("unmarshal rpc msg %q: %v", string(r.line), err)
		}
		return m
	case <-time.After(timeout):
		t.Fatalf("timed out waiting for RPC message")
		return fakeRPCMsg{}
	}
}

func TestAppStartupCapabilitiesAndInputDuringRPCFreeze(t *testing.T) {
	// Fake PTY pipes.
	ptyInR, ptyInW := io.Pipe()
	ptyOutR, ptyOutW := io.Pipe()

	// Fake RPC pipes.
	rpcToAppR, rpcToAppW := io.Pipe()
	appToRPCR, appToRPCW := io.Pipe()

	var outMu sync.Mutex
	var outBuf bytes.Buffer
	outDone := make(chan struct{})
	go func() {
		defer close(outDone)
		buf := make([]byte, 4096)
		for {
			n, err := ptyOutR.Read(buf)
			if n > 0 {
				outMu.Lock()
				outBuf.Write(buf[:n])
				outMu.Unlock()
			}
			if err != nil {
				return
			}
		}
	}()

	perfLogPath := filepath.Join(t.TempDir(), "native-tui-perf.jsonl")
	client := rpc.NewClient(rpcToAppR, appToRPCW)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	app := NewApp(AppConfig{
		Client:      client,
		In:          ptyInR,
		Out:         ptyOutW,
		Columns:     80,
		Rows:        24,
		PerfLogPath: perfLogPath,
		FrameTick:   5 * time.Millisecond,
	})

	appDone := make(chan error, 1)
	go func() {
		appDone <- app.Run(ctx)
	}()

	rpcReader := bufio.NewReader(appToRPCR)
	// 1. Verify startup emits viewport_resize with capabilities: { components: true, overlays: true }.
	first := legacyUIHandshake(t, rpcReader, rpcToAppW)
	if first.Type != "viewport_resize" || first.Columns != 80 || first.Rows != 24 {
		t.Fatalf("unexpected startup frame: %+v", first)
	}
	if first.Capabilities == nil || !first.Capabilities.Components || !first.Capabilities.Overlays {
		t.Fatalf("expected capabilities {components:true, overlays:true}, got %+v", first.Capabilities)
	}

	// 2. Simulate RPC peer freeze (not reading appToRPCR for 250ms) while typing keystrokes.
	time.Sleep(20 * time.Millisecond)
	outMu.Lock()
	beforeLen := outBuf.Len()
	outMu.Unlock()

	if _, err := ptyInW.Write([]byte("abc")); err != nil {
		t.Fatalf("write keystrokes: %v", err)
	}

	// Wait up to 200ms (well below the 250ms RPC freeze) for local editor to paint "abc".
	deadline := time.Now().Add(500 * time.Millisecond)
	painted := false
	for time.Now().Before(deadline) {
		outMu.Lock()
		delta := outBuf.String()[beforeLen:]
		outMu.Unlock()
		app.mu.Lock()
		edText := app.editor.Text()
		app.mu.Unlock()
		if edText == "abc" && (strings.Contains(stripTestANSI(delta), "abc") || (strings.Contains(delta, "a") && strings.Contains(delta, "b") && strings.Contains(delta, "c"))) {
			painted = true
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if !painted {
		outMu.Lock()
		delta := outBuf.String()[beforeLen:]
		outMu.Unlock()
		t.Fatalf("expected local editor to paint 'abc' within one frame while RPC peer is blocked; delta=%q", delta)
	}

	// Now drain the blocked RPC pipe and verify editor_state arrives.
	time.Sleep(250 * time.Millisecond)
	var sawEditorState bool
	for i := 0; i < 10; i++ {
		msg := readFakeRPCMsg(t, rpcReader, time.Second)
		if msg.Type == "editor_state" && strings.Contains(msg.Text, "abc") {
			sawEditorState = true
			break
		}
	}
	if !sawEditorState {
		t.Fatalf("expected editor_state containing 'abc' after RPC peer unblocked")
	}

	// 3. Cancel context and verify clean terminal restore (\x1b[?1049l and cursor show \x1b[?25h).
	cancel()
	_ = ptyInW.Close()
	_ = rpcToAppW.Close()

	select {
	case err := <-appDone:
		if err != nil {
			t.Fatalf("app.Run returned error: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for app.Run to exit")
	}
	_ = ptyOutW.Close()
	<-outDone

	outMu.Lock()
	allOut := outBuf.String()
	outMu.Unlock()
	if !strings.Contains(allOut, "\x1b[?1049l") || !strings.Contains(allOut, "\x1b[?25h") {
		t.Fatalf("expected clean terminal restore sequences in output")
	}

	// Verify perf log was written.
	perfBytes, err := os.ReadFile(perfLogPath)
	if err != nil || len(perfBytes) == 0 {
		t.Fatalf("expected non-empty perf log at %s: err=%v", perfLogPath, err)
	}
}

func TestAppRemoteOverlayAndViewportAnchorStability(t *testing.T) {
	ptyInR, ptyInW := io.Pipe()
	ptyOutR, ptyOutW := io.Pipe()
	rpcToAppR, rpcToAppW := io.Pipe()
	appToRPCR, appToRPCW := io.Pipe()

	var outMu sync.Mutex
	var outBuf bytes.Buffer
	outDone := make(chan struct{})
	go func() {
		defer close(outDone)
		buf := make([]byte, 4096)
		for {
			n, err := ptyOutR.Read(buf)
			if n > 0 {
				outMu.Lock()
				outBuf.Write(buf[:n])
				outMu.Unlock()
			}
			if err != nil {
				return
			}
		}
	}()

	client := rpc.NewClient(rpcToAppR, appToRPCW)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	app := NewApp(AppConfig{
		Client:    client,
		In:        ptyInR,
		Out:       ptyOutW,
		Columns:   80,
		Rows:      24,
		FrameTick: 5 * time.Millisecond,
	})

	appDone := make(chan error, 1)
	go func() {
		appDone <- app.Run(ctx)
	}()

	rpcReader := bufio.NewReader(appToRPCR)
	_ = legacyUIHandshake(t, rpcReader, rpcToAppW) // startup viewport_resize

	// Init writes the welcome header at the top of the transcript; wait for it so
	// the header insert cannot land after the scroll below and shift the anchor.
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(5 * time.Millisecond) {
		app.mu.Lock()
		ready := app.welcomeLines > 0
		app.mu.Unlock()
		if ready {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("welcome header was never written at startup")
		}
	}

	// Populate 40 transcript lines and scroll up so FollowEnd is false.
	var lines []string
	for i := 0; i < 40; i++ {
		lines = append(lines, "transcript-line-"+string(rune('A'+i%26)))
	}
	app.AppendTranscriptLines(lines)
	app.ScrollViewport(-10)
	_, beforeScrollTop, beforeFollow := app.ViewportSnapshot()
	if beforeFollow {
		t.Fatalf("expected FollowEnd to be false after scrolling up")
	}

	// Send setFooter and setWidget from RPC peer; verify viewport anchor does not shift.
	_, _ = io.WriteString(rpcToAppW, `{"type":"extension_ui_request","id":"f1","method":"setFooter","lines":["footer-row-1"]}`+"\n")
	_, _ = io.WriteString(rpcToAppW, `{"type":"extension_ui_request","id":"w1","method":"setWidget","widgetKey":"fleet","widgetLines":["widget-row-1"],"widgetPlacement":"aboveEditor"}`+"\n")

	time.Sleep(40 * time.Millisecond)
	_, afterScrollTop, afterFollow := app.ViewportSnapshot()
	if afterFollow || afterScrollTop != beforeScrollTop {
		t.Fatalf("expected ScrollTop=%d FollowEnd=false to remain unchanged, got ScrollTop=%d FollowEnd=%v", beforeScrollTop, afterScrollTop, afterFollow)
	}

	// Open remote overlay and verify keystrokes are forwarded as overlay_input.
	_, _ = io.WriteString(rpcToAppW, `{"type":"extension_ui_request","id":"ov-1","method":"custom_overlay_open","lines":["Overlay Title","Press x"]}`+"\n")
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(5 * time.Millisecond) {
		app.mu.Lock()
		opened := len(app.overlays) > 0 && app.overlays[len(app.overlays)-1].ID == "ov-1"
		app.mu.Unlock()
		if opened || time.Now().After(deadline) {
			break
		}
	}

	if _, err := ptyInW.Write([]byte("x")); err != nil {
		t.Fatalf("write overlay key: %v", err)
	}

	var sawOverlayInput bool
	for i := 0; i < 10; i++ {
		msg := readFakeRPCMsg(t, rpcReader, 5*time.Second)
		if msg.Type == "overlay_input" && msg.ID == "ov-1" && msg.Data == "x" {
			sawOverlayInput = true
			break
		}
	}
	if !sawOverlayInput {
		t.Fatalf("expected overlay_input {id: ov-1, data: x}")
	}

	// Close overlay.
	_, _ = io.WriteString(rpcToAppW, `{"type":"extension_ui_request","id":"ov-1","method":"custom_overlay_close"}`+"\n")
	time.Sleep(30 * time.Millisecond)

	cancel()
	_ = ptyInW.Close()
	_ = rpcToAppW.Close()
	<-appDone
	_ = ptyOutW.Close()
	<-outDone
}

func TestAppCursorMovementWithoutCellEdits(t *testing.T) {
	// Any cursor-positioning sequence counts as movement; the banner animation
	// repaints the screen continuously, so the exact row is not stable.
	cursorMoveRE := regexp.MustCompile(`\x1b\[\d+;\d+H|\x1b\[\d+G|\x1b\[D`)
	ptyInR, ptyInW := io.Pipe()
	ptyOutR, ptyOutW := io.Pipe()

	var outMu sync.Mutex
	var outBuf bytes.Buffer
	outDone := make(chan struct{})
	go func() {
		defer close(outDone)
		buf := make([]byte, 4096)
		for {
			n, err := ptyOutR.Read(buf)
			if n > 0 {
				outMu.Lock()
				outBuf.Write(buf[:n])
				outMu.Unlock()
			}
			if err != nil {
				return
			}
		}
	}()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	app := NewApp(AppConfig{
		In:        ptyInR,
		Out:       ptyOutW,
		Columns:   80,
		Rows:      24,
		FrameTick: 5 * time.Millisecond,
	})

	appDone := make(chan error, 1)
	go func() {
		appDone <- app.Run(ctx)
	}()

	// Type "ab" and wait for initial paint (cursor at row 24, col 5: "> ab_").
	if _, err := ptyInW.Write([]byte("ab")); err != nil {
		t.Fatalf("write ab: %v", err)
	}
	deadline := time.Now().Add(300 * time.Millisecond)
	for time.Now().Before(deadline) {
		outMu.Lock()
		s := outBuf.String()
		outMu.Unlock()
		if strings.Contains(stripTestANSI(s), "ab") && (strings.Contains(s, "\x1b[24;5H") || strings.Contains(s, "\x1b[?25h")) {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}

	outMu.Lock()
	beforeLen := outBuf.Len()
	outMu.Unlock()

	// Move cursor left without modifying any cell contents.
	if _, err := ptyInW.Write([]byte("\x1b[D")); err != nil {
		t.Fatalf("write left arrow: %v", err)
	}

	deadline = time.Now().Add(300 * time.Millisecond)
	moved := false
	for time.Now().Before(deadline) {
		outMu.Lock()
		delta := outBuf.String()[beforeLen:]
		outMu.Unlock()
		if loc := cursorMoveRE.FindAllStringIndex(delta, -1); len(loc) > 0 {
			// The banner repaints full frames, so editor text can appear earlier in
			// the delta. A cursor-only update emits nothing after its final
			// cursor-positioning sequence, so only that tail is checked for cell edits.
			tail := delta[loc[len(loc)-1][1]:]
			if strings.Contains(tail, "ab") {
				t.Fatalf("expected cursor movement without cell edits, got %q", delta)
			}
			moved = true
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if !moved {
		outMu.Lock()
		delta := outBuf.String()[beforeLen:]
		outMu.Unlock()
		t.Fatalf("expected cursor move sequence after Left arrow, got %q", delta)
	}

	cancel()
	_ = ptyInW.Close()
	<-appDone
	_ = ptyOutW.Close()
	<-outDone
}

func TestAppDialogPrecedenceOverOverlay(t *testing.T) {
	ptyInR, ptyInW := io.Pipe()
	ptyOutR, ptyOutW := io.Pipe()
	rpcToAppR, rpcToAppW := io.Pipe()
	appToRPCR, appToRPCW := io.Pipe()

	var outMu sync.Mutex
	var outBuf bytes.Buffer
	outDone := make(chan struct{})
	go func() {
		defer close(outDone)
		buf := make([]byte, 4096)
		for {
			n, err := ptyOutR.Read(buf)
			if n > 0 {
				outMu.Lock()
				outBuf.Write(buf[:n])
				outMu.Unlock()
			}
			if err != nil {
				return
			}
		}
	}()

	client := rpc.NewClient(rpcToAppR, appToRPCW)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	app := NewApp(AppConfig{
		Client:    client,
		In:        ptyInR,
		Out:       ptyOutW,
		Columns:   80,
		Rows:      24,
		FrameTick: 5 * time.Millisecond,
	})

	appDone := make(chan error, 1)
	go func() {
		appDone <- app.Run(ctx)
	}()

	rpcReader := bufio.NewReader(appToRPCR)
	_ = legacyUIHandshake(t, rpcReader, rpcToAppW) // startup viewport_resize

	_, _ = io.WriteString(rpcToAppW, `{"type":"extension_ui_request","id":"ov-1","method":"custom_overlay_open","lines":["OverlayBody"]}`+"\n")
	_, _ = io.WriteString(rpcToAppW, `{"type":"extension_ui_request","id":"dlg-1","method":"confirm","title":"ConfirmTop","message":"Proceed?"}`+"\n")

	deadline := time.Now().Add(500 * time.Millisecond)
	renderedDialog := false
	for time.Now().Before(deadline) {
		outMu.Lock()
		s := outBuf.String()
		outMu.Unlock()
		if strings.Contains(s, "ConfirmTop") {
			renderedDialog = true
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if !renderedDialog {
		t.Fatalf("expected dialog ConfirmTop to render on top of overlay")
	}

	// Press 'y' to confirm the dialog; should emit extension_ui_response for dlg-1, not overlay_input.
	if _, err := ptyInW.Write([]byte("y")); err != nil {
		t.Fatalf("write y: %v", err)
	}
	var msg fakeRPCMsg
	for i := 0; i < 4; i++ {
		msg = readFakeRPCMsg(t, rpcReader, time.Second)
		if msg.Type == "get_state" || msg.Type == "get_messages" {
			continue
		}
		break
	}
	if msg.Type != "extension_ui_response" || msg.ID != "dlg-1" {
		t.Fatalf("expected extension_ui_response for dlg-1, got %+v", msg)
	}

	cancel()
	_ = ptyInW.Close()
	_ = rpcToAppW.Close()
	<-appDone
	_ = ptyOutW.Close()
	<-outDone
}

func TestAppEditorSoftWrap(t *testing.T) {
	ed := NewEditor(20)
	longText := "alpha beta gamma delta epsilon zeta"
	ed.SetText(longText)

	if ed.Text() != longText {
		t.Fatalf("expected full text preserved, got %q", ed.Text())
	}
	if ed.Height() <= 1 {
		t.Fatalf("expected soft-wrapped editor height > 1 at width 20, got %d", ed.Height())
	}
	view := ed.View()
	if !strings.Contains(view, "\n") {
		t.Fatalf("expected soft-wrapped view to span multiple lines, got %q", view)
	}
}

func TestAppTransientShrinkPreservesFollowEndFalse(t *testing.T) {
	app := NewApp(AppConfig{
		Columns: 80,
		Rows:    24,
	})

	lines := make([]string, 100)
	for i := range lines {
		lines[i] = "line-" + string(rune('A'+i%26))
	}
	app.AppendTranscriptLines(lines)
	app.ScrollViewport(-15)

	_, scrollBefore, followBefore := app.ViewportSnapshot()
	if followBefore {
		t.Fatalf("expected FollowEnd=false after scrolling up")
	}

	// Transiently shrink terminal height to 12 rows, then restore to 24 rows.
	app.Update(tea.WindowSizeMsg{Width: 80, Height: 12})
	_ = app.View()
	_, _, followDuring := app.ViewportSnapshot()
	if followDuring {
		t.Fatalf("expected FollowEnd to remain false during transient shrink")
	}

	app.Update(tea.WindowSizeMsg{Width: 80, Height: 24})
	_ = app.View()
	_, scrollAfter, followAfter := app.ViewportSnapshot()
	if followAfter {
		t.Fatalf("expected FollowEnd to remain false after restoring from transient shrink")
	}
	if scrollAfter != scrollBefore {
		t.Fatalf("expected ScrollTop=%d to remain stationary across transient shrink, got %d", scrollBefore, scrollAfter)
	}
}

func TestAppO1Scaling100To50kLines(t *testing.T) {
	measureView := func(totalLines int) time.Duration {
		app := NewApp(AppConfig{
			Columns: 120,
			Rows:    40,
		})
		lines := make([]string, totalLines)
		for i := range lines {
			lines[i] = "transcript-row-content-payload"
		}
		app.AppendTranscriptLines(lines)
		// Warm up once, then measure 50 View() calls.
		_ = app.View()
		start := time.Now()
		for i := 0; i < 50; i++ {
			_ = app.View()
		}
		return time.Since(start) / 50
	}

	smallDur := measureView(100)
	largeDur := measureView(50_000)

	// O(1) viewport slicing: 500x more lines (100 -> 50,000) must not scale linearly.
	if largeDur > smallDur*4+5*time.Millisecond {
		t.Fatalf("expected O(1) scaling across 100->50k lines, got 100-line=%v 50k-line=%v", smallDur, largeDur)
	}
}

func TestAppToolExecutionEventsDoNotDeadlock(t *testing.T) {
	ptyInR, ptyInW := io.Pipe()
	ptyOutR, ptyOutW := io.Pipe()
	rpcToAppR, rpcToAppW := io.Pipe()
	appToRPCR, appToRPCW := io.Pipe()

	var outMu sync.Mutex
	var outBuf bytes.Buffer
	outDone := make(chan struct{})
	go func() {
		defer close(outDone)
		buf := make([]byte, 4096)
		for {
			n, err := ptyOutR.Read(buf)
			if n > 0 {
				outMu.Lock()
				outBuf.Write(buf[:n])
				outMu.Unlock()
			}
			if err != nil {
				return
			}
		}
	}()

	client := rpc.NewClient(rpcToAppR, appToRPCW)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	app := NewApp(AppConfig{
		Client:    client,
		In:        ptyInR,
		Out:       ptyOutW,
		Columns:   80,
		Rows:      24,
		FrameTick: 5 * time.Millisecond,
	})

	appDone := make(chan error, 1)
	go func() {
		appDone <- app.Run(ctx)
	}()

	rpcReader := bufio.NewReader(appToRPCR)
	first := legacyUIHandshake(t, rpcReader, rpcToAppW)
	if first.Type != "viewport_resize" {
		t.Fatalf("expected startup viewport_resize, got %+v", first)
	}
	go func() {
		_, _ = io.Copy(io.Discard, rpcReader)
	}()

	events := strings.Join([]string{
		`{"type":"tool_execution_start","toolName":"bash"}`,
		`{"type":"tool_execution_end","toolName":"bash","isError":false}`,
	}, "\n") + "\n"
	if _, err := io.WriteString(rpcToAppW, events); err != nil {
		t.Fatalf("write tool_execution events: %v", err)
	}

	deadline := time.Now().Add(2 * time.Second)
	rendered := false
	for time.Now().Before(deadline) {
		outMu.Lock()
		plain := stripTestANSI(outBuf.String())
		outMu.Unlock()
		if strings.Contains(plain, "shell") && (strings.Contains(plain, "✓") || strings.Contains(plain, "completed")) {
			rendered = true
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if !rendered {
		outMu.Lock()
		plain := stripTestANSI(outBuf.String())
		outMu.Unlock()
		t.Fatalf("timed out waiting for tool_execution_start/end to render; output=%q", plain)
	}

	cancel()
	_ = ptyInW.Close()
	_ = rpcToAppW.Close()
	_ = appToRPCW.Close()

	select {
	case err := <-appDone:
		if err != nil {
			t.Fatalf("app.Run returned error: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for app.Run to exit (deadlocked)")
	}
	_ = ptyOutW.Close()
	<-outDone
}

func TestAppStreamingMarkdownAndToolCardToggle(t *testing.T) {
	app := NewApp(AppConfig{
		Columns: 80,
		Rows:    24,
	})
	app.prefs.RestingMode = restingHeadTail

	// 1. Stream a fenced code block with partial closing backticks.
	app.handleRPCEvent(rpc.Event{
		Type: "message_update",
		Raw:  json.RawMessage(`{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"` + "```go\\nfmt.Println(1)\\n``" + `"}}`),
	})

	streamingLines := app.vp.Lines()
	streamingJoined := strings.Join(streamingLines, "\n")
	if strings.Contains(streamingJoined, "```") {
		t.Fatalf("expected backtick-free streaming code block, got %q", streamingJoined)
	}
	if !strings.Contains(stripTestANSI(streamingJoined), "· streaming…") {
		t.Fatalf("expected streaming indicator, got %q", stripTestANSI(streamingJoined))
	}

	// 2. Finalize message_end -> streaming indicator settles.
	app.handleRPCEvent(rpc.Event{
		Type: "message_end",
		Raw:  json.RawMessage(`{"type":"message_end"}`),
	})
	settledJoined := strings.Join(app.vp.Lines(), "\n")
	if strings.Contains(stripTestANSI(settledJoined), "· streaming…") {
		t.Fatalf("expected settled code block after message_end, got %q", stripTestANSI(settledJoined))
	}

	// 3. Tool execution start + end with unified diff, then toggle with Ctrl+O.
	app.handleRPCEvent(rpc.Event{
		Type: "tool_execution_start",
		Raw:  json.RawMessage(`{"type":"tool_execution_start","toolCallId":"c1","toolName":"edit","args":{"path":"app.go"}}`),
	})
	app.handleRPCEvent(rpc.Event{
		Type: "tool_execution_end",
		Raw:  json.RawMessage(`{"type":"tool_execution_end","toolCallId":"c1","toolName":"edit","isError":false,"result":{"details":{"diff":"--- a/app.go\n+++ b/app.go\n@@ -1 +1 @@\n-old\n+new"}}}`),
	})

	collapsedJoined := stripTestANSI(strings.Join(app.vp.Lines(), "\n"))
	if !strings.Contains(collapsedJoined, "✓") || !strings.Contains(collapsedJoined, "edit") || !strings.Contains(collapsedJoined, "app.go") {
		t.Fatalf("expected collapsed tool card, got %q", collapsedJoined)
	}

	app.Update(tea.KeyPressMsg{Code: 'o', Mod: tea.ModCtrl})
	expandedJoined := strings.Join(app.vp.Lines(), "\n")
	if !strings.Contains(stripTestANSI(expandedJoined), "edit") || !strings.Contains(stripTestANSI(expandedJoined), "app.go") {
		t.Fatalf("expected expanded tool card after Ctrl+O, got %q", stripTestANSI(expandedJoined))
	}
	if !strings.Contains(expandedJoined, "48;2;18;38;30") || !strings.Contains(expandedJoined, "48;2;42;21;25") {
		t.Fatalf("expected red/green diff tints inside expanded tool card")
	}
}

func TestViewNeverOverflowsRowsWithMultilineToolSummary(t *testing.T) {
	const rows = 24
	app := NewApp(AppConfig{
		Columns: 100,
		Rows:    rows,
	})
	app.mu.Lock()
	app.sessionState.Model = &rpc.ModelInfo{Provider: "github-copilot", ID: "claude-sonnet-4-6"}
	app.editor.SetText("can still see my typing")
	app.mu.Unlock()

	// Hydrate a long transcript with multi-line bash tool summaries.
	var batch []string
	for i := 0; i < 40; i++ {
		batch = append(batch, "line before tool")
		batch = append(batch, "▸ bash echo \"line 1\"\nrg -l foo bar\necho \"line 3\"")
	}
	app.AppendTranscriptLines(batch)

	view := app.View()
	renderedLines := strings.Split(view.Content, "\n")
	if len(renderedLines) > rows {
		t.Fatalf("View() overflowed terminal height: got %d lines for rows=%d", len(renderedLines), rows)
	}
	tail := stripTestANSI(strings.Join(renderedLines[maxInt(0, len(renderedLines)-6):], "\n"))
	if !strings.Contains(tail, "can still see my typing") {
		t.Fatalf("editor text missing from bottom of View() (pushed off-screen?):\n%s", tail)
	}
	// The Core-style footer prefixes the provider only when several providers
	// are available, so the model id is the stable thing to look for here.
	if !strings.Contains(tail, "claude-sonnet-4-6") {
		t.Fatalf("status bar missing from bottom of View() (pushed off-screen?):\n%s", tail)
	}
}

func TestAppToolAndThinkingActivityRows(t *testing.T) {
	app := NewApp(AppConfig{
		Columns:  120,
		Rows:     30,
		AgentDir: t.TempDir(),
	})
	app.prefs.RestingMode = restingHeadTail

	// 1. Thinking lifecycle: start -> delta (with newline) -> end.
	app.handleRPCEvent(rpc.Event{
		Type: "message_update",
		Raw:  json.RawMessage(`{"type":"message_update","assistantMessageEvent":{"type":"thinking_start"}}`),
	})
	app.handleRPCEvent(rpc.Event{
		Type: "message_update",
		Raw:  json.RawMessage(`{"type":"message_update","assistantMessageEvent":{"type":"thinking_delta","delta":"line one\nline two"}}`),
	})
	runningLines := app.vp.Lines()
	if len(runningLines) != 1 {
		t.Fatalf("expected 1 thinking activity row, got %d", len(runningLines))
	}
	runningPlain := stripTestANSI(runningLines[0])
	if !strings.Contains(runningPlain, "⠋") || !strings.Contains(runningPlain, "thinking") || !strings.Contains(runningPlain, "line one line two") {
		t.Fatalf("unexpected running thinking row: %q", runningPlain)
	}

	app.handleRPCEvent(rpc.Event{
		Type: "message_update",
		Raw:  json.RawMessage(`{"type":"message_update","assistantMessageEvent":{"type":"thinking_end"}}`),
	})
	donePlain := stripTestANSI(app.vp.Lines()[0])
	if !strings.Contains(donePlain, "·") || !strings.Contains(donePlain, "thinking") {
		t.Fatalf("unexpected settled thinking row: %q", donePlain)
	}

	// 2. Tool execution with multi-line bash command and error status.
	app.handleRPCEvent(rpc.Event{
		Type: "tool_execution_start",
		Raw:  json.RawMessage(`{"type":"tool_execution_start","toolCallId":"tc-err","toolName":"bash","args":{"command":"echo a\necho b"}}`),
	})
	app.handleRPCEvent(rpc.Event{
		Type: "tool_execution_end",
		Raw:  json.RawMessage(`{"type":"tool_execution_end","toolCallId":"tc-err","toolName":"bash","isError":true,"result":{"content":[{"type":"text","text":"boom"}]}}`),
	})

	lines := app.vp.Lines()
	if len(lines) != 2 {
		t.Fatalf("expected 2 activity rows (thinking + bash), got %d", len(lines))
	}
	for i, l := range lines {
		if strings.Contains(l, "48;2;20;25;34") {
			t.Fatalf("row %d contains hardcoded navy fill", i)
		}
		if strings.ContainsAny(l, "\r\n") {
			t.Fatalf("row %d must be single-line: %q", i, l)
		}
	}
	errPlain := stripTestANSI(lines[1])
	if !strings.Contains(errPlain, "!") || !strings.Contains(errPlain, "shell") || !strings.Contains(errPlain, "$ echo a echo b") {
		t.Fatalf("unexpected error tool row: %q", errPlain)
	}
}

func TestAppGroupedActivitySummaryAndCtrlOToggle(t *testing.T) {
	const rows = 24
	app := NewApp(AppConfig{
		Columns: 120,
		Rows:    rows,
	})
	app.prefs.RestingMode = restingHeadTail
	app.mu.Lock()
	app.sessionState.Model = &rpc.ModelInfo{Provider: "github-copilot", ID: "claude-sonnet-4-6"}
	app.editor.SetText("draft prompt")
	app.mu.Unlock()

	// Start 3 contiguous tool calls: read (completed), edit (completed with diff), bash (running).
	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "tool_execution_start",
		Raw:  json.RawMessage(`{"type":"tool_execution_start","toolCallId":"t1","toolName":"read","args":{"path":"a.go"}}`),
	}})
	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "tool_execution_end",
		Raw:  json.RawMessage(`{"type":"tool_execution_end","toolCallId":"t1","toolName":"read","isError":false,"result":{"content":[{"type":"text","text":"package main"}]}}`),
	}})
	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "tool_execution_start",
		Raw:  json.RawMessage(`{"type":"tool_execution_start","toolCallId":"t2","toolName":"edit","args":{"path":"b.go"}}`),
	}})
	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "tool_execution_end",
		Raw:  json.RawMessage(`{"type":"tool_execution_end","toolCallId":"t2","toolName":"edit","isError":false,"result":{"details":{"diff":"--- a/b.go\n+++ b/b.go\n@@ -1 +1 @@\n-old\n+new"}}}`),
	}})
	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "tool_execution_start",
		Raw:  json.RawMessage(`{"type":"tool_execution_start","toolCallId":"t3","toolName":"bash","args":{"command":"echo hi"}}`),
	}})

	// Simulate live elapsed tick while bash is still running.
	app.mu.Lock()
	past := time.Now().Add(-1500 * time.Millisecond).UnixMilli()
	// The bash card is the one still running; its row shows the live elapsed time.
	app.toolCards[2].card.StartedAt = &past
	app.refreshRunningActivityLocked(time.Now().UnixMilli())
	runningLines := app.vp.Lines()
	app.mu.Unlock()

	// The resting head-tail view shows every row of a group this short, so the running bash card is visible.
	if len(runningLines) != 3 {
		t.Fatalf("expected 3 resting rows for a 3-card group, got %d: %v", len(runningLines), runningLines)
	}
	runningPlain := stripTestANSI(runningLines[2])
	if !strings.Contains(runningPlain, "⠋") || !strings.Contains(runningPlain, "shell") || !strings.Contains(runningPlain, "$ echo hi") {
		t.Fatalf("unexpected running shell row: %q", runningPlain)
	}
	if !strings.Contains(runningPlain, "1.") {
		t.Fatalf("expected live elapsed time in running shell row, got %q", runningPlain)
	}

	// Finish bash -> its row settles to completed.
	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "tool_execution_end",
		Raw:  json.RawMessage(`{"type":"tool_execution_end","toolCallId":"t3","toolName":"bash","isError":false,"result":{"content":[{"type":"text","text":"line1\nline2"}]}}`),
	}})
	settledPlain := stripTestANSI(app.vp.Lines()[2])
	if !strings.Contains(settledPlain, "✓") {
		t.Fatalf("expected completed glyph after the bash tool finishes, got %q", settledPlain)
	}

	// Toggle Ctrl+O -> a [collapse] header over the expanded tool detail/diff cards.
	app.Update(tea.KeyPressMsg{Code: 'o', Mod: tea.ModCtrl})
	expandedRaw := strings.Join(app.vp.Lines(), "\n")
	expandedPlain := stripTestANSI(expandedRaw)
	if header := stripTestANSI(app.vp.Lines()[0]); !strings.Contains(header, "[collapse]") || !strings.Contains(header, "3 calls") {
		t.Fatalf("expected [collapse] header above expanded cards, got %q", stripTestANSI(app.vp.Lines()[0]))
	}
	if !strings.Contains(expandedRaw, "48;2;18;38;30") || !strings.Contains(expandedRaw, "48;2;42;21;25") {
		t.Fatalf("expected red/green diff tints in expanded edit card")
	}
	if !strings.Contains(expandedPlain, "line1") || !strings.Contains(expandedPlain, "line2") {
		t.Fatalf("expected bash output in expanded card, got %q", expandedPlain)
	}

	// View must not overflow terminal rows and must keep editor visible.
	viewExpanded := app.View()
	if gotRows := len(strings.Split(viewExpanded.Content, "\n")); gotRows > rows {
		t.Fatalf("expanded View() overflowed %d rows: got %d", rows, gotRows)
	}
	if !strings.Contains(stripTestANSI(viewExpanded.Content), "draft prompt") {
		t.Fatalf("expected editor visible in expanded view")
	}

	// Toggle Ctrl+O again -> returns to the resting rows, with no [collapse] header.
	app.Update(tea.KeyPressMsg{Code: 'o', Mod: tea.ModCtrl})
	collapsedLines := app.vp.Lines()
	if len(collapsedLines) != 3 {
		t.Fatalf("expected 3 resting rows after second Ctrl+O, got %d", len(collapsedLines))
	}
	if strings.Contains(stripTestANSI(strings.Join(collapsedLines, "\n")), "[collapse]") {
		t.Fatalf("resting view must not show a [collapse] header, got %q", stripTestANSI(strings.Join(collapsedLines, "\n")))
	}
	viewCollapsed := app.View()
	if gotRows := len(strings.Split(viewCollapsed.Content, "\n")); gotRows > rows {
		t.Fatalf("collapsed View() overflowed %d rows: got %d", rows, gotRows)
	}
}

func TestAppCtrlOPreservesScrollPosition(t *testing.T) {
	app := NewApp(AppConfig{
		Columns: 100,
		Rows:    24,
	})

	// Add lines before group.
	var before []string
	for i := 0; i < 10; i++ {
		before = append(before, fmt.Sprintf("before-%02d", i))
	}
	app.AppendTranscriptLines(before)

	// Add grouped activity (2 tools with multi-line output).
	app.handleRPCEvent(rpc.Event{
		Type: "tool_execution_start",
		Raw:  json.RawMessage(`{"type":"tool_execution_start","toolCallId":"s1","toolName":"edit","args":{"path":"x.go"}}`),
	})
	app.handleRPCEvent(rpc.Event{
		Type: "tool_execution_end",
		Raw:  json.RawMessage(`{"type":"tool_execution_end","toolCallId":"s1","toolName":"edit","isError":false,"result":{"details":{"diff":"--- a/x.go\n+++ b/x.go\n@@ -1 +1 @@\n-a\n+b"}}}`),
	})
	app.handleRPCEvent(rpc.Event{
		Type: "tool_execution_start",
		Raw:  json.RawMessage(`{"type":"tool_execution_start","toolCallId":"s2","toolName":"bash","args":{"command":"ls"}}`),
	})
	app.handleRPCEvent(rpc.Event{
		Type: "tool_execution_end",
		Raw:  json.RawMessage(`{"type":"tool_execution_end","toolCallId":"s2","toolName":"bash","isError":false,"result":{"content":[{"type":"text","text":"f1\nf2\nf3\nf4\nf5"}]}}`),
	})

	// Add lines after group.
	var after []string
	for i := 0; i < 30; i++ {
		after = append(after, fmt.Sprintf("after-%02d", i))
	}
	app.AppendTranscriptLines(after)

	// Scroll to "after-02" (below the group) with FollowEnd = false.
	app.mu.Lock()
	vh := app.computeViewportHeightLocked()
	targetIdx := -1
	for i, l := range app.vp.Lines() {
		if stripTestANSI(l) == "after-02" {
			targetIdx = i
			break
		}
	}
	if targetIdx < 0 {
		app.mu.Unlock()
		t.Fatalf("could not find after-02")
	}
	app.vp.ScrollTo(targetIdx, vh, true)
	app.mu.Unlock()

	// Expand with Ctrl+O -> FollowEnd stays false, and ScrollTop still points to "after-02".
	app.Update(tea.KeyPressMsg{Code: 'o', Mod: tea.ModCtrl})
	app.mu.Lock()
	if app.vp.FollowEnd {
		app.mu.Unlock()
		t.Fatalf("expected FollowEnd to remain false after Ctrl+O expand")
	}
	topLine := stripTestANSI(app.vp.Lines()[app.vp.ScrollTop])
	app.mu.Unlock()
	if topLine != "after-02" {
		t.Fatalf("after expand, top visible line = %q, want %q", topLine, "after-02")
	}

	// Collapse with Ctrl+O -> FollowEnd stays false, and ScrollTop still points to "after-02".
	app.Update(tea.KeyPressMsg{Code: 'o', Mod: tea.ModCtrl})
	app.mu.Lock()
	if app.vp.FollowEnd {
		app.mu.Unlock()
		t.Fatalf("expected FollowEnd to remain false after Ctrl+O collapse")
	}
	topLine = stripTestANSI(app.vp.Lines()[app.vp.ScrollTop])
	app.mu.Unlock()
	if topLine != "after-02" {
		t.Fatalf("after collapse, top visible line = %q, want %q", topLine, "after-02")
	}
}

func BenchmarkAppViewO1Scaling(b *testing.B) {
	for _, count := range []int{100, 50_000} {
		name := "lines_100"
		if count == 50_000 {
			name = "lines_50000"
		}
		b.Run(name, func(b *testing.B) {
			app := NewApp(AppConfig{
				Columns: 120,
				Rows:    40,
			})
			lines := make([]string, count)
			for i := range lines {
				lines[i] = "transcript-row-content-payload"
			}
			app.AppendTranscriptLines(lines)
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				_ = app.View()
			}
		})
	}
}
