package target

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

// ListenEndpoint is a loopback host and TCP port a process is listening on.
type ListenEndpoint struct {
	Host string
	Port int
}

// ListenPorts returns the TCP ports pid is listening on that are reachable at
// loopback, read from /proc alone.
//
// This is how an inspector on an ephemeral port is found by pid: the pi-inspector
// extension opens one with `inspector.open(0, "127.0.0.1")`, so the port is not 9229
// and nothing in the environment names it. The mapping is the standard one — the
// process's socket inodes from /proc/<pid>/fd, matched against the LISTEN rows of
// /proc/<pid>/net/tcp{,6} — and it needs no root for a process the caller owns.
//
// Only loopback and unspecified binds are returned: a socket bound to one specific
// non-loopback address is not reachable on loopback and is not a candidate. A wildcard
// bind is reachable on loopback and is kept; whether it is an inspector is decided by
// probing it, not by its address.
func ListenPorts(proc string, pid int) ([]int, error) {
	endpoints, err := ListenEndpoints(proc, pid)
	if err != nil {
		return nil, err
	}
	if len(endpoints) == 0 {
		return nil, nil
	}
	seen := make(map[int]bool, len(endpoints))
	ports := make([]int, 0, len(endpoints))
	for _, ep := range endpoints {
		if !seen[ep.Port] {
			seen[ep.Port] = true
			ports = append(ports, ep.Port)
		}
	}
	sort.Ints(ports)
	return ports, nil
}

// ListenEndpoints returns the loopback (host, port) pairs pid is listening on, read
// from /proc alone, preserving "::1" for IPv6-loopback-only listeners.
func ListenEndpoints(proc string, pid int) ([]ListenEndpoint, error) {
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
	seen := map[ListenEndpoint]bool{}
	for _, name := range []string{"tcp", "tcp6"} {
		raw, err := os.ReadFile(filepath.Join(root, "net", name))
		if err != nil {
			if os.IsNotExist(err) {
				continue
			}
			return nil, fmt.Errorf("pid %d: reading %s: %w", pid, name, err)
		}
		for _, ep := range parseListenEndpoints(raw, inodes) {
			seen[ep] = true
		}
	}
	endpoints := make([]ListenEndpoint, 0, len(seen))
	for ep := range seen {
		endpoints = append(endpoints, ep)
	}
	sort.Slice(endpoints, func(i, j int) bool {
		if endpoints[i].Port != endpoints[j].Port {
			return endpoints[i].Port < endpoints[j].Port
		}
		return endpoints[i].Host < endpoints[j].Host
	})
	return endpoints, nil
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
func parseListenEndpoints(raw []byte, inodes map[string]bool) []ListenEndpoint {
	var endpoints []ListenEndpoint
	for _, line := range strings.Split(string(raw), "\n") {
		fields := strings.Fields(line)
		// sl local_address rem_address st ... uid timeout inode
		if len(fields) < 10 || fields[3] != "0A" {
			continue
		}
		if !inodes[fields[9]] {
			continue
		}
		hostHex, portHex, ok := strings.Cut(fields[1], ":")
		if !ok {
			continue
		}
		probeHost, reachable := loopbackProbeHost(hostHex)
		if !reachable {
			continue
		}
		port, err := strconv.ParseUint(portHex, 16, 16)
		if err != nil || port == 0 {
			continue
		}
		endpoints = append(endpoints, ListenEndpoint{Host: probeHost, Port: int(port)})
	}
	return endpoints
}

// loopbackProbeHost maps a /proc/net/tcp{,6} local address to the loopback host
// reachable for it, or ("", false) when not loopback/unspecified.
func loopbackProbeHost(host string) (string, bool) {
	switch len(host) {
	case 8: // IPv4
		if host == "0100007F" || host == "00000000" {
			return "127.0.0.1", true
		}
		return "", false
	case 32: // IPv6
		switch host {
		case "00000000000000000000000001000000": // ::1
			return "::1", true
		case "00000000000000000000000000000000", // ::
			"0000000000000000FFFF00000100007F": // ::ffff:127.0.0.1
			return "127.0.0.1", true
		default:
			return "", false
		}
	default:
		return "", false
	}
}
