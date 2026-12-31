package main

import (
	"fmt"
	"strings"
)

type cliPlan struct {
	showHelp     bool
	passthrough  bool // exec pi directly without --mode rpc or Bubble Tea (e.g. update, auth, -p, --version)
	openResume   bool // intercept -r / --resume and open native resume picker on startup
	initialInput string
	piArgs       []string // args forwarded to pi (either direct passthrough or after --mode rpc)
}

var passthroughSubcommands = map[string]bool{
	"install":   true,
	"remove":    true,
	"uninstall": true,
	"update":    true,
	"list":      true,
	"config":    true,
	"auth":      true,
	"mcp":       true,
}

var passthroughFlags = map[string]bool{
	"--version":     true,
	"-v":            true,
	"--print":       true,
	"-p":            true,
	"--list-models": true,
	"--features":    true,
	"--export":      true,
}

// flagsTakingValue lists pi CLI options that consume the following argument.
var flagsTakingValue = map[string]bool{
	"--provider":             true,
	"--model":                true,
	"--api-key":              true,
	"--system-prompt":        true,
	"--append-system-prompt": true,
	"--mode":                 true,
	"--session":              true,
	"--session-id":           true,
	"--fork":                 true,
	"--session-dir":          true,
	"--agent-dir":            true,
	"--name":                 true,
	"-n":                     true,
	"--models":               true,
	"--tools":                true,
	"-t":                     true,
	"--exclude-tools":        true,
	"-xt":                    true,
	"--thinking":             true,
	"--context-limit":        true,
	"--extension":            true,
	"-e":                     true,
	"--skill":                true,
	"--prompt-template":      true,
	"--theme":                true,
	"--use-theme":            true,
	"--tui-mode":             true,
}

func parseCLI(args []string) cliPlan {
	if len(args) == 0 {
		return cliPlan{}
	}
	// First-arg subcommands (pi update, pi auth, pi install, etc.) pass straight through to pi.
	if passthroughSubcommands[args[0]] {
		return cliPlan{passthrough: true, piArgs: append([]string(nil), args...)}
	}

	var plan cliPlan
	var initialParts []string
	afterDoubleDash := false

	for i := 0; i < len(args); i++ {
		arg := args[i]
		if !afterDoubleDash && arg == "--" {
			afterDoubleDash = true
			continue
		}
		if afterDoubleDash {
			initialParts = append(initialParts, arg)
			continue
		}
		if arg == "--help" || arg == "-h" {
			return cliPlan{showHelp: true}
		}
		if passthroughFlags[arg] || strings.HasPrefix(arg, "--export=") || strings.HasPrefix(arg, "--list-models=") {
			return cliPlan{passthrough: true, piArgs: append([]string(nil), args...)}
		}
		if arg == "--mode" && i+1 < len(args) {
			if args[i+1] != "rpc" {
				return cliPlan{passthrough: true, piArgs: append([]string(nil), args...)}
			}
			i++
			continue
		}
		if strings.HasPrefix(arg, "--mode=") {
			if arg != "--mode=rpc" {
				return cliPlan{passthrough: true, piArgs: append([]string(nil), args...)}
			}
			continue
		}
		if arg == "-r" || arg == "--resume" {
			plan.openResume = true
			continue
		}
		if arg == "-i" || arg == "--initial-prompt" {
			if i+1 < len(args) {
				i++
				initialParts = append(initialParts, args[i])
			}
			continue
		}
		if strings.HasPrefix(arg, "--initial-prompt=") {
			initialParts = append(initialParts, strings.TrimPrefix(arg, "--initial-prompt="))
			continue
		}
		if flagsTakingValue[arg] {
			plan.piArgs = append(plan.piArgs, arg)
			if i+1 < len(args) {
				i++
				plan.piArgs = append(plan.piArgs, args[i])
			}
			continue
		}
		if strings.HasPrefix(arg, "-") {
			plan.piArgs = append(plan.piArgs, arg)
			continue
		}
		// Positional non-flag argument is treated as an initial prompt.
		initialParts = append(initialParts, arg)
	}

	plan.initialInput = strings.TrimSpace(strings.Join(initialParts, " "))
	return plan
}

func usageText() string {
	return strings.TrimSpace(`
pi-native-tui - Out-of-process Go native TUI frontend for Pi

Usage:
  pi-native-tui [options] [initial prompt...]
  pi-native-tui <pi-subcommand> [args...]    (passes through to pi: update, auth, install, mcp, ...)

Common options:
  -c, --continue                 Continue the most recent session for this directory
  -r, --resume                   Open the native session resume picker on startup
  -i, --initial-prompt <text>    Start interactively and immediately send <text>
  --model <provider/id[:level]>  Select initial model (and optional thinking level)
  --thinking <level>             Set thinking level (off, minimal, low, medium, high, xhigh, max)
  --session <path|id>            Open a specific session by path or ID
  --fork <path|id>               Fork a session into the current directory
  --no-session                   Run an ephemeral session without saving
  -p, --print                    Non-interactive print mode (passed through to pi)
  -v, --version                  Show pi version (passed through to pi)
  -h, --help                     Show this help

All other pi flags (--provider, -e/--extension, --no-extensions, --offline, etc.)
and subcommands (update, auth, mcp, install, remove, list, config) are forwarded to pi.

Environment (bounded rotating logs are ON by default under ~/.pi/agent/logs/):
  PI_NATIVE_TUI_LOG=<path|off>         RPC/event/stderr log (default: ~/.pi/agent/logs/native-tui.jsonl, max 4 MiB)
  PI_NATIVE_TUI_PERF_LOG=<path|off>    Frame perf log (default: ~/.pi/agent/logs/native-tui-perf.jsonl, max 4 MiB)
  PI_NATIVE_TUI_PERF_VERBOSE=1         Log every frame instead of only >=16ms slow frames + 100-frame summaries
  PI_BIN=<path>                        Override the pi binary (default: pi)
`) + "\n"
}

func formatCLIError(err error) string {
	return fmt.Sprintf("pi-native-tui: %v\n", err)
}
