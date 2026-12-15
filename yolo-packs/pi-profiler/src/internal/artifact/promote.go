package artifact

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

// EvidenceRelDir is the repository-relative directory where promoted artifacts land
// (docs/reference/pi-profiler.md, OQ-PP3 option B).
var EvidenceRelDir = filepath.Join("docs", "pi", "evidence")

// ErrPromoteRefusal marks a promotion refusal: missing or non-regular source,
// existing destination, or no repository root found.
var ErrPromoteRefusal = errors.New("promote refused")

type promoteRefusal struct{ msg string }

func (e promoteRefusal) Error() string { return e.msg }
func (e promoteRefusal) Unwrap() error { return ErrPromoteRefusal }

// FindRepoRoot walks up from startDir to the nearest directory containing a .git
// entry (directory or worktree file).
func FindRepoRoot(startDir string) (string, error) {
	dir, err := filepath.Abs(startDir)
	if err != nil {
		return "", fmt.Errorf("resolving working directory %s: %w", startDir, err)
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, ".git")); err == nil {
			return dir, nil
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return "", promoteRefusal{fmt.Sprintf("no repository root (.git) found above %s", startDir)}
		}
		dir = parent
	}
}

// Promote copies one regular file src into docs/pi/evidence/<basename(src)> under the
// nearest repository root above workDir. It creates docs/pi/evidence/ if absent and
// returns the destination path.
//
// It refuses (wrapping ErrPromoteRefusal) and writes nothing when src is missing or
// not a regular file, when no repository root is found, or when the destination
// already exists.
func Promote(src, workDir string) (string, error) {
	info, err := os.Stat(src)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", promoteRefusal{fmt.Sprintf("source %s does not exist", src)}
		}
		return "", promoteRefusal{fmt.Sprintf("source %s cannot be read: %v", src, err)}
	}
	if !info.Mode().IsRegular() {
		return "", promoteRefusal{fmt.Sprintf("source %s is not a regular file", src)}
	}

	root, err := FindRepoRoot(workDir)
	if err != nil {
		return "", err
	}

	destDir := filepath.Join(root, EvidenceRelDir)
	dest := filepath.Join(destDir, filepath.Base(src))
	if _, err := os.Lstat(dest); err == nil {
		return "", promoteRefusal{fmt.Sprintf("destination %s already exists; refusing to overwrite", dest)}
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", fmt.Errorf("checking destination %s: %w", dest, err)
	}

	in, err := os.Open(src)
	if err != nil {
		return "", fmt.Errorf("opening source %s: %w", src, err)
	}
	defer in.Close()

	if err := os.MkdirAll(destDir, 0o755); err != nil {
		return "", fmt.Errorf("creating %s: %w", destDir, err)
	}

	out, err := os.OpenFile(dest, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
	if err != nil {
		if errors.Is(err, os.ErrExist) {
			return "", promoteRefusal{fmt.Sprintf("destination %s already exists; refusing to overwrite", dest)}
		}
		return "", fmt.Errorf("creating destination %s: %w", dest, err)
	}

	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		os.Remove(dest)
		return "", fmt.Errorf("copying %s to %s: %w", src, dest, err)
	}
	if err := out.Close(); err != nil {
		os.Remove(dest)
		return "", fmt.Errorf("closing destination %s: %w", dest, err)
	}
	return dest, nil
}
