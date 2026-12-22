package main

import (
	"os"
	"runtime/debug"
	"strings"
)

// Stamped at build time via -ldflags; falls back to Go's embedded VCS metadata.
var (
	buildCommit     = ""
	buildCommitTime = ""
	buildDirty      = ""
)

type nativeBuildInfo struct {
	Commit     string
	CommitTime string
	Dirty      string // "true", "false", or ""
}

func resolveNativeBuildInfo() nativeBuildInfo {
	info := nativeBuildInfo{
		Commit:     strings.TrimSpace(buildCommit),
		CommitTime: strings.TrimSpace(buildCommitTime),
		Dirty:      strings.TrimSpace(buildDirty),
	}
	if bi, ok := debug.ReadBuildInfo(); ok {
		for _, setting := range bi.Settings {
			switch setting.Key {
			case "vcs.revision":
				if info.Commit == "" || info.Commit == "unknown" {
					info.Commit = setting.Value
				}
			case "vcs.time":
				if info.CommitTime == "" || info.CommitTime == "unknown" {
					info.CommitTime = setting.Value
				}
			case "vcs.modified":
				if info.Dirty == "" || info.Dirty == "unknown" {
					info.Dirty = setting.Value
				}
			}
		}
	}
	return info
}

func exportNativeBuildInfoEnv() {
	info := resolveNativeBuildInfo()
	if info.Commit != "" && info.Commit != "unknown" {
		_ = os.Setenv("PI_NATIVE_TUI_COMMIT", info.Commit)
	}
	if info.CommitTime != "" && info.CommitTime != "unknown" {
		_ = os.Setenv("PI_NATIVE_TUI_COMMIT_TIME", info.CommitTime)
	}
	if info.Dirty == "true" || info.Dirty == "false" {
		_ = os.Setenv("PI_NATIVE_TUI_DIRTY", info.Dirty)
	}
}
