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

	restore, err := enableRawMode(os.Stdin.Fd())
	if err == nil {
		defer restore()
	}

	cols, rows := queryWindowSize(os.Stdout)
	resizeCh := make(chan [2]int, 8)
	winchCh := make(chan os.Signal, 4)
	signal.Notify(winchCh, syscall.SIGWINCH)
	defer signal.Stop(winchCh)

	go func() {
		for {
			select {
			case <-ctx.Done():
				return
			case <-winchCh:
				c, r := queryWindowSize(os.Stdout)
				select {
				case resizeCh <- [2]int{c, r}:
				default:
				}
			}
		}
	}()

	app := NewApp(AppConfig{
		Client:      client,
		In:          os.Stdin,
		Out:         os.Stdout,
		Columns:     cols,
		Rows:        rows,
		PerfLogPath: os.Getenv("PI_NATIVE_TUI_PERF_LOG"),
		ResizeCh:    resizeCh,
	})
	return app.Run(ctx)
}
