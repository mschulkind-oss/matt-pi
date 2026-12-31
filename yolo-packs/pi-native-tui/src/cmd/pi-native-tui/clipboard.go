package main

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"time"

	tea "charm.land/bubbletea/v2"
)

// clipboardReadTimeout bounds one clipboard probe so a hung tool cannot stall
// the UI. The probe runs inside a tea.Cmd, off the Update loop.
const clipboardReadTimeout = 3 * time.Second

var (
	// errNoClipboardImage means the clipboard tooling ran but holds no image.
	errNoClipboardImage = errors.New("no image on clipboard")
	// errClipboardToolUnavailable means no supported clipboard tool is installed.
	errClipboardToolUnavailable = errors.New("no clipboard image tool found")
)

// clipboardImage is one image read from the clipboard, before base64 encoding.
type clipboardImage struct {
	MimeType string
	Data     []byte
}

// clipboardImageReader probes the system clipboard for an image. It is an
// interface so tests can substitute a stub.
type clipboardImageReader interface {
	ReadImage(ctx context.Context) (clipboardImage, error)
}

// commandOutputFunc runs a command and returns its stdout. Injected for tests.
type commandOutputFunc func(ctx context.Context, name string, args ...string) ([]byte, error)

// systemClipboard reads images with platform tools: wl-paste or xclip on
// Linux, osascript on macOS.
type systemClipboard struct {
	goos string
	run  commandOutputFunc
}

func newSystemClipboard() systemClipboard {
	return systemClipboard{goos: runtime.GOOS, run: runCommandOutput}
}

func runCommandOutput(ctx context.Context, name string, args ...string) ([]byte, error) {
	return exec.CommandContext(ctx, name, args...).Output()
}

// ReadImage returns the clipboard image as PNG bytes, or one of the sentinel
// errors above when none is available.
func (c systemClipboard) ReadImage(ctx context.Context) (clipboardImage, error) {
	switch c.goos {
	case "linux":
		return c.readLinux(ctx)
	case "darwin":
		return c.readDarwin(ctx)
	default:
		return clipboardImage{}, errClipboardToolUnavailable
	}
}

func (c systemClipboard) readLinux(ctx context.Context) (clipboardImage, error) {
	probes := []struct {
		name string
		args []string
	}{
		{"wl-paste", []string{"--type", "image/png"}},
		{"xclip", []string{"-selection", "clipboard", "-t", "image/png", "-o"}},
	}
	sawTool := false
	for _, p := range probes {
		out, err := c.run(ctx, p.name, p.args...)
		if errors.Is(err, exec.ErrNotFound) {
			continue
		}
		if ctx.Err() != nil {
			return clipboardImage{}, ctx.Err()
		}
		sawTool = true
		if err == nil && len(out) > 0 {
			return clipboardImage{MimeType: "image/png", Data: out}, nil
		}
	}
	if !sawTool {
		return clipboardImage{}, errClipboardToolUnavailable
	}
	return clipboardImage{}, errNoClipboardImage
}

// readDarwin asks AppleScript for the clipboard as PNG and writes it to a temp
// file, since osascript cannot print binary data to stdout.
func (c systemClipboard) readDarwin(ctx context.Context) (clipboardImage, error) {
	f, err := os.CreateTemp("", "pi-clip-*.png")
	if err != nil {
		return clipboardImage{}, err
	}
	path := f.Name()
	_ = f.Close()
	defer func() { _ = os.Remove(path) }()

	script := []string{
		"-e", "try",
		"-e", "set d to (the clipboard as «class PNGf»)",
		"-e", fmt.Sprintf(`set f to open for access POSIX file %q with write permission`, path),
		"-e", "set eof f to 0",
		"-e", "write d to f",
		"-e", "close access f",
		"-e", "on error",
		"-e", "error \"no image\"",
		"-e", "end try",
	}
	if _, err := c.run(ctx, "osascript", script...); err != nil {
		if ctx.Err() != nil {
			return clipboardImage{}, ctx.Err()
		}
		if errors.Is(err, exec.ErrNotFound) {
			return clipboardImage{}, errClipboardToolUnavailable
		}
		return clipboardImage{}, errNoClipboardImage
	}
	data, err := os.ReadFile(path)
	if err != nil || len(data) == 0 {
		return clipboardImage{}, errNoClipboardImage
	}
	return clipboardImage{MimeType: "image/png", Data: data}, nil
}

// pendingImage is an image attached to the next prompt, shown as a pill above
// the editor. Data is base64 so it can go straight into the RPC payload.
type pendingImage struct {
	MimeType string
	Data     string
	Bytes    int
}

// clipboardImageMsg carries the result of a Ctrl+V probe back to Update.
type clipboardImageMsg struct {
	img clipboardImage
	err error
}

// readClipboardImageCmd probes the clipboard off the Update loop.
func readClipboardImageCmd(reader clipboardImageReader) tea.Cmd {
	return func() tea.Msg {
		ctx, cancel := context.WithTimeout(context.Background(), clipboardReadTimeout)
		defer cancel()
		img, err := reader.ReadImage(ctx)
		return clipboardImageMsg{img: img, err: err}
	}
}

// clipboardNotice is the user-facing notice for a failed clipboard probe.
func clipboardNotice(err error) string {
	switch {
	case errors.Is(err, errNoClipboardImage):
		return "No image on clipboard"
	case errors.Is(err, errClipboardToolUnavailable):
		return "Image paste needs wl-paste or xclip (Linux) or osascript (macOS)"
	default:
		return "Clipboard image read failed: " + err.Error()
	}
}

// encodePendingImage base64-encodes a clipboard image for attachment.
func encodePendingImage(img clipboardImage) pendingImage {
	return pendingImage{
		MimeType: img.MimeType,
		Data:     base64.StdEncoding.EncodeToString(img.Data),
		Bytes:    len(img.Data),
	}
}

// attachPendingImagesLocked puts the pending images into an RPC params map,
// clears a.pendingImages, and returns the attached slice so callers can
// restore them if the RPC fails. Caller must hold a.mu.
func (a *App) attachPendingImagesLocked(params map[string]any) []pendingImage {
	if len(a.pendingImages) == 0 {
		return nil
	}
	attached := append([]pendingImage(nil), a.pendingImages...)
	imgs := make([]map[string]any, 0, len(attached))
	for _, img := range attached {
		imgs = append(imgs, map[string]any{"type": "image", "mimeType": img.MimeType, "data": img.Data})
	}
	params["images"] = imgs
	a.pendingImages = nil
	return attached
}

// pendingImageStripLines renders one line of pills, one per pending image.
// It returns nil when no images are pending.
func (a *App) pendingImageStripLines(cols int) []string {
	if len(a.pendingImages) == 0 {
		return nil
	}
	parts := make([]string, 0, len(a.pendingImages))
	for i, img := range a.pendingImages {
		parts = append(parts, fmt.Sprintf("[image #%d · %d KB]", i+1, (img.Bytes+1023)/1024))
	}
	line := strings.Join(parts, " ") + "  (Backspace on empty editor removes last)"
	return []string{truncateToWidth(line, cols)}
}
