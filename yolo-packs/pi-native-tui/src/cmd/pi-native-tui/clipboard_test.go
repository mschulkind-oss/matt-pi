package main

import (
	"context"
	"encoding/base64"
	"errors"
	"os/exec"
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
)

// stubClipboard is a clipboardImageReader that returns a fixed result.
type stubClipboard struct {
	img clipboardImage
	err error
}

func (s stubClipboard) ReadImage(context.Context) (clipboardImage, error) {
	return s.img, s.err
}

// pressCtrlV presses Ctrl+V, runs the probe command, and feeds the result back.
func pressCtrlV(t *testing.T, app *App) {
	t.Helper()
	_, cmd := app.Update(ctrlKey('v'))
	if cmd == nil {
		t.Fatal("Ctrl+V must return a clipboard probe command")
	}
	app.Update(cmd())
}

func pendingCount(app *App) int {
	app.mu.Lock()
	defer app.mu.Unlock()
	return len(app.pendingImages)
}

var testPNG = []byte("\x89PNG\r\n\x1a\nfake-image-bytes")

func TestCtrlVAttachesImagePill(t *testing.T) {
	app := NewApp(AppConfig{Columns: 100, Rows: 24, AgentDir: t.TempDir()})
	app.clipboard = stubClipboard{img: clipboardImage{MimeType: "image/png", Data: testPNG}}

	pressCtrlV(t, app)

	if n := pendingCount(app); n != 1 {
		t.Fatalf("pending images = %d, want 1", n)
	}
	if view := renderedView(app); !strings.Contains(view, "[image #1 · 1 KB]") {
		t.Fatalf("view must show the image pill, got:\n%s", view)
	}
}

func TestImagePillReflectsSizeAndCount(t *testing.T) {
	app := NewApp(AppConfig{Columns: 100, Rows: 24, AgentDir: t.TempDir()})
	big := make([]byte, 42*1024)
	app.clipboard = stubClipboard{img: clipboardImage{MimeType: "image/png", Data: big}}
	pressCtrlV(t, app)
	pressCtrlV(t, app)

	view := renderedView(app)
	for _, want := range []string{"[image #1 · 42 KB]", "[image #2 · 42 KB]"} {
		if !strings.Contains(view, want) {
			t.Fatalf("view missing %q:\n%s", want, view)
		}
	}
}

func TestPromptCarriesImagesAndClearsThem(t *testing.T) {
	app, frames, cleanup := queueApp(t)
	defer cleanup()
	app.clipboard = stubClipboard{img: clipboardImage{MimeType: "image/png", Data: testPNG}}

	pressCtrlV(t, app)
	typeText(app, "what is this")
	app.Update(keySpecial(tea.KeyEnter))
	drainSendCh(app)

	prompt := findFrame(t, takeFrames(frames), "prompt")
	if prompt == nil {
		t.Fatal("Enter must send a prompt frame")
	}
	if prompt["message"] != "what is this" {
		t.Fatalf("prompt message = %v", prompt["message"])
	}
	imgs, ok := prompt["images"].([]any)
	if !ok || len(imgs) != 1 {
		t.Fatalf("prompt images = %v, want one entry", prompt["images"])
	}
	img := imgs[0].(map[string]any)
	if img["mimeType"] != "image/png" {
		t.Fatalf("mimeType = %v, want image/png", img["mimeType"])
	}
	if img["data"] != base64.StdEncoding.EncodeToString(testPNG) {
		t.Fatalf("data = %v, want base64 of the clipboard bytes", img["data"])
	}
	if n := pendingCount(app); n != 0 {
		t.Fatalf("pending images must clear after send, got %d", n)
	}
	if strings.Contains(renderedView(app), "[image #") {
		t.Fatal("pill must disappear after send")
	}
	if !strings.Contains(renderedView(app), "what is this") {
		t.Fatal("sent prompt must appear in the transcript")
	}
}

func TestSteerCarriesImages(t *testing.T) {
	app, frames, cleanup := queueApp(t)
	defer cleanup()
	app.clipboard = stubClipboard{img: clipboardImage{MimeType: "image/png", Data: testPNG}}
	setStreaming(app, true)

	pressCtrlV(t, app)
	typeText(app, "steer with image")
	app.Update(keySpecial(tea.KeyEnter))
	drainSendCh(app)

	steer := findFrame(t, takeFrames(frames), "steer")
	if steer == nil {
		t.Fatal("Enter while streaming must send steer")
	}
	if imgs, ok := steer["images"].([]any); !ok || len(imgs) != 1 {
		t.Fatalf("steer images = %v, want one entry", steer["images"])
	}
	if n := pendingCount(app); n != 0 {
		t.Fatalf("pending images must clear after steer, got %d", n)
	}
}

