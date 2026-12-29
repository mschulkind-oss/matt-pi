package target

import (
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"testing"
)

// fakeListenProc builds a /proc-shaped tree with the given socket inodes and one
// /proc/<pid>/net/tcp{,6} table each, so discovery is exercised without a real target.
func fakeListenProc(t *testing.T, pid int, inodes []string, tcp, tcp6 string) string {
	t.Helper()
	root := t.TempDir()
	dir := filepath.Join(root, strconv.Itoa(pid))
	fd := filepath.Join(dir, "fd")
	if err := os.MkdirAll(fd, 0o755); err != nil {
		t.Fatal(err)
	}
	for index, inode := range inodes {
		if err := os.Symlink("socket:["+inode+"]", filepath.Join(fd, strconv.Itoa(index+3))); err != nil {
			t.Fatal(err)
		}
	}
	// A non-socket descriptor must be ignored, not fail the read.
	if err := os.Symlink("/dev/null", filepath.Join(fd, "0")); err != nil {
		t.Fatal(err)
	}
	net := filepath.Join(dir, "net")
	if err := os.MkdirAll(net, 0o755); err != nil {
		t.Fatal(err)
	}
	if tcp != "" {
		if err := os.WriteFile(filepath.Join(net, "tcp"), []byte(tcp), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if tcp6 != "" {
		if err := os.WriteFile(filepath.Join(net, "tcp6"), []byte(tcp6), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

const tcpHeader = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"

func TestListenPortsFindsTheProcessesOwnLoopbackListener(t *testing.T) {
	// 0x1F90 = 8080, 0x238C = 9100. The first row is another process's socket (inode
	// 999), the second is a non-loopback bind, the third is the target's own listener.
	tcp := tcpHeader +
		"   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 999 1\n" +
		"   1: 08080808:238C 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 42 1\n" +
		"   2: 0100007F:238C 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 42 1\n"
	root := fakeListenProc(t, 77, []string{"42"}, tcp, "")
	ports, err := ListenPorts(root, 77)
	if err != nil {
		t.Fatal(err)
	}
	if want := []int{9100}; !reflect.DeepEqual(ports, want) {
		t.Fatalf("ListenPorts = %v, want %v", ports, want)
	}
}

func TestListenPortsReadsIPv6AndWildcardBinds(t *testing.T) {
	// ::1:9229 (0x240D) and 0.0.0.0:5000 (0x1388) are both reachable at 127.0.0.1.
	tcp := tcpHeader +
		"   0: 00000000:1388 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 7 1\n"
	tcp6 := tcpHeader +
		"   0: 00000000000000000000000001000000:240D 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 8 1\n"
	root := fakeListenProc(t, 78, []string{"7", "8"}, tcp, tcp6)
	ports, err := ListenPorts(root, 78)
	if err != nil {
		t.Fatal(err)
	}
	if want := []int{5000, 9229}; !reflect.DeepEqual(ports, want) {
		t.Fatalf("ListenPorts = %v, want %v", ports, want)
	}
}

func TestListenPortsIgnoresEstablishedSocketsAndOtherProcesses(t *testing.T) {
	// State 01 is ESTABLISHED, not LISTEN; inode 5 belongs to nobody in this process.
	tcp := tcpHeader +
		"   0: 0100007F:1F90 0100007F:D431 01 00000000:00000000 00:00000000 00000000  1000        0 5 1\n"
	root := fakeListenProc(t, 79, []string{"6"}, tcp, "")
	ports, err := ListenPorts(root, 79)
	if err != nil {
		t.Fatal(err)
	}
	if len(ports) != 0 {
		t.Fatalf("ListenPorts = %v, want none", ports)
	}
}

func TestListenPortsRefusesAnUnreadableProcess(t *testing.T) {
	if _, err := ListenPorts(t.TempDir(), 4242); err == nil {
		t.Fatal("ListenPorts on a missing pid must fail, not report no ports")
	}
}

func TestListenEndpointsPreservesIPv6OnlyLoopbackHost(t *testing.T) {
	tcp6 := tcpHeader +
		"   0: 00000000000000000000000001000000:240D 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 8 1\n"
	root := fakeListenProc(t, 80, []string{"8"}, "", tcp6)
	eps, err := ListenEndpoints(root, 80)
	if err != nil {
		t.Fatal(err)
	}
	want := []ListenEndpoint{{Host: "::1", Port: 9229}}
	if !reflect.DeepEqual(eps, want) {
		t.Fatalf("ListenEndpoints = %+v, want %+v", eps, want)
	}
}
