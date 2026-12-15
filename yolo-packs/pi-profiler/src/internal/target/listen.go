package target

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

// ListenPorts returns the TCP ports pid is listening on that are reachable at
// 127.0.0.1, read from /proc alone.
//
// This is how an inspector on an ephemeral port is found by pid: the pi-inspector
// extension opens one with `inspector.open(0, "127.0.0.1")`, so the port is not 9229
// and nothing in the environment names it. The mapping is the standard one — the
// process's socket inodes from /proc/<pid>/fd, matched against the LISTEN rows of
// /proc/<pid>/net/tcp{,6} — and it needs no root for a process the caller owns.
//
// Only loopback and unspecified binds are returned: the profiler connects to
// 127.0.0.1, so a socket bound to one specific non-loopback address is not reachable
// there and is not a candidate. A wildcard bind is reachable at 127.0.0.1 and is kept;
// whether it is an inspector is decided by probing it, not by its address.
func ListenPorts(proc string, pid int) ([]int, error) {
	if pid <= 0 {
		return nil, fmt.Errorf("pid must be positive, got %d", pid)
	}
	root := filepath.Join(proc, strconv.Itoa(pid))
	inodes, err := socketInodes(filepath.Join(root, "fd"))
	if err != nil {
		return nil, err
	}
	if len(inodes) == 0 {
		return nil, nil
	}
	seen := map[int]bool{}
	for _, name := range []string{"tcp", "tcp6"} {
		raw, err := os.ReadFile(filepath.Join(root, "net", name))
		if err != nil {
			if os.IsNotExist(err) {
				continue
			}
			return nil, fmt.Errorf("pid %d: reading %s: %w", pid, name, err)
		}
		for _, port := range parseListen(raw, inodes) {
			seen[port] = true
		}
	}
	ports := make([]int, 0, len(seen))
	for port := range seen {
		ports = append(ports, port)
	}
	sort.Ints(ports)
	return ports, nil
}

// socketInodes is the set of socket inode numbers the process holds open.
func socketInodes(fdDir string) (map[string]bool, error) {
	entries, err := os.ReadDir(fdDir)
	if err != nil {
		return nil, fmt.Errorf("reading %s: %w", fdDir, err)
	}
	inodes := map[string]bool{}
	for _, entry := range entries {
		target, err := os.Readlink(filepath.Join(fdDir, entry.Name()))
		if err != nil {
			// A descriptor can close between the readdir and the readlink; that is
			// not an error, it is one fewer socket to consider.
			continue
		}
		if inode, ok := strings.CutPrefix(target, "socket:["); ok {
			inodes[strings.TrimSuffix(inode, "]")] = true
		}
	}
	return inodes, nil
}

// parseListen reads the LISTEN rows of one /proc/net/tcp{,6} table and returns the
// ports whose socket inode the process holds and whose local address is reachable at
// 127.0.0.1.
func parseListen(raw []byte, inodes map[string]bool) []int {
	var ports []int
	for _, line := range strings.Split(string(raw), "\n") {
		fields := strings.Fields(line)
		// sl local_address rem_address st ... uid timeout inode
		if len(fields) < 10 || fields[3] != "0A" {
			continue
		}
		if !inodes[fields[9]] {
			continue
		}
		host, portHex, ok := strings.Cut(fields[1], ":")
		if !ok || !reachableAtLoopback(host) {
			continue
		}
		port, err := strconv.ParseUint(portHex, 16, 16)
		if err != nil || port == 0 {
			continue
		}
		ports = append(ports, int(port))
	}
	return ports
}

// reachableAtLoopback reports whether a /proc/net/tcp local address is loopback or
// unspecified. The kernel prints each 32-bit word little-endian, so 127.0.0.1 is
// "0100007F" and ::1 is "00000000000000000000000001000000".
func reachableAtLoopback(host string) bool {
	switch len(host) {
	case 8: // IPv4
		return host == "0100007F" || host == "00000000"
	case 32: // IPv6
		return host == "00000000000000000000000001000000" || // ::1
			host == "00000000000000000000000000000000" || // ::
			host == "0000000000000000FFFF00000100007F" // ::ffff:127.0.0.1
	default:
		return false
	}
}
