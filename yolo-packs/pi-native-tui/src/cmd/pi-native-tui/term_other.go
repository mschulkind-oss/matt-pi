//go:build !linux

package main

import (
	"os"

	"github.com/charmbracelet/x/term"
)

func queryWindowSize(f *os.File) (int, int) {
	if f == nil {
		return 80, 24
	}
	w, h, err := term.GetSize(f.Fd())
	if err != nil || w <= 0 || h <= 0 {
		return 80, 24
	}
	return w, h
}
