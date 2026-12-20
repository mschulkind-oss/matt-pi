package rpc

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"strings"
	"testing"
	"time"
)

func nextEvent(t *testing.T, c *Client) Event {
	t.Helper()
	select {
	case ev := <-c.Events():
		return ev
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for event")
	}
	return Event{}
}

func TestUIFlushAndDialogFramesDecode(t *testing.T) {
	clientIn, serverOut := io.Pipe()
	c := NewClient(clientIn, io.Discard)
	defer c.Close()

	go func() {
		_, _ = serverOut.Write([]byte(`{"type":"ui_flush","seq":7}` + "\n"))
		_, _ = serverOut.Write([]byte(`{"type":"semantic_dialog_open","id":"d1","key":"k","node":{"kind":"log","lines":[{"text":"hi","tone":"dim"}]}}` + "\n"))
		_, _ = serverOut.Write([]byte(`{"type":"semantic_dialog_close","id":"d1","key":"k"}` + "\n"))
	}()

	ev := nextEvent(t, c)
	if ev.Type != "ui_flush" || ev.Flush == nil || ev.Flush.Seq != 7 {
		t.Fatalf("ui_flush not decoded: %+v", ev)
	}
	ev = nextEvent(t, c)
	if ev.Dialog == nil || ev.Dialog.ID != "d1" || ev.Dialog.Node == nil || ev.Dialog.Node.Kind != "log" {
		t.Fatalf("semantic_dialog_open not decoded: %+v", ev)
	}
	if len(ev.Dialog.Node.Lines) != 1 || ev.Dialog.Node.Lines[0].Tone != "dim" {
		t.Fatalf("log lines not decoded: %+v", ev.Dialog.Node.Lines)
	}
	ev = nextEvent(t, c)
	if ev.Type != "semantic_dialog_close" || ev.Dialog == nil || ev.Dialog.Key != "k" {
		t.Fatalf("semantic_dialog_close not decoded: %+v", ev)
	}
}

func TestSemanticNodeAdditiveFieldsRoundTrip(t *testing.T) {
	in := `{"kind":"metricsBar","narrowMode":"wrap","wideThresholdCols":140,"items":[{"label":"ctx","value":"3%","priority":2,"minWidth":10,"spans":[{"text":"a","tone":"cyan"}]}]}`
	var n SemanticNode
	if err := json.Unmarshal([]byte(in), &n); err != nil {
		t.Fatal(err)
	}
	if n.NarrowMode != "wrap" || n.WideThresholdCols != 140 || len(n.Metrics) != 1 {
		t.Fatalf("metricsBar fields lost: %+v", n)
	}
	m := n.Metrics[0]
	if m.Priority != 2 || m.MinWidth != 10 || len(m.Spans) != 1 || m.Spans[0].Tone != "cyan" {
		t.Fatalf("metric additive fields lost: %+v", m)
	}
	out, err := json.Marshal(n)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(out), `"items":[`) || !strings.Contains(string(out), `"spans"`) {
		t.Fatalf("marshal dropped items/spans: %s", out)
	}
	var form SemanticNode
	if err := json.Unmarshal([]byte(`{"kind":"form","fields":[{"id":"x","label":"X","multiline":true}]}`), &form); err != nil {
		t.Fatal(err)
	}
	if len(form.Fields) != 1 || !form.Fields[0].Multiline {
		t.Fatalf("form fields lost: %+v", form)
	}
}

func TestUIAttachHandshake(t *testing.T) {
	serverIn, clientOut := io.Pipe()
	clientIn, serverOut := io.Pipe()
	c := NewClient(clientIn, clientOut)
	defer c.Close()

	go func() {
		line, _ := bufio.NewReader(serverIn).ReadString('\n')
		var req struct {
			ID   string `json:"id"`
			Type string `json:"type"`
		}
		_ = json.Unmarshal([]byte(line), &req)
		resp := `{"type":"response","id":"` + req.ID + `","command":"ui_attach","success":true,"data":{"protocolVersion":1,"sessionId":"s","capabilities":{"components":true,"overlays":true,"semantic":true},"preAttachDiagnostics":[{"level":"warning","message":"w"}]}}` + "\n"
		_, _ = serverOut.Write([]byte(resp))
	}()

	res, err := c.UIAttach(context.Background(), 120, 40, UICapabilities{Semantic: true})
	if err != nil {
		t.Fatal(err)
	}
	if res.ProtocolVersion != 1 || !res.Capabilities.Semantic || len(res.PreAttachDiagnostics) != 1 {
		t.Fatalf("unexpected attach result: %+v", res)
	}
}
