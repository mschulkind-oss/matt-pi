package rpc

import (
	"encoding/json"
	"io"
	"strings"
	"sync"
	"testing"
)

// fakeTransport is an in-memory Transport: reads come from in, writes are
// captured in out for frame-level assertions.
type fakeTransport struct {
	in  *io.PipeReader
	mu  sync.Mutex
	out strings.Builder
}

func (f *fakeTransport) Read(p []byte) (int, error) { return f.in.Read(p) }

func (f *fakeTransport) Write(p []byte) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.out.Write(p)
}

func (f *fakeTransport) Close() error { return f.in.Close() }

func (f *fakeTransport) written() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.out.String()
}

func TestNewClientTransportUsesSeam(t *testing.T) {
	pr, pw := io.Pipe()
	ft := &fakeTransport{in: pr}
	var _ Transport = ft
	c := NewClientTransport(ft)
	defer c.Close()

	go func() { _, _ = pw.Write([]byte(`{"type":"ui_flush","seq":3}` + "\n")) }()
	ev := nextEvent(t, c)
	if ev.Type != "ui_flush" || ev.Flush == nil || ev.Flush.Seq != 3 {
		t.Fatalf("event read through Transport not decoded: %+v", ev)
	}
	if err := c.UIDetach(); err != nil {
		t.Fatal(err)
	}
	if got := ft.written(); got != `{"type":"ui_detach"}`+"\n" {
		t.Fatalf("ui_detach frame = %q", got)
	}
}

func TestUIDetachAndResyncFrames(t *testing.T) {
	ft := &fakeTransport{in: nil}
	pr, _ := io.Pipe()
	ft.in = pr
	c := NewClientTransport(ft)
	defer c.Close()

	if err := c.UIResync(); err != nil {
		t.Fatal(err)
	}
	if got := ft.written(); got != `{"type":"ui_resync"}`+"\n" {
		t.Fatalf("ui_resync frame = %q", got)
	}
}

func TestSendSemanticDialogResultFraming(t *testing.T) {
	ft := &fakeTransport{}
	pr, _ := io.Pipe()
	ft.in = pr
	c := NewClientTransport(ft)
	defer c.Close()

	if err := c.SendSemanticDialogResult("d1", "k", false, map[string]any{"password": "hunter2"}); err != nil {
		t.Fatal(err)
	}
	if err := c.SendSemanticDialogResult("d2", "k", true, "ignored"); err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSuffix(ft.written(), "\n"), "\n")
	if len(lines) != 2 {
		t.Fatalf("want 2 frames, got %d: %q", len(lines), ft.written())
	}
	var ok struct {
		Type      string         `json:"type"`
		ID        string         `json:"id"`
		Key       string         `json:"key"`
		Cancelled bool           `json:"cancelled"`
		Value     map[string]any `json:"value"`
	}
	if err := json.Unmarshal([]byte(lines[0]), &ok); err != nil {
		t.Fatal(err)
	}
	if ok.Type != "semantic_dialog_result" || ok.ID != "d1" || ok.Key != "k" || ok.Cancelled || ok.Value["password"] != "hunter2" {
		t.Fatalf("result frame = %s", lines[0])
	}
	var cancelled map[string]any
	if err := json.Unmarshal([]byte(lines[1]), &cancelled); err != nil {
		t.Fatal(err)
	}
	if cancelled["type"] != "semantic_dialog_result" || cancelled["cancelled"] != true {
		t.Fatalf("cancel frame = %s", lines[1])
	}
	if _, has := cancelled["value"]; has {
		t.Fatalf("cancelled frame must omit value: %s", lines[1])
	}
}

func TestSemanticInputAndFormFieldsRoundTrip(t *testing.T) {
	in := `{"kind":"form","title":"Login","description":"Enter creds","submitLabel":"Go","cancelLabel":"Back","fields":[` +
		`{"id":"user","label":"User","inputType":"text","required":true,"description":"who"},` +
		`{"id":"pw","label":"Password","inputType":"secret","placeholder":"****"},` +
		`{"id":"env","label":"Env","inputType":"select","options":[{"id":"prod","label":"Prod","description":"live"}]}]}`
	var n SemanticNode
	if err := json.Unmarshal([]byte(in), &n); err != nil {
		t.Fatal(err)
	}
	if n.SubmitLabel != "Go" || n.CancelLabel != "Back" || n.Description != "Enter creds" || len(n.Fields) != 3 {
		t.Fatalf("form fields lost: %+v", n)
	}
	f := n.Fields
	if !f[0].Required || f[0].Description != "who" || f[0].InputType != "text" {
		t.Fatalf("text field lost fields: %+v", f[0])
	}
	if f[1].InputType != "secret" || f[1].Placeholder != "****" {
		t.Fatalf("secret field lost fields: %+v", f[1])
	}
	if len(f[2].Options) != 1 || f[2].Options[0].ID != "prod" || f[2].Options[0].Description != "live" {
		t.Fatalf("select options lost: %+v", f[2])
	}
	out, err := json.Marshal(n)
	if err != nil {
		t.Fatal(err)
	}
	var back SemanticNode
	if err := json.Unmarshal(out, &back); err != nil {
		t.Fatal(err)
	}
	if back.SubmitLabel != "Go" || back.CancelLabel != "Back" || back.Fields[2].Options[0].Label != "Prod" || back.Fields[1].InputType != "secret" {
		t.Fatalf("round-trip lost input/form fields: %s", out)
	}
}

func TestStandaloneInputNodeRoundTrip(t *testing.T) {
	in := `{"kind":"input","id":"tok","label":"Token","inputType":"secret","required":true,"options":[{"id":"a","label":"A"}]}`
	var n SemanticNode
	if err := json.Unmarshal([]byte(in), &n); err != nil {
		t.Fatal(err)
	}
	if n.ID != "tok" || n.Label != "Token" || n.InputType != "secret" || !n.Required || len(n.Options) != 1 {
		t.Fatalf("input node fields lost: %+v", n)
	}
	out, _ := json.Marshal(n)
	var back SemanticNode
	if err := json.Unmarshal(out, &back); err != nil {
		t.Fatal(err)
	}
	if back.ID != "tok" || back.InputType != "secret" || !back.Required || back.Options[0].ID != "a" {
		t.Fatalf("input node round-trip lost fields: %s", out)
	}
}

func TestSemanticTranscriptItemRoundTrip(t *testing.T) {
	in := `{"summary":"ran tests","tone":"success","disposition":"activity","detail":{"kind":"log","lines":[{"text":"ok","tone":"success"}]}}`
	var it SemanticTranscriptItem
	if err := json.Unmarshal([]byte(in), &it); err != nil {
		t.Fatal(err)
	}
	if it.Summary != "ran tests" || it.Tone != "success" || it.Disposition != "activity" || it.Detail == nil || it.Detail.Kind != "log" || len(it.Detail.Lines) != 1 {
		t.Fatalf("transcript item lost fields: %+v", it)
	}
	out, err := json.Marshal(it)
	if err != nil {
		t.Fatal(err)
	}
	var back SemanticTranscriptItem
	if err := json.Unmarshal(out, &back); err != nil {
		t.Fatal(err)
	}
	if back.Summary != it.Summary || back.Detail == nil || back.Detail.Lines[0].Text != "ok" {
		t.Fatalf("transcript item round-trip lost fields: %s", out)
	}
}
