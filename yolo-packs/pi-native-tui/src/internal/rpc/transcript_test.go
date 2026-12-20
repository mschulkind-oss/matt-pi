package rpc

import (
	"encoding/json"
	"testing"
)

func TestTranscriptMessageDecodesSemanticCustomMessage(t *testing.T) {
	in := `{"role":"custom","customType":"pi-status","content":"ignored","display":true,"details":{"semantic":{"summary":"build ok","tone":"success","disposition":"activity","detail":{"kind":"text","lines":[{"text":"all green"}]}}},"timestamp":5}`
	var m TranscriptMessage
	if err := json.Unmarshal([]byte(in), &m); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if m.Role != "custom" || m.CustomType != "pi-status" || !m.ShowsDisplay() {
		t.Fatalf("custom fields lost: %+v", m)
	}
	if m.Semantic == nil || m.Semantic.Summary != "build ok" || m.Semantic.Tone != "success" {
		t.Fatalf("details.semantic not decoded: %+v", m.Semantic)
	}
	if m.Semantic.Detail == nil || m.Semantic.Detail.Kind != "text" || len(m.Semantic.Detail.Lines) != 1 {
		t.Fatalf("semantic detail not decoded: %+v", m.Semantic.Detail)
	}
}

func TestTranscriptMessageDisplayFalseSuppresses(t *testing.T) {
	var m TranscriptMessage
	in := `{"role":"custom","customType":"x","content":"","display":false,"details":{"semantic":{"summary":"hidden"}}}`
	if err := json.Unmarshal([]byte(in), &m); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if m.ShowsDisplay() {
		t.Fatalf("display:false must suppress the message")
	}
}

func TestTranscriptMessageDisplayAbsentShows(t *testing.T) {
	var m TranscriptMessage
	if err := json.Unmarshal([]byte(`{"role":"user","content":"hi"}`), &m); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if !m.ShowsDisplay() || m.Semantic != nil || m.Text != "hi" {
		t.Fatalf("absent display must show and plain messages carry no semantic: %+v", m)
	}
}

func TestTranscriptMessageIgnoresNonSemanticDetails(t *testing.T) {
	var m TranscriptMessage
	in := `{"role":"custom","customType":"x","content":"plain","display":true,"details":{"other":1}}`
	if err := json.Unmarshal([]byte(in), &m); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if m.Semantic != nil || m.Text != "plain" {
		t.Fatalf("non-semantic details must not set Semantic: %+v", m)
	}
}
