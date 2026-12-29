package session

import (
	"errors"
	"strings"
	"testing"
	"time"
)

// A transcript shaped like a real one: a conversation, a tool call and its result, one
// whale snapshot, one log-only core record, and one responsiveness window. The byte
// counts are whatever the lines are, so the shares are checked against the lines
// themselves rather than against a number copied out of the file.
const transcript = `{"type":"session","id":"s1","timestamp":"2026-10-18T05:00:00.000Z"}
{"type":"message","timestamp":"2026-10-18T05:00:01.000Z","message":{"role":"user","content":[{"type":"text","text":"make it faster"}]}}
{"type":"message","timestamp":"2026-10-18T05:00:02.000Z","message":{"role":"assistant","content":[{"type":"toolCall","id":"c1","name":"bash","arguments":{}}]}}
{"type":"message","timestamp":"2026-10-18T05:00:12.000Z","message":{"role":"toolResult","toolCallId":"c1","toolName":"bash","content":[{"type":"text","text":"ok"}]}}
{"type":"custom","customType":"work-control-todo-v1","timestamp":"2026-10-18T05:00:13.000Z","data":{"version":1}}
{"type":"custom","customType":"work-control-todo-v1","timestamp":"2026-10-18T05:00:14.000Z","data":{"version":1}}
{"type":"custom","customType":"pi.core-stray-output","timestamp":"2026-10-18T05:00:15.000Z","data":{"dropped":0}}
{"type":"custom_message","customType":"work-control-context-v1","timestamp":"2026-10-18T05:00:16.000Z","content":"the pile"}
{"type":"custom","customType":"pi.core-responsiveness","timestamp":"2026-10-18T05:30:00.000Z","data":{"windowMs":6000,"metrics":{"render":{"count":60,"totalMs":600,"maxMs":40},"render_request":{"count":120},"render_coalesced":{"count":60},"render_wait":{"count":60,"totalMs":300},"full_redraw":{"count":1}}}}
{"type":"custom","customType":"pi.core-responsiveness","timestamp":"2026-10-18T06:30:00.000Z","data":{"windowMs":4000,"metrics":{"render":{"count":40,"totalMs":1200,"maxMs":90},"render_request":{"count":80},"render_coalesced":{"count":40},"render_wait":{"count":40,"totalMs":200},"full_redraw":{"count":0}}}}
`

func read(t *testing.T) Stats {
	t.Helper()
	stats, err := ReadFrom(strings.NewReader(transcript), "fixture.jsonl", 0)
	if err != nil {
		t.Fatalf("ReadFrom: %v", err)
	}
	return stats
}

func TestCompositionCountsEveryEntryIntoExactlyOneBucket(t *testing.T) {
	stats := read(t)
	if stats.Entries != 10 || stats.Unparseable != 0 {
		t.Fatalf("entries = %d, unparseable = %d, want 10 and 0", stats.Entries, stats.Unparseable)
	}
	if stats.Bucket(BucketConversation).Entries != 2 {
		t.Fatalf("conversation = %+v, want the user and assistant messages", stats.Bucket(BucketConversation))
	}
	if stats.Bucket(BucketToolOutput).Entries != 1 {
		t.Fatalf("tool-output = %+v, want the one tool result", stats.Bucket(BucketToolOutput))
	}
	if whale := stats.Bucket(BucketWhale); whale.Entries != 3 {
		t.Fatalf("whale = %+v, want two todo snapshots and one context message", whale)
	}
	var counted int
	for _, bucket := range stats.Buckets {
		counted += bucket.Entries
	}
	if counted != stats.Entries {
		t.Fatalf("the buckets hold %d entries of %d: every entry must land in exactly one", counted, stats.Entries)
	}
}

func TestModelVisibleSeparatesTheLogFromTheContext(t *testing.T) {
	stats := read(t)
	// The two bare `custom` todo records are log-only; the `custom_message` context is not.
	whale := stats.Bucket(BucketWhale)
	if whale.ModelVisible == 0 || whale.ModelVisible >= whale.Bytes {
		t.Fatalf("whale model-visible = %d of %d bytes: only the context message is replayed", whale.ModelVisible, whale.Bytes)
	}
	if core := stats.Bucket(BucketCore); core.ModelVisible != 0 {
		t.Fatalf("core model-visible = %d, want 0: a `custom` record is never sent", core.ModelVisible)
	}
	if conversation := stats.Bucket(BucketConversation); conversation.ModelVisible != conversation.Bytes {
		t.Fatal("every conversation message is model-visible")
	}
}

func TestFramesAggregateTheWindowsAndTheGrowth(t *testing.T) {
	stats := read(t)
	frames := stats.Frames
	if frames.Windows != 2 || frames.Renders != 100 || frames.Requests != 200 || frames.Coalesced != 100 {
		t.Fatalf("frames = %+v, want 2 windows, 100 renders, 200 requests, 100 coalesced", frames)
	}
	if frames.RenderMs != 1800 || frames.WaitMs != 500 || frames.FullRedraws != 1 {
		t.Fatalf("frames = %+v, want 1800 ms rendering, 500 ms waiting, 1 full redraw", frames)
	}
	// 10 ms per render in the first window, 30 in the second.
	if got := frames.MeanMs(); got != 20 {
		t.Fatalf("mean = %f, want the mean of the two windows' means (20)", got)
	}
	if got := frames.MaxMs(); got != 30 {
		t.Fatalf("max = %f, want the slower window's mean (30)", got)
	}
	if got := frames.RenderShare(); got != 0.18 {
		t.Fatalf("render share = %f, want 1800 ms of 10000 ms active", got)
	}
	if got := frames.CoalescedShare(); got != 0.5 {
		t.Fatalf("coalesced share = %f, want half the requests", got)
	}
	if len(stats.Trend) != 2 || stats.Trend[0].Hour != "2026-10-18T05" || stats.Trend[1].MeanMs() != 30 {
		t.Fatalf("trend = %+v, want the two hours in order with the second slower", stats.Trend)
	}
}

