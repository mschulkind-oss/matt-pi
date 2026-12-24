package rpc

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
)

// SessionTreeMessage is the message payload attached to a "message" tree entry.
type SessionTreeMessage struct {
	Role    string          `json:"role"`
	Content json.RawMessage `json:"content,omitempty"`
}

// Text returns the plain text of the message. Content may be a JSON string or
// an array of content blocks; only text blocks contribute.
func (m SessionTreeMessage) Text() string {
	if len(m.Content) == 0 {
		return ""
	}
	var s string
	if err := json.Unmarshal(m.Content, &s); err == nil {
		return s
	}
	var blocks []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if err := json.Unmarshal(m.Content, &blocks); err != nil {
		return ""
	}
	var parts []string
	for _, b := range blocks {
		if b.Type == "text" && b.Text != "" {
			parts = append(parts, b.Text)
		}
	}
	return strings.Join(parts, "\n")
}

// SessionTreeEntry is the raw session entry inside a tree node.
type SessionTreeEntry struct {
	Type      string              `json:"type"`
	ID        string              `json:"id"`
	ParentID  *string             `json:"parentId"`
	Timestamp string              `json:"timestamp"`
	Message   *SessionTreeMessage `json:"message,omitempty"`
}

// SessionTreeNode is one node of the session tree returned by get_tree.
type SessionTreeNode struct {
	Entry          SessionTreeEntry  `json:"entry"`
	Children       []SessionTreeNode `json:"children"`
	Label          string            `json:"label,omitempty"`
	LabelTimestamp string            `json:"labelTimestamp,omitempty"`
}

// SessionTree is the get_tree payload: the forest of entries plus the active leaf id.
type SessionTree struct {
	Tree   []SessionTreeNode `json:"tree"`
	LeafID string            `json:"leafId"`
}

// ForkMessage is one selectable user message returned by get_fork_messages.
type ForkMessage struct {
	EntryID string `json:"entryId"`
	Text    string `json:"text"`
}

// ForkResult is the fork payload: text of the selected message and cancellation.
type ForkResult struct {
	Text      string `json:"text"`
	Cancelled bool   `json:"cancelled"`
}

// CloneResult is the clone payload.
type CloneResult struct {
	Cancelled bool `json:"cancelled"`
}

// GetTree queries the session tree (get_tree).
func (c *Client) GetTree(ctx context.Context) (SessionTree, error) {
	resp, err := c.Call(ctx, "get_tree", nil)
	if err != nil {
		return SessionTree{}, err
	}
	if !resp.Success {
		return SessionTree{}, fmt.Errorf("get_tree: %s", resp.Error)
	}
	var tree SessionTree
	if len(resp.Data) > 0 {
		if err := json.Unmarshal(resp.Data, &tree); err != nil {
			return SessionTree{}, fmt.Errorf("decode get_tree: %w", err)
		}
	}
	return tree, nil
}

// GetForkMessages lists prior user messages that can be forked from (get_fork_messages).
func (c *Client) GetForkMessages(ctx context.Context) ([]ForkMessage, error) {
	resp, err := c.Call(ctx, "get_fork_messages", nil)
	if err != nil {
		return nil, err
	}
	if !resp.Success {
		return nil, fmt.Errorf("get_fork_messages: %s", resp.Error)
	}
	var data struct {
		Messages []ForkMessage `json:"messages"`
	}
	if len(resp.Data) > 0 {
		if err := json.Unmarshal(resp.Data, &data); err != nil {
			return nil, fmt.Errorf("decode get_fork_messages: %w", err)
		}
	}
	return data.Messages, nil
}

// Fork branches the session from the given user entry (fork).
func (c *Client) Fork(ctx context.Context, entryID string) (ForkResult, error) {
	resp, err := c.Call(ctx, "fork", map[string]any{"entryId": entryID})
	if err != nil {
		return ForkResult{}, err
	}
	if !resp.Success {
		return ForkResult{}, fmt.Errorf("fork: %s", resp.Error)
	}
	var res ForkResult
	if len(resp.Data) > 0 {
		if err := json.Unmarshal(resp.Data, &res); err != nil {
			return ForkResult{}, fmt.Errorf("decode fork: %w", err)
		}
	}
	return res, nil
}

// Clone duplicates the active branch into a new session (clone).
func (c *Client) Clone(ctx context.Context) (CloneResult, error) {
	resp, err := c.Call(ctx, "clone", nil)
	if err != nil {
		return CloneResult{}, err
	}
	if !resp.Success {
		return CloneResult{}, fmt.Errorf("clone: %s", resp.Error)
	}
	var res CloneResult
	if len(resp.Data) > 0 {
		if err := json.Unmarshal(resp.Data, &res); err != nil {
			return CloneResult{}, fmt.Errorf("decode clone: %w", err)
		}
	}
	return res, nil
}
