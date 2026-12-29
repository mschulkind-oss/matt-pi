// Package artifact is where the profiler writes, and how much it may write.
//
// Requirement (3) and downside (f) fix the rules: never `/tmp`, always a kept
// directory or an explicit `-o`, and a size cap with the truncation named. A full CPU
// profile runs tens of megabytes, so a cap that fails silently would be worse than no
// cap at all — every cap here records what it dropped.
package artifact

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// DurableEnv is the environment variable the owner's briefing names for kept scratch.
const DurableEnv = "YOLO_DURABLE_DIR"

// DefaultMaxBytes caps each artifact. The bound exists so a runaway profile never
// fills a jail's disk; it is not a limit on the profile's usefulness.
const DefaultMaxBytes int64 = 16 << 20

// Truncation is one artifact that did not fit, named.
type Truncation struct {
	Artifact string
	Written  int64
	Total    int64
	Reason   string
}

func (t Truncation) String() string {
	if t.Written == 0 {
		return fmt.Sprintf("truncation: %s omitted (%s; %s)", t.Artifact, HumanBytes(t.Total), t.Reason)
	}
	return fmt.Sprintf("truncation: %s holds %s of %s (%s)", t.Artifact,
		HumanBytes(t.Written), HumanBytes(t.Total), t.Reason)
}

// Map is the JSON form of a Truncation, written into the sidecar so a machine reader
// sees the same omission a human does.
func (t Truncation) Map() map[string]any {
	return map[string]any{
		"kind": "truncation", "artifact": t.Artifact, "written_bytes": t.Written,
		"total_bytes": t.Total, "reason": t.Reason,
	}
}

// HumanBytes renders a byte count the way the report names it.
func HumanBytes(n int64) string {
	switch {
	case n >= 1<<20:
		return fmt.Sprintf("%.1f MiB", float64(n)/float64(1<<20))
	case n >= 1<<10:
		return fmt.Sprintf("%.1f KiB", float64(n)/float64(1<<10))
	default:
		return fmt.Sprintf("%d B", n)
	}
}

// ResolveDir picks the directory artifacts go into: an explicit path when given, else
// a stamped directory under the durable store. `/tmp` is refused outright — the owner
// bans it — and so is a relative path, because a jail's cwd is not a kept place.
func ResolveDir(explicit, durable string, now time.Time, pid int) (string, error) {
	if explicit != "" {
		if !filepath.IsAbs(explicit) {
			return "", fmt.Errorf("refusing -o %s: an absolute kept directory is required", explicit)
		}
		if UnderTmp(explicit) {
			return "", fmt.Errorf("refusing -o %s: /tmp is banned; use a kept directory or %s", explicit, DurableEnv)
		}
		return explicit, nil
	}
	if strings.TrimSpace(durable) == "" {
		return "", fmt.Errorf("refusing to write artifacts: %s is unset and no -o path was given", DurableEnv)
	}
	if !filepath.IsAbs(durable) {
		return "", fmt.Errorf("refusing %s=%s: an absolute path is required", DurableEnv, durable)
	}
	if UnderTmp(durable) {
		return "", fmt.Errorf("refusing %s=%s: /tmp is banned; use a kept directory", DurableEnv, durable)
	}
	stamp := now.UTC().Format("20060102T150405Z")
	return filepath.Join(durable, "pi-profiler", fmt.Sprintf("%s-%d", stamp, pid)), nil
}

