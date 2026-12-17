package main

import (
	"context"
	"fmt"
	"os"
	"os/signal"
	"syscall"

	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintf(os.Stderr, "pi-native-tui: %v\n", err)
		os.Exit(1)
	}
}

func run(args []string) error {
	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()

	piBin := os.Getenv("PI_BIN")
	if piBin == "" {
		piBin = "pi"
	}
	rpcArgs := append([]string{"--mode", "rpc"}, args...)
	client, err := rpc.StartProcess(ctx, piBin, rpcArgs...)
	if err != nil {
		return err
	}
	defer func() {
		_ = client.Close()
	}()

	cols, rows := queryWindowSize(os.Stdout)

	app := NewApp(AppConfig{
		Client:       client,
		In:           os.Stdin,
		Out:          os.Stdout,
		Columns:      cols,
		Rows:         rows,
		PerfLogPath:  os.Getenv("PI_NATIVE_TUI_PERF_LOG"),
		DebugLogPath: os.Getenv("PI_NATIVE_TUI_LOG"),
	})
	return app.Run(ctx)
}
