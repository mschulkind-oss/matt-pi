package rpc

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestRPCHelpersRoundTrip(t *testing.T) {
	clientToPeerR, clientToPeerW := io.Pipe()
	peerToClientR, peerToClientW := io.Pipe()
	defer clientToPeerR.Close()
	defer peerToClientW.Close()

	client := NewClient(peerToClientR, clientToPeerW)
	defer client.Close()

	go func() {
		scanner := bufio.NewScanner(clientToPeerR)
		for scanner.Scan() {
			var msg map[string]any
			if err := json.Unmarshal(scanner.Bytes(), &msg); err != nil {
				return
			}
			var data any
			switch msg["type"] {
			case "get_available_models":
				data = map[string]any{
					"models": []map[string]any{
						{"id": "claude-sonnet-4", "name": "Claude Sonnet 4", "provider": "anthropic", "reasoning": true, "contextWindow": 200000, "maxTokens": 16384},
					},
				}
			case "get_state":
				data = map[string]any{
					"thinkingLevel":         "medium",
					"steeringMode":          "one-at-a-time",
					"followUpMode":          "one-at-a-time",
					"autoCompactionEnabled": true,
					"sessionId":             "sess-1",
					"model":                 map[string]any{"id": "claude-sonnet-4", "provider": "anthropic"},
				}
			case "get_commands":
				data = map[string]any{
					"commands": []map[string]any{
						{"name": "review", "description": "Review code", "source": "prompt"},
					},
				}
			case "set_model", "switch_session":
				data = map[string]any{}
			}
			resp := map[string]any{
				"id":      msg["id"],
				"type":    "response",
				"command": msg["type"],
				"success": true,
				"data":    data,
			}
			b, _ := json.Marshal(resp)
			_, _ = peerToClientW.Write(append(b, '\n'))
		}
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	models, err := client.GetAvailableModels(ctx)
	if err != nil || len(models) != 1 || models[0].ID != "claude-sonnet-4" {
		t.Fatalf("GetAvailableModels: got (%+v, %v)", models, err)
	}
	state, err := client.GetState(ctx)
	if err != nil || state.ThinkingLevel != "medium" || state.Model == nil || state.Model.Provider != "anthropic" {
		t.Fatalf("GetState: got (%+v, %v)", state, err)
	}
	cmds, err := client.GetCommands(ctx)
	if err != nil || len(cmds) != 1 || cmds[0].Name != "review" {
		t.Fatalf("GetCommands: got (%+v, %v)", cmds, err)
	}
	if err := client.SetModel(ctx, "anthropic", "claude-sonnet-4"); err != nil {
		t.Fatalf("SetModel: %v", err)
	}
	if err := client.SwitchSession(ctx, "/tmp/sess.jsonl"); err != nil {
		t.Fatalf("SwitchSession: %v", err)
	}
}

func TestListSessionsOrdersNewestFirst(t *testing.T) {
	agentDir := t.TempDir()
	cwd := "/workspace/demo"
	sessDir, err := DefaultSessionDir(cwd, agentDir)
	if err != nil {
		t.Fatalf("DefaultSessionDir: %v", err)
	}
	if err := os.MkdirAll(sessDir, 0o755); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}

	older := filepath.Join(sessDir, "2026-01-01_s1.jsonl")
	newer := filepath.Join(sessDir, "2026-01-02_s2.jsonl")

	if err := os.WriteFile(older, []byte(`{"type":"session","id":"s1","timestamp":"2026-01-01T10:00:00Z"}`+"\n"+`{"type":"message","message":{"role":"user","content":"first prompt"}}`+"\n"), 0o644); err != nil {
		t.Fatalf("write older: %v", err)
	}
	if err := os.WriteFile(newer, []byte(`{"type":"session","id":"s2","timestamp":"2026-01-02T10:00:00Z"}`+"\n"+`{"type":"session_info","name":"Named Session"}`+"\n"), 0o644); err != nil {
		t.Fatalf("write newer: %v", err)
	}

	sessions, err := ListSessions(cwd, agentDir)
	if err != nil {
		t.Fatalf("ListSessions: %v", err)
	}
	if len(sessions) != 2 {
		t.Fatalf("expected 2 sessions, got %d", len(sessions))
	}
	if sessions[0].ID != "s2" || sessions[0].Name != "Named Session" {
		t.Fatalf("expected newest named session first, got %+v", sessions[0])
	}
	if sessions[1].ID != "s1" || sessions[1].FirstMessage != "first prompt" {
		t.Fatalf("expected older session second with preview, got %+v", sessions[1])
	}
}

