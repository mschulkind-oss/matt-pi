package main

import (
	"reflect"
	"testing"
)

func TestParseCLI(t *testing.T) {
	t.Run("continue forwards to pi rpc", func(t *testing.T) {
		p := parseCLI([]string{"-c", "--model", "github-copilot/claude-sonnet-4"})
		if p.passthrough || p.showHelp || p.openResume {
			t.Fatalf("unexpected plan flags: %+v", p)
		}
		want := []string{"-c", "--model", "github-copilot/claude-sonnet-4"}
		if !reflect.DeepEqual(p.piArgs, want) {
			t.Fatalf("piArgs=%v want %v", p.piArgs, want)
		}
	})

	t.Run("resume opens native picker instead of passing -r to rpc", func(t *testing.T) {
		p := parseCLI([]string{"-r"})
		if !p.openResume || len(p.piArgs) != 0 {
			t.Fatalf("expected openResume=true and empty piArgs, got %+v", p)
		}
	})

	t.Run("initial prompt via -i and positional args", func(t *testing.T) {
		p := parseCLI([]string{"-c", "-i", "check status", "now"})
		if p.initialInput != "check status now" {
			t.Fatalf("initialInput=%q want %q", p.initialInput, "check status now")
		}
		if !reflect.DeepEqual(p.piArgs, []string{"-c"}) {
			t.Fatalf("piArgs=%v want [-c]", p.piArgs)
		}
	})

	t.Run("passthrough subcommands and flags", func(t *testing.T) {
		for _, args := range [][]string{
			{"update"},
			{"auth", "status"},
			{"-p", "hello"},
			{"--version"},
			{"--list-models"},
		} {
			p := parseCLI(args)
			if !p.passthrough {
				t.Fatalf("expected passthrough for %v, got %+v", args, p)
			}
		}
	})

	t.Run("help flag", func(t *testing.T) {
		p := parseCLI([]string{"--help"})
		if !p.showHelp {
			t.Fatalf("expected showHelp=true")
		}
	})
}
