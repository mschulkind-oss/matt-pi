//go:build !linux

package main

import "os"

func enableRawMode(_ uintptr) (func(), error) {
	return func() {}, nil
}

func queryWindowSize(_ *os.File) (int, int) {
	return 80, 24
}
