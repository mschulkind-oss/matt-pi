package cli

import (
	"errors"
	"fmt"
	"io"
	"os"

	"github.com/mschulkind-oss/pi-profiler/internal/artifact"
)

// runPromote copies one chosen artifact into docs/pi/evidence/ under the nearest
// repository root above the current working directory. It is a mode of its own and
// captures nothing.
func runPromote(src string, stdout, stderr io.Writer) int {
	wd, err := os.Getwd()
	if err != nil {
		fmt.Fprintf(stderr, "pi-profiler: resolving working directory: %v\n", err)
		return ExitFailure
	}
	dest, err := artifact.Promote(src, wd)
	if err != nil {
		fmt.Fprintf(stderr, "pi-profiler: %v\n", err)
		if errors.Is(err, artifact.ErrPromoteRefusal) {
			return ExitRefusal
		}
		return ExitFailure
	}
	fmt.Fprintln(stdout, dest)
	return ExitOK
}
