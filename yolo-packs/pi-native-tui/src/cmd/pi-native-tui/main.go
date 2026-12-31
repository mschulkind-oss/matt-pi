package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"syscall"

	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

func main() {
	if err := run(os.Args[1:]); err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			os.Exit(exitErr.ExitCode())
		}
		fmt.Fprint(os.Stderr, formatCLIError(err))
		os.Exit(1)
	}
}

func run(args []string) error {
	plan := parseCLI(args)
	if plan.showHelp {
		fmt.Print(usageText())
		return nil
	}

	piBin := os.Getenv("PI_BIN")
	if piBin == "" {
		piBin = "pi"
	}

	if plan.passthrough {
		sigCh := make(chan os.Signal, 1)
		signal.Notify(sigCh, syscall.SIGINT)
		defer signal.Stop(sigCh)
		cmd := exec.Command(piBin, plan.piArgs...)
		cmd.Stdin = os.Stdin
		cmd.Stdout = os.Stdout
		cmd.Stderr = os.Stderr
		return cmd.Run()
	}

	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()

	exportNativeBuildInfoEnv()

	rpcArgs := append([]string{"--mode", "rpc"}, plan.piArgs...)
	client, err := rpc.StartProcess(ctx, piBin, rpcArgs...)
	if err != nil {
		return err
	}
	defer func() {
		_ = client.Close()
	}()

	cols, rows := queryWindowSize(os.Stdout)
	debugLogPath, perfLogPath, perfSlowOnly := resolveDefaultLogConfig()

	app := NewApp(AppConfig{
		Client:                client,
		In:                    os.Stdin,
		Out:                   os.Stdout,
		Columns:               cols,
		Rows:                  rows,
		PerfLogPath:           perfLogPath,
		PerfSlowOnly:          perfSlowOnly,
		DebugLogPath:          debugLogPath,
		StartWithResumePicker: plan.openResume,
		InitialPrompt:         plan.initialInput,
	})
	return app.Run(ctx)
}
