package rpc

import (
	"encoding/json"
	"testing"
)

func TestSemanticDialogOptionsDecodeTyped(t *testing.T) {
	raw := `{"id":"d1","key":"k","node":{"kind":"picker","title":"T"},"options":{"title":"Pick","width":100,"maxHeight":12,"stayOpen":true}}`
	var f SemanticDialogFrame
	if err := json.Unmarshal([]byte(raw), &f); err != nil {
		t.Fatal(err)
	}
	if f.Options == nil || f.Options.Title != "Pick" || f.Options.Width != 100 || f.Options.MaxHeight != 12 || !f.Options.StayOpen {
		t.Fatalf("options = %+v", f.Options)
	}
	out, _ := json.Marshal(SemanticDialogFrame{ID: "d1", Key: "k"})
	if string(out) != `{"id":"d1","key":"k"}` {
		t.Fatalf("omitempty marshal = %s", out)
	}
}
