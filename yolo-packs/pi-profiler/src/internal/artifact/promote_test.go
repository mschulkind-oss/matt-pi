package artifact

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPromoteCopiesFileAndCreatesEvidenceDir(t *testing.T) {
	base := t.TempDir()
	repo := filepath.Join(base, "repo")
	nested := filepath.Join(repo, "tools", "pi-profiler")
	if err := os.MkdirAll(filepath.Join(repo, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatal(err)
	}

	srcDir := filepath.Join(base, "kept")
	if err := os.MkdirAll(srcDir, 0o755); err != nil {
		t.Fatal(err)
	}
	src := filepath.Join(srcDir, "20261125-summary.json")
	payload := []byte("{\"samples\": 42}\n")
	if err := os.WriteFile(src, payload, 0o600); err != nil {
		t.Fatal(err)
	}

	dest, err := Promote(src, nested)
	if err != nil {
		t.Fatalf("Promote(%q, %q) = %v", src, nested, err)
	}
	wantDest := filepath.Join(repo, "docs", "pi", "evidence", "20261125-summary.json")
	if dest != wantDest {
		t.Fatalf("dest = %q, want %q", dest, wantDest)
	}
	got, err := os.ReadFile(dest)
	if err != nil {
		t.Fatalf("reading promoted file: %v", err)
	}
	if !bytes.Equal(got, payload) {
		t.Fatalf("promoted bytes = %q, want %q", got, payload)
	}
}

func TestPromoteFindsWorktreeGitFileRoot(t *testing.T) {
	base := t.TempDir()
	repo := filepath.Join(base, "worktree")
	nested := filepath.Join(repo, "sub", "dir")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, ".git"), []byte("gitdir: /somewhere\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	src := filepath.Join(base, "report.txt")
	if err := os.WriteFile(src, []byte("ranked hotspots\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	dest, err := Promote(src, nested)
	if err != nil {
		t.Fatalf("Promote in worktree = %v", err)
	}
	wantDest := filepath.Join(repo, "docs", "pi", "evidence", "report.txt")
	if dest != wantDest {
		t.Fatalf("dest = %q, want %q", dest, wantDest)
	}
}

func TestPromoteRefusesMissingSourceWithoutWriting(t *testing.T) {
	base := t.TempDir()
	repo := filepath.Join(base, "repo")
	if err := os.MkdirAll(filepath.Join(repo, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	missing := filepath.Join(base, "does-not-exist.txt")

	_, err := Promote(missing, repo)
	if !errors.Is(err, ErrPromoteRefusal) {
		t.Fatalf("missing source err = %v, want ErrPromoteRefusal", err)
	}
	if !strings.Contains(err.Error(), missing) {
		t.Fatalf("error %q must name source path %q", err.Error(), missing)
	}
	if _, statErr := os.Stat(filepath.Join(repo, "docs")); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("refusal must write nothing, but docs/ exists (stat err = %v)", statErr)
	}
}

func TestPromoteRefusesNonRegularSourceWithoutWriting(t *testing.T) {
	base := t.TempDir()
	repo := filepath.Join(base, "repo")
	if err := os.MkdirAll(filepath.Join(repo, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	dirSrc := filepath.Join(base, "a-run-dir")
	if err := os.MkdirAll(dirSrc, 0o755); err != nil {
		t.Fatal(err)
	}

	_, err := Promote(dirSrc, repo)
	if !errors.Is(err, ErrPromoteRefusal) {
		t.Fatalf("directory source err = %v, want ErrPromoteRefusal", err)
	}
	if !strings.Contains(err.Error(), dirSrc) {
		t.Fatalf("error %q must name source path %q", err.Error(), dirSrc)
	}
	if _, statErr := os.Stat(filepath.Join(repo, "docs")); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("refusal must write nothing, but docs/ exists (stat err = %v)", statErr)
	}
}

func TestPromoteRefusesExistingDestinationWithoutOverwriting(t *testing.T) {
	base := t.TempDir()
	repo := filepath.Join(base, "repo")
	evidenceDir := filepath.Join(repo, "docs", "pi", "evidence")
	if err := os.MkdirAll(filepath.Join(repo, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(evidenceDir, 0o755); err != nil {
		t.Fatal(err)
	}
	existing := filepath.Join(evidenceDir, "report.txt")
	original := []byte("original kept record\n")
	if err := os.WriteFile(existing, original, 0o644); err != nil {
		t.Fatal(err)
	}
	src := filepath.Join(base, "report.txt")
	if err := os.WriteFile(src, []byte("new content\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	_, err := Promote(src, repo)
	if !errors.Is(err, ErrPromoteRefusal) {
		t.Fatalf("existing destination err = %v, want ErrPromoteRefusal", err)
	}
	if !strings.Contains(err.Error(), existing) {
		t.Fatalf("error %q must name destination path %q", err.Error(), existing)
	}
	got, readErr := os.ReadFile(existing)
	if readErr != nil {
		t.Fatal(readErr)
	}
	if !bytes.Equal(got, original) {
		t.Fatalf("existing file was modified: got %q, want %q", got, original)
	}
}

func TestPromoteRefusesWhenNoRepoRootFound(t *testing.T) {
	if _, err := os.Stat("/.git"); err == nil {
		t.Skip("/.git exists in this environment")
	}
	src := filepath.Join(t.TempDir(), "report.txt")
	if err := os.WriteFile(src, []byte("content\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	_, err := Promote(src, "/")
	if !errors.Is(err, ErrPromoteRefusal) {
		t.Fatalf("no repo root err = %v, want ErrPromoteRefusal", err)
	}
	if !strings.Contains(err.Error(), "/") {
		t.Fatalf("error %q must name search path", err.Error())
	}
}
