package main

import (
	"strings"
	"testing"

	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

// The provider prefix "(provider)" appears only when more than one provider is
// available, as in Core's footer.
func TestFooterPrefixesProviderOnlyWithSeveralProviders(t *testing.T) {
	app := footerTestApp(t, nil)
	footerTestState(t, app)
	app.mu.Lock()
	defer app.mu.Unlock()
	app.footerStats = &rpc.SessionStats{}
	app.footerStats.Footer = &rpc.FooterStats{AvailableProviderCount: 1}
	if line2 := stripTestANSI(app.defaultFooterLinesLocked(120, app.palette)[1]); strings.Contains(line2, "(anthropic)") {
		t.Fatalf("one provider should not prefix the model: %q", line2)
	}
	app.footerStats.Footer.AvailableProviderCount = 2
	if line2 := stripTestANSI(app.defaultFooterLinesLocked(120, app.palette)[1]); !strings.HasSuffix(line2, "(anthropic) Demo Model • high") {
		t.Fatalf("several providers should prefix the model, got %q", line2)
	}
}
