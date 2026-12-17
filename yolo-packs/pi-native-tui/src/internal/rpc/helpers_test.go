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