func TestListSessionsFiltersSidecarsAndSortsByModTimeAndTailRename(t *testing.T) {
	agentDir := t.TempDir()
	cwd := "/workspace/demo"
	sessDir, err := DefaultSessionDir(cwd, agentDir)
	if err != nil {
		t.Fatalf("DefaultSessionDir: %v", err)
	}
	if err := os.MkdirAll(sessDir, 0o755); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}

	// 1. Sidecar file (must be excluded).
	sidecar := filepath.Join(sessDir, "2026-12-16_s1.jsonl.recap-usage.jsonl")
	_ = os.WriteFile(sidecar, []byte(`{"usage":123}`+"\n"), 0o644)

	// 2. Non-session JSONL (surfaced as unreadable, matching Pi Core's session enumeration).
	junk := filepath.Join(sessDir, "random.jsonl")
	_ = os.WriteFile(junk, []byte(`{"type":"not_a_session"}`+"\n"), 0o644)

	// 3. Empty startup-only session with no messages and no name (must be excluded).
	emptySess := filepath.Join(sessDir, "2026-12-23_empty.jsonl")
	_ = os.WriteFile(emptySess, []byte(`{"type":"session","id":"empty","timestamp":"2026-12-23T10:00:00Z"}`+"\n"+`{"type":"model_change","provider":"anthropic"}`+"\n"), 0o644)

	// 4. Older-created large session (>300KB) with a late rename in the tail and NEWEST mtime.
	big := filepath.Join(sessDir, "2026-12-16_big.jsonl")
	var buf []byte
	buf = append(buf, `{"type":"session","id":"big","timestamp":"2026-12-16T05:59:08Z"}`+"\n"...)
	buf = append(buf, `{"type":"message","message":{"role":"user","content":"initial prompt"}}`+"\n"...)
	padLine := `{"type":"custom","customType":"filler","data":"` + string(make([]byte, 2000)) + `"}` + "\n"
	// Use valid ASCII filler so JSON stays valid.
	asciiFiller := make([]byte, 2000)
	for i := range asciiFiller {
		asciiFiller[i] = 'a'
	}
	padLine = `{"type":"custom","customType":"filler","data":"` + string(asciiFiller) + `"}` + "\n"
	for len(buf) < 350*1024 {
		buf = append(buf, padLine...)
	}
	buf = append(buf, `{"type":"session_info","name":"Main Drain Session"}`+"\n"...)
	buf = append(buf, `{"type":"message","message":{"role":"user","content":"latest prompt"}}`+"\n"...)
	if err := os.WriteFile(big, buf, 0o644); err != nil {
		t.Fatalf("write big: %v", err)
	}

	// 5. Newer-created session with OLDER mtime.
	recent := filepath.Join(sessDir, "2026-12-24_recent.jsonl")
	if err := os.WriteFile(recent, []byte(`{"type":"session","id":"recent","timestamp":"2026-12-24T03:00:00Z"}`+"\n"+`{"type":"message","message":{"role":"user","content":"recent prompt"}}`+"\n"), 0o644); err != nil {
		t.Fatalf("write recent: %v", err)
	}

	now := time.Now()
	_ = os.Chtimes(recent, now.Add(-10*time.Minute), now.Add(-10*time.Minute))
	_ = os.Chtimes(big, now, now)

	sessions, err := ListSessions(cwd, agentDir)
	if err != nil {
		t.Fatalf("ListSessions: %v", err)
	}
	if len(sessions) != 3 {
		t.Fatalf("expected 3 sessions (2 valid + 1 unreadable; excluding sidecar and empty), got %d: %+v", len(sessions), sessions)
	}
	if sessions[0].ID != "big" {
		t.Fatalf("expected most-recently-modified session 'big' first, got %+v", sessions[0])
	}
	if sessions[0].Name != "Main Drain Session" {
		t.Fatalf("expected late tail rename 'Main Drain Session', got %q", sessions[0].Name)
	}
	if sessions[0].FirstMessage != "initial prompt" || sessions[0].LastMessage != "latest prompt" {
		t.Fatalf("expected first/last previews, got first=%q last=%q", sessions[0].FirstMessage, sessions[0].LastMessage)
	}
	if sessions[1].ID != "random" || sessions[1].Unreadable == "" {
		t.Fatalf("expected unreadable 'random' session second, got %+v", sessions[1])
	}
	if sessions[2].ID != "recent" {
		t.Fatalf("expected third session 'recent', got %+v", sessions[2])
	}
}

func TestGetTranscriptMessagesIncludesPreCompaction(t *testing.T) {
	clientToPeerR, clientToPeerW := io.Pipe()
	peerToClientR, peerToClientW := io.Pipe()
	defer clientToPeerR.Close()
	defer peerToClientW.Close()

	client := NewClient(peerToClientR, clientToPeerW)
	defer client.Close()

	var seen []map[string]any
	go func() {
		scanner := bufio.NewScanner(clientToPeerR)
		for scanner.Scan() {
			var msg map[string]any
			if err := json.Unmarshal(scanner.Bytes(), &msg); err != nil {
				return
			}
			seen = append(seen, msg)
			var messages []map[string]any
			if inc, _ := msg["includePreCompaction"].(bool); inc {
				messages = []map[string]any{
					{"role": "user", "content": "pre"},
					{"role": "compactionSummary", "summary": "sum", "tokensBefore": 12000},
					{"role": "user", "content": "post"},
				}
			} else {
				messages = []map[string]any{
					{"role": "compactionSummary", "summary": "sum", "tokensBefore": 12000},
					{"role": "user", "content": "post"},
				}
			}
			resp := map[string]any{
				"id":      msg["id"],
				"type":    "response",
				"command": "get_messages",
				"success": true,
				"data":    map[string]any{"messages": messages},
			}
			b, _ := json.Marshal(resp)
			_, _ = peerToClientW.Write(append(b, '\n'))
		}
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	active, err := client.GetMessages(ctx)
	if err != nil || len(active) != 2 {
		t.Fatalf("GetMessages: got (%+v, %v)", active, err)
	}
	full, err := client.GetTranscriptMessages(ctx)
	if err != nil || len(full) != 3 {
		t.Fatalf("GetTranscriptMessages: got (%+v, %v)", full, err)
	}
	if len(seen) != 2 {
		t.Fatalf("expected 2 requests, got %d", len(seen))
	}
	if _, has := seen[0]["includePreCompaction"]; has {
		t.Fatalf("GetMessages should omit includePreCompaction, got %+v", seen[0])
	}
	if inc, _ := seen[1]["includePreCompaction"].(bool); !inc {
		t.Fatalf("GetTranscriptMessages should set includePreCompaction=true, got %+v", seen[1])
	}
}