func TestSlashCommandKeepsPendingImages(t *testing.T) {
	app, frames, cleanup := queueApp(t)
	defer cleanup()
	app.clipboard = stubClipboard{img: clipboardImage{MimeType: "image/png", Data: testPNG}}

	pressCtrlV(t, app)
	typeText(app, "/clear")
	app.Update(keySpecial(tea.KeyEnter))
	drainSendCh(app)
	takeFrames(frames)

	if n := pendingCount(app); n != 1 {
		t.Fatalf("slash command must not consume pending images, got %d", n)
	}
}

func TestBackspaceOnEmptyEditorRemovesImage(t *testing.T) {
	app := NewApp(AppConfig{Columns: 100, Rows: 24, AgentDir: t.TempDir()})
	app.clipboard = stubClipboard{img: clipboardImage{MimeType: "image/png", Data: testPNG}}
	pressCtrlV(t, app)

	app.Update(keySpecial(tea.KeyBackspace))
	if n := pendingCount(app); n != 0 {
		t.Fatalf("Backspace on empty editor must remove the pill, got %d", n)
	}
}

func TestCtrlVNoImageDegradesWithNotice(t *testing.T) {
	app := NewApp(AppConfig{Columns: 100, Rows: 24, AgentDir: t.TempDir()})
	app.clipboard = stubClipboard{err: errNoClipboardImage}

	pressCtrlV(t, app)

	if n := pendingCount(app); n != 0 {
		t.Fatalf("no image must attach nothing, got %d", n)
	}
	app.mu.Lock()
	notice := app.notifyText
	app.mu.Unlock()
	if notice != "No image on clipboard" {
		t.Fatalf("notice = %q", notice)
	}
}

func TestCtrlVToolUnavailableDegradesWithNotice(t *testing.T) {
	app := NewApp(AppConfig{Columns: 100, Rows: 24, AgentDir: t.TempDir()})
	app.clipboard = stubClipboard{err: errClipboardToolUnavailable}

	pressCtrlV(t, app)

	app.mu.Lock()
	notice := app.notifyText
	app.mu.Unlock()
	if !strings.Contains(notice, "wl-paste") {
		t.Fatalf("notice = %q, want install hint", notice)
	}
}

func TestSystemClipboardLinuxProbesWlPasteThenXclip(t *testing.T) {
	var calls []string
	run := func(_ context.Context, name string, args ...string) ([]byte, error) {
		calls = append(calls, name+" "+strings.Join(args, " "))
		switch name {
		case "wl-paste":
			return nil, nil // tool present, no image
		case "xclip":
			return testPNG, nil
		}
		return nil, exec.ErrNotFound
	}
	img, err := systemClipboard{goos: "linux", run: run}.ReadImage(context.Background())
	if err != nil {
		t.Fatalf("ReadImage: %v", err)
	}
	if img.MimeType != "image/png" || string(img.Data) != string(testPNG) {
		t.Fatalf("image = %+v", img)
	}
	want := []string{"wl-paste --type image/png", "xclip -selection clipboard -t image/png -o"}
	if strings.Join(calls, "|") != strings.Join(want, "|") {
		t.Fatalf("probe order = %v, want %v", calls, want)
	}
}

func TestSystemClipboardLinuxNoToolsIsUnavailable(t *testing.T) {
	run := func(context.Context, string, ...string) ([]byte, error) { return nil, exec.ErrNotFound }
	_, err := systemClipboard{goos: "linux", run: run}.ReadImage(context.Background())
	if !errors.Is(err, errClipboardToolUnavailable) {
		t.Fatalf("err = %v, want errClipboardToolUnavailable", err)
	}
}

func TestSystemClipboardLinuxToolsButNoImage(t *testing.T) {
	run := func(_ context.Context, name string, _ ...string) ([]byte, error) {
		if name == "wl-paste" {
			return nil, errors.New("exit status 1")
		}
		return nil, nil
	}
	_, err := systemClipboard{goos: "linux", run: run}.ReadImage(context.Background())
	if !errors.Is(err, errNoClipboardImage) {
		t.Fatalf("err = %v, want errNoClipboardImage", err)
	}
}

func TestSystemClipboardUnknownOSIsUnavailable(t *testing.T) {
	_, err := systemClipboard{goos: "windows"}.ReadImage(context.Background())
	if !errors.Is(err, errClipboardToolUnavailable) {
		t.Fatalf("err = %v, want errClipboardToolUnavailable", err)
	}
}
