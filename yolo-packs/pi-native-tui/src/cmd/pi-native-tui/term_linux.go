//go:build linux

package main

import (
	"os"
	"syscall"
	"unsafe"
)

const (
	ioctlTCGETS     = 0x5401
	ioctlTCSETS     = 0x5402
	ioctlTIOCGWINSZ = 0x5413
)

type winsize struct {
	Row    uint16
	Col    uint16
	Xpixel uint16
	Ypixel uint16
}

// queryWindowSize returns the terminal's (columns, rows), defaulting to (80, 24).
func queryWindowSize(f *os.File) (int, int) {
	if f == nil {
		return 80, 24
	}
	var ws winsize
	_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, f.Fd(), ioctlTIOCGWINSZ, uintptr(unsafe.Pointer(&ws)))
	if errno != 0 || ws.Col == 0 || ws.Row == 0 {
		return 80, 24
	}
	return int(ws.Col), int(ws.Row)
}
