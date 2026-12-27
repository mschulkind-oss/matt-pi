// Package theme carries the Pi theme tokens that the native renderers paint
// with. A nil token means the theme does not set it, so the renderer keeps its
// built-in color.
package theme

import (
	"fmt"
	"image/color"
)

// Tokens holds one color per Pi theme token used by the native renderers.
type Tokens struct {
	Text, Muted, Dim, Accent               color.Color
	Border, BorderAccent, BorderMuted      color.Color
	Success, Error, Warning, SelectedBg    color.Color
	UserMessageBg, UserMessageText         color.Color
	ThinkingText                           color.Color
	MdHeading, MdLink, MdCode, MdCodeBlock color.Color
	MdListBullet                           color.Color
	// ToolDiffAdded, ToolDiffRemoved, and ToolDiffContext color the +N, -N, and
	// context lines of a Pi line-numbered diff (Pi's toolDiffAdded, toolDiffRemoved,
	// and toolDiffContext tokens).
	ToolDiffAdded, ToolDiffRemoved, ToolDiffContext color.Color
	// ToolPendingBg, ToolSuccessBg, and ToolErrorBg fill an expanded tool card's
	// box while it runs, after it succeeds, and after it fails.
	ToolPendingBg, ToolSuccessBg, ToolErrorBg color.Color
	// ToolTitle and ToolOutput color the header and body text inside an expanded
	// tool box (Pi's toolTitle and toolOutput tokens).
	ToolTitle, ToolOutput color.Color
	// Syntax* tokens color syntax-highlighted code inside expanded read/write
	// tool boxes (Pi's syntax* theme tokens).
	SyntaxComment, SyntaxKeyword, SyntaxFunction, SyntaxVariable color.Color
	SyntaxString, SyntaxNumber, SyntaxType                       color.Color
	SyntaxOperator, SyntaxPunctuation                            color.Color
}

// FgSGR returns the 24-bit foreground escape for c, or false when c is nil.
func FgSGR(c color.Color) (string, bool) {
	return sgr(38, c)
}

// BgSGR returns the 24-bit background escape for c, or false when c is nil.
func BgSGR(c color.Color) (string, bool) {
	return sgr(48, c)
}

func sgr(layer int, c color.Color) (string, bool) {
	if c == nil {
		return "", false
	}
	r, g, b, _ := c.RGBA()
	return fmt.Sprintf("\x1b[%d;2;%d;%d;%dm", layer, r>>8, g>>8, b>>8), true
}
