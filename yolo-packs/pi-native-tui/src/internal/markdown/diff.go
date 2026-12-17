package markdown

import "strings"

// IsUnifiedDiff reports whether text looks like a unified diff.
func IsUnifiedDiff(text string) bool {
	if text == "" {
		return false
	}
	hasHunk := false
	hasOld := false
	hasNew := false
	for _, line := range strings.Split(text, "\n") {
		if strings.HasPrefix(line, "diff --git ") {
			return true
		}
		if strings.HasPrefix(line, "--- ") {
			hasOld = true
		} else if strings.HasPrefix(line, "+++ ") {
			hasNew = true
		} else if strings.HasPrefix(line, "@@ ") && strings.Contains(line[3:], " @@") {
			hasHunk = true
		}
		if hasHunk || (hasOld && hasNew) {
			return true
		}
	}
	return false
}

// RenderDiffLines renders unified diff text with calm red/green 24-bit
// backgrounds (#12261E for additions, #2A1519 for deletions) and #161B22
// context surface.
func RenderDiffLines(diffText string, width int, streaming bool) []string {
	accent := fgAccentSettled
	if streaming {
		accent = fgAccentStream
	}
	rawLines := strings.Split(strings.TrimSuffix(diffText, "\n"), "\n")
	out := make([]string, 0, len(rawLines))
	for _, line := range rawLines {
		bar := accent + "▎ "
		switch {
		case strings.HasPrefix(line, "+++ ") || strings.HasPrefix(line, "--- ") || strings.HasPrefix(line, "diff --git ") || strings.HasPrefix(line, "index "):
			out = append(out, padSurfaceLine(bar+sgrBold+fgH2+line, bgCodeSurface, width))
		case strings.HasPrefix(line, "@@"):
			out = append(out, padSurfaceLine(bar+fgDiffHunk+line, bgCodeSurface, width))
		case strings.HasPrefix(line, "+"):
			out = append(out, padSurfaceLine(bar+fgDiffAdd+line, bgDiffAdd, width))
		case strings.HasPrefix(line, "-"):
			out = append(out, padSurfaceLine(bar+fgDiffDel+line, bgDiffDel, width))
		default:
			out = append(out, padSurfaceLine(bar+fgText+line, bgCodeSurface, width))
		}
	}
	return out
}