// UnderTmp reports a path inside the system temporary directory. The check is by
// name (`/tmp`, `/var/tmp`) and by resolve, walking up to the nearest existing
// ancestor so a symlink into `/tmp` with non-existent children is caught too.
func UnderTmp(path string) bool {
	isTmpPrefix := func(p string) bool {
		for _, prefix := range []string{"/tmp", "/var/tmp"} {
			if p == prefix || strings.HasPrefix(p, prefix+"/") {
				return true
			}
		}
		return false
	}
	cleaned := filepath.Clean(path)
	if isTmpPrefix(cleaned) {
		return true
	}
	for cur := cleaned; ; {
		if resolved, err := filepath.EvalSymlinks(cur); err == nil {
			return isTmpPrefix(resolved)
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		cur = parent
	}
	return false
}

// Store writes capped artifacts into one directory and remembers every cap it hit.
type Store struct {
	Dir       string
	MaxBytes  int64
	files     []string
	truncated []Truncation
}

// New makes the directory (0700) and returns a store capped at maxBytes. A zero cap
// means DefaultMaxBytes.
func New(dir string, maxBytes int64) (*Store, error) {
	if maxBytes <= 0 {
		maxBytes = DefaultMaxBytes
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		return nil, err
	}
	return &Store{Dir: dir, MaxBytes: maxBytes}, nil
}

// Files lists the artifacts written, directory-relative names included.
func (s *Store) Files() []string { return append([]string(nil), s.files...) }

// Truncations lists every cap this store hit.
func (s *Store) Truncations() []Truncation { return append([]Truncation(nil), s.truncated...) }

// WriteLines writes text artifacts, cutting at a line boundary and appending the
// truncation note inside the file so the artifact itself names what it dropped.
func (s *Store) WriteLines(name string, lines []string) error {
	var builder strings.Builder
	written := 0
	cut := false
	var totalBytes int64
	for i, line := range lines {
		lineBytes := int64(len(line) + 1)
		totalBytes += lineBytes
		if !cut && int64(builder.Len())+lineBytes <= s.MaxBytes {
			builder.WriteString(line)
			builder.WriteString("\n")
			written = i + 1
		} else {
			cut = true
		}
	}
	if cut {
		note := Truncation{Artifact: name, Written: int64(builder.Len()), Total: totalBytes,
			Reason: fmt.Sprintf("cap %s reached at line %d of %d", HumanBytes(s.MaxBytes), written, len(lines))}
		s.truncated = append(s.truncated, note)
		builder.WriteString(note.String())
		builder.WriteString("\n")
	}
	return s.write(name, []byte(builder.String()))
}

// WriteJSON writes a JSON artifact on one line, or omits it and names why. A
// partially written JSON document is not a document, so an over-cap profile is
// omitted with a named reason rather than cut into something no parser would accept.
func (s *Store) WriteJSON(name string, value any) error {
	return s.writeJSON(name, value, false)
}

// WriteIndentedJSON writes the same document with two-space indentation, so a line
// diff between two runs names the fields that moved instead of replacing the whole
// file. It is for the comparison artifact, where diffing is the point; a profile is
// machine input and stays on one line.
func (s *Store) WriteIndentedJSON(name string, value any) error {
	return s.writeJSON(name, value, true)
}

func (s *Store) writeJSON(name string, value any, indent bool) error {
	encode := json.Marshal
	if indent {
		encode = func(value any) ([]byte, error) { return json.MarshalIndent(value, "", "  ") }
	}
	encoded, err := encode(value)
	if err != nil {
		return err
	}
	if int64(len(encoded)) > s.MaxBytes {
		s.truncated = append(s.truncated, Truncation{Artifact: name, Total: int64(len(encoded)),
			Reason: fmt.Sprintf("exceeds the %s cap; the artifact was omitted rather than cut into invalid JSON", HumanBytes(s.MaxBytes))})
		return nil
	}
	return s.write(name, append(encoded, '\n'))
}

// WriteJSONL writes one JSON object per line, capped by bytes. When the cap is
// reached the store appends a truncation record as the final line, so the sidecar
// stays parseable and still states what it lost.
func (s *Store) WriteJSONL(name string, records []any) error {
	var builder strings.Builder
	written := 0
	cut := false
	var totalBytes int64
	for _, record := range records {
		encoded, err := json.Marshal(record)
		if err != nil {
			return err
		}
		recBytes := int64(len(encoded) + 1)
		totalBytes += recBytes
		if !cut && int64(builder.Len())+recBytes <= s.MaxBytes {
			builder.Write(encoded)
			builder.WriteString("\n")
			written++
		} else {
			cut = true
		}
	}
	if written < len(records) {
		note := Truncation{Artifact: name, Written: int64(builder.Len()), Total: totalBytes,
			Reason: fmt.Sprintf("cap %s reached; %d of %d records written", HumanBytes(s.MaxBytes), written, len(records))}
		encoded, err := json.Marshal(note.Map())
		if err != nil {
			return err
		}
		builder.Write(encoded)
		builder.WriteString("\n")
		s.truncated = append(s.truncated, note)
	}
	return s.write(name, []byte(builder.String()))
}

func (s *Store) write(name string, data []byte) error {
	path := filepath.Join(s.Dir, name)
	if err := os.WriteFile(path, data, 0o600); err != nil {
		return err
	}
	s.files = append(s.files, path)
	return nil
}