func TestToolCallsAreTimedFromTheCallToTheResult(t *testing.T) {
	stats := read(t)
	if len(stats.Tools) != 1 || stats.Tools[0].Name != "bash" {
		t.Fatalf("tools = %+v, want one bash call", stats.Tools)
	}
	if stats.Tools[0].Total != 10*time.Second || stats.Tools[0].Max != 10*time.Second {
		t.Fatalf("bash = %+v, want the 10 s between the call and its result", stats.Tools[0])
	}
	total, share := stats.ToolTotal()
	if total != 10*time.Second {
		t.Fatalf("tool total = %s", total)
	}
	if share <= 0 || share > 1 {
		t.Fatalf("tool share = %f, want a fraction of the session's wall", share)
	}
}

func TestTypesCountTheSnapshotsWrittenAgain(t *testing.T) {
	stats := read(t)
	for _, row := range stats.Types {
		if row.Type == "work-control-todo-v1" {
			if row.Entries != 2 || row.MeanBytes() <= 0 {
				t.Fatalf("todo row = %+v, want two copies with a mean size", row)
			}
			return
		}
	}
	t.Fatalf("no work-control-todo-v1 row in %+v", stats.Types)
}

func TestATornLineIsCountedAndTheRestSurvives(t *testing.T) {
	body := transcript + `{"type":"message","timestamp":"2026-10-18T07:00:00.000Z","message":{"role":"us`
	stats, err := ReadFrom(strings.NewReader(body), "torn.jsonl", 0)
	if err != nil {
		t.Fatalf("a torn last line must not fail the read: %v", err)
	}
	if stats.Unparseable != 1 {
		t.Fatalf("unparseable = %d, want the one torn line", stats.Unparseable)
	}
	if stats.Frames.Windows != 2 {
		t.Fatal("the windows before the torn line must still be read")
	}
}

func TestTheReadCapSaysItTruncated(t *testing.T) {
	stats, err := ReadFrom(strings.NewReader(transcript), "capped.jsonl", 300)
	if err != nil {
		t.Fatalf("ReadFrom: %v", err)
	}
	if !stats.Truncated {
		t.Fatal("a read that stopped at the cap must say so")
	}
	if stats.Entries == 0 || stats.Entries >= 10 {
		t.Fatalf("entries = %d, want a partial transcript", stats.Entries)
	}
}

func TestLinesStateWhatTheyCannotMeasure(t *testing.T) {
	lines := strings.Join(Lines(read(t), 4), "\n")
	for _, want := range []string{"COMPOSITION", "FRAMES", "TOOL CALLS", "WHAT THIS CANNOT MEASURE", "whale"} {
		if !strings.Contains(lines, want) {
			t.Fatalf("the report is missing %q:\n%s", want, lines)
		}
	}
	// A session with no windows must say so rather than print zero frames as a finding.
	empty := Stats{}
	if got := strings.Join(Lines(empty, 4), "\n"); !strings.Contains(got, "no responsiveness windows") {
		t.Fatalf("an empty session must name the missing evidence:\n%s", got)
	}
}

func TestReadFromAcceptsStringMessageContent(t *testing.T) {
	body := `{"type":"message","timestamp":"2026-10-18T07:00:00.000Z","message":{"role":"user","content":"hello world"}}` + "\n"
	stats, err := ReadFrom(strings.NewReader(body), "str.jsonl", 0)
	if err != nil {
		t.Fatalf("ReadFrom: %v", err)
	}
	if stats.Unparseable != 0 || stats.Entries != 1 {
		t.Fatalf("stats = %+v, want Entries=1 Unparseable=0", stats)
	}
}

type errReader struct{}

func (errReader) Read([]byte) (int, error) {
	return 0, errors.New("disk read failed")
}

func TestReadFromPropagatesReaderErrorAndAvoidsBogusToolDuration(t *testing.T) {
	if _, err := ReadFrom(errReader{}, "err.jsonl", 0); err == nil {
		t.Fatal("expected ReadFrom to return non-EOF reader error")
	}

	body := `{"type":"message","message":{"role":"assistant","content":[{"type":"toolCall","id":"c1","name":"bash"}]}}` + "\n" +
		`{"type":"message","timestamp":"2026-10-18T07:00:05.000Z","message":{"role":"toolResult","toolCallId":"c1","toolName":"bash"}}` + "\n"
	stats, err := ReadFrom(strings.NewReader(body), "notime.jsonl", 0)
	if err != nil {
		t.Fatalf("ReadFrom: %v", err)
	}
	for _, tool := range stats.Tools {
		if tool.Total > time.Hour || tool.Max > time.Hour {
			t.Fatalf("bogus tool duration when timestamp missing: %+v", tool)
		}
	}
}
