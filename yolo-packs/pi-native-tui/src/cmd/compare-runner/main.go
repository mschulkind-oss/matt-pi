package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"

	"github.com/charmbracelet/x/ansi"
	"github.com/mschulkind-oss/pi-native-tui/internal/markdown"
)

type CompareInput struct {
	Widths   []int            `json:"widths"`
	Fixtures []CompareFixture `json:"fixtures"`
}

type CompareFixture struct {
	ID            string                 `json:"id"`
	Kind          string                 `json:"kind"`
	Title         string                 `json:"title,omitempty"`
	GeometryGroup string                 `json:"geometryGroup,omitempty"`
	Data          *RowInput              `json:"data,omitempty"`
	Expanded      bool                   `json:"expanded,omitempty"`
	Hovered       bool                   `json:"hovered,omitempty"`
	Activity      []SummaryActivityInput `json:"activity,omitempty"`
	Collapse      bool                   `json:"collapse,omitempty"`
	Incomplete    bool                   `json:"incomplete,omitempty"`
	Timing        *SummaryTimingInput    `json:"timing,omitempty"`
}

type RowInput struct {
	Origin          string `json:"origin,omitempty"`
	Type            string `json:"type"`
	Description     string `json:"description"`
	Metadata        string `json:"metadata"`
	Spinner         string `json:"spinner,omitempty"`
	ElapsedMs       *int64 `json:"elapsedMs,omitempty"`
	StartedAt       *int64 `json:"startedAt,omitempty"`
	EndedAt         *int64 `json:"endedAt,omitempty"`
	OutputTokens    *int   `json:"outputTokens,omitempty"`
	OutputEstimated bool   `json:"outputEstimated,omitempty"`
	OutputReasoning bool   `json:"outputReasoning,omitempty"`
	ReserveEnd      bool   `json:"reserveEnd,omitempty"`
}

type SummaryActivityInput struct {
	Kind   string `json:"kind"`
	Count  int    `json:"count,omitempty"`
	Status string `json:"status"`
}

type SummaryTimingInput struct {
	StartedAt *int64 `json:"startedAt,omitempty"`
	EndedAt   *int64 `json:"endedAt,omitempty"`
	ElapsedMs *int64 `json:"elapsedMs,omitempty"`
}

type CompareResult struct {
	ID    string `json:"id"`
	Kind  string `json:"kind"`
	Width int    `json:"width"`
	Ansi  string `json:"ansi"`
	Plain string `json:"plain"`
}

func runCompare(input CompareInput) ([]CompareResult, error) {
	widths := input.Widths
	if len(widths) == 0 {
		widths = []int{80, 120, 160}
	}

	geometries := make(map[string]*markdown.ActivitySummaryGeometry)
	results := make([]CompareResult, 0, len(widths)*len(input.Fixtures))

	for _, width := range widths {
		for _, fx := range input.Fixtures {
			var rendered string
			switch fx.Kind {
			case "activityRow":
				if fx.Data == nil {
					return nil, fmt.Errorf("fixture %q (activityRow) missing data", fx.ID)
				}
				rowData := markdown.ActivityRowData{
					Origin:          fx.Data.Origin,
					Type:            fx.Data.Type,
					Description:     fx.Data.Description,
					Metadata:        fx.Data.Metadata,
					Spinner:         fx.Data.Spinner,
					ElapsedMs:       fx.Data.ElapsedMs,
					StartedAt:       fx.Data.StartedAt,
					EndedAt:         fx.Data.EndedAt,
					OutputTokens:    fx.Data.OutputTokens,
					OutputEstimated: fx.Data.OutputEstimated,
					OutputReasoning: fx.Data.OutputReasoning,
					ReserveEnd:      fx.Data.ReserveEnd,
				}
				rendered = markdown.FormatActivityRow(rowData, width, fx.Expanded, fx.Hovered)
			case "activitySummary":
				var items []markdown.RoutineActivity
				for _, a := range fx.Activity {
					items = append(items, markdown.RoutineActivity{
						Kind:   a.Kind,
						Count:  a.Count,
						Status: a.Status,
					})
				}
				var timing *markdown.ActivityTiming
				if fx.Timing != nil {
					timing = &markdown.ActivityTiming{
						StartedAt: fx.Timing.StartedAt,
						EndedAt:   fx.Timing.EndedAt,
						ElapsedMs: fx.Timing.ElapsedMs,
					}
				}
				var geom *markdown.ActivitySummaryGeometry
				if fx.GeometryGroup != "" {
					key := fmt.Sprintf("%s:%d", fx.GeometryGroup, width)
					geom = geometries[key]
					if geom == nil {
						geom = &markdown.ActivitySummaryGeometry{}
						geometries[key] = geom
					}
				} else {
					geom = &markdown.ActivitySummaryGeometry{}
				}
				rendered = markdown.FormatActivitySummary(items, width, geom, fx.Collapse, fx.Incomplete, timing)
			default:
				return nil, fmt.Errorf("fixture %q has unknown kind %q", fx.ID, fx.Kind)
			}

			results = append(results, CompareResult{
				ID:    fx.ID,
				Kind:  fx.Kind,
				Width: width,
				Ansi:  rendered,
				Plain: ansi.Strip(rendered),
			})
		}
	}

	return results, nil
}

func main() {
	var raw []byte
	var err error
	if len(os.Args) > 1 && os.Args[1] != "-" {
		raw, err = os.ReadFile(os.Args[1])
	} else {
		raw, err = io.ReadAll(os.Stdin)
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "compare-runner: read input: %v\n", err)
		os.Exit(1)
	}

	var input CompareInput
	if err := json.Unmarshal(raw, &input); err != nil {
		fmt.Fprintf(os.Stderr, "compare-runner: parse input JSON: %v\n", err)
		os.Exit(1)
	}

	results, err := runCompare(input)
	if err != nil {
		fmt.Fprintf(os.Stderr, "compare-runner: %v\n", err)
		os.Exit(1)
	}

	enc := json.NewEncoder(os.Stdout)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(results); err != nil {
		fmt.Fprintf(os.Stderr, "compare-runner: encode output: %v\n", err)
		os.Exit(1)
	}
}
