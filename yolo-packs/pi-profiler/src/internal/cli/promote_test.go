package cli

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestParseArgsPromoteMode(t *testing.T) {
	opts, err := ParseArgs([]string{"--promote", "/kept/report.txt"})
	if err != nil {
		t.Fatalf("--promote alone must be accepted: %v", err)
	}
	if opts.Promote != "/kept/report.txt" {
		t.Fatalf("opts.Promote = %q, want /kept/report.txt", opts.Promote)
	}
	if _, err := ParseArgs([]string{"--promote"}); err == nil {
		t.Fatal("--promote without a value must be refused")
	}
	if _, err := ParseArgs([]string{"--promote", ""}); err == nil {
		t.Fatal("--promote with an empty path must be refused")
	}

	// --promote is a mode of its own: combining it with any capture, target, consent,
	// or output flag must be refused, even when a flag passes its default value.
	combos := [][]string{
		{"--promote", "/kept/r.txt", "--pid", "96"},
		{"--pid", "96", "--promote", "/kept/r.txt"},
		{"--promote", "/kept/r.txt", "--session", "abc"},
		{"--promote", "/kept/r.txt", "--auto"},
		{"--promote", "/kept/r.txt", "--seconds", "15"},
		{"--promote", "/kept/r.txt", "--interval-us", "10000"},
		{"--promote", "/kept/r.txt", "--port", "9229"},
		{"--promote", "/kept/r.txt", "--on-stall", "500"},
		{"--promote", "/kept/r.txt", "--spans-only"},
		{"--promote", "/kept/r.txt", "--ui"},
		{"--promote", "/kept/r.txt", "--session-log", "/kept/s.jsonl"},
		{"--promote", "/kept/r.txt", "--consent"},
		{"--promote", "/kept/r.txt", "-o", "/kept/out"},
		{"--promote", "/kept/r.txt", "--output", "/kept/out"},
		{"--promote", "/kept/r.txt", "--max-bytes", "1024"},
	}
	for _, argv := range combos {
		if _, err := ParseArgs(argv); err == nil {
			t.Errorf("%v must be refused", argv)
		}
	}
}

func chdirForTest(t *testing.T, dir string) {
	t.Helper()
	prev, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(dir); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.Chdir(prev); err != nil {
			t.Errorf("restoring cwd %q: %v", prev, err)
		}
	})
}

func TestRunPromoteCopiesAndPrintsDestination(t *testing.T) {
	base := t.TempDir()
	repo := filepath.Join(base, "repo")
	nested := filepath.Join(repo, "sub")
	if err := os.MkdirAll(filepath.Join(repo, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatal(err)
	}
	src := filepath.Join(base, "capture-report.txt")
	if err := os.WriteFile(src, []byte("top hotspot\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	chdirForTest(t, nested)
	var out, errOut bytes.Buffer
	code := Run(context.Background(), []string{"--promote", src}, &out, &errOut)
	if code != ExitOK {
		t.Fatalf("Run = %d, stderr = %q", code, errOut.String())
	}
	wantDest := filepath.Join(repo, "docs", "pi", "evidence", "capture-report.txt")
	if got := strings.TrimSpace(out.String()); got != wantDest {
		t.Fatalf("stdout = %q, want %q", got, wantDest)
	}
	if errOut.Len() != 0 {
		t.Fatalf("unexpected stderr: %q", errOut.String())
	}
	data, err := os.ReadFile(wantDest)
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != "top hotspot\n" {
		t.Fatalf("copied content = %q", data)
	}
}

func TestRunPromoteRefusals(t *testing.T) {
	base := t.TempDir()
	repo := filepath.Join(base, "repo")
	if err := os.MkdirAll(filepath.Join(repo, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	src := filepath.Join(base, "artifact.json")
	if err := os.WriteFile(src, []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	// Missing source.
	chdirForTest(t, repo)
	missing := filepath.Join(base, "missing.json")
	var out, errOut bytes.Buffer
	if code := Run(context.Background(), []string{"--promote", missing}, &out, &errOut); code != ExitRefusal {
		t.Fatalf("missing source exit = %d, want %d (stderr=%q)", code, ExitRefusal, errOut.String())
	}
	if !strings.Contains(errOut.String(), missing) || out.Len() != 0 {
		t.Fatalf("missing source stdout=%q stderr=%q", out.String(), errOut.String())
	}

	// Non-regular source (directory).
	dirSrc := filepath.Join(base, "adir")
	if err := os.MkdirAll(dirSrc, 0o755); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	errOut.Reset()
	if code := Run(context.Background(), []string{"--promote", dirSrc}, &out, &errOut); code != ExitRefusal {
		t.Fatalf("dir source exit = %d, want %d (stderr=%q)", code, ExitRefusal, errOut.String())
	}
	if !strings.Contains(errOut.String(), dirSrc) || out.Len() != 0 {
		t.Fatalf("dir source stdout=%q stderr=%q", out.String(), errOut.String())
	}

	// Destination already exists.
	evidenceDir := filepath.Join(repo, "docs", "pi", "evidence")
	if err := os.MkdirAll(evidenceDir, 0o755); err != nil {
		t.Fatal(err)
	}
	existing := filepath.Join(evidenceDir, "artifact.json")
	if err := os.WriteFile(existing, []byte("keep\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	errOut.Reset()
	if code := Run(context.Background(), []string{"--promote", src}, &out, &errOut); code != ExitRefusal {
		t.Fatalf("existing dest exit = %d, want %d (stderr=%q)", code, ExitRefusal, errOut.String())
	}
	if !strings.Contains(errOut.String(), existing) || out.Len() != 0 {
		t.Fatalf("existing dest stdout=%q stderr=%q", out.String(), errOut.String())
	}

	// No repository root.
	if _, err := os.Stat("/.git"); err != nil {
		chdirForTest(t, "/")
		out.Reset()
		errOut.Reset()
		if code := Run(context.Background(), []string{"--promote", src}, &out, &errOut); code != ExitRefusal {
			t.Fatalf("no repo root exit = %d, want %d (stderr=%q)", code, ExitRefusal, errOut.String())
		}
		if !strings.Contains(errOut.String(), "/") || out.Len() != 0 {
			t.Fatalf("no repo root stdout=%q stderr=%q", out.String(), errOut.String())
		}
	}
}
