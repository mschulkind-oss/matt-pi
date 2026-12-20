package main

import (
	"encoding/json"
	"fmt"

	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
	"github.com/mschulkind-oss/pi-native-tui/internal/semantic"
)

// semanticStoryCase pairs a v1 SemanticNode fixture with the classic-Pi
// fixture id it is compared against in docs/storybook/index.html.
type semanticStoryCase struct {
	id    string
	title string
	width int
	state string
	note  string
	node  string
}

// semanticStoryCases mirrors the ts-semantic-* cases in tools/storybook/ts-runner.mjs
// so both runtimes render the same SemanticNode JSON.
var semanticStoryCases = []semanticStoryCase{
	{
		id: "ts-semantic-metrics-120", title: "Semantic Metrics Bar (120 cols)", width: 120, state: "idle",
		note: "Real internal/semantic.Render metricsBar with priority collapse.",
		node: `{"kind":"metricsBar","items":[{"label":"model","value":"claude-sonnet","tone":"cyan","priority":2},{"label":"ctx","value":"62%","tone":"warning","priority":1},{"label":"cost","value":"$1.23","tone":"dim","priority":3}],"right":[{"label":"branch","value":"main","tone":"success"}]}`,
	},
	{
		id: "ts-semantic-tree-80", title: "Semantic Tree (80 cols)", width: 80, state: "streaming",
		note: "Real internal/semantic.Render tree with nested status and meta.",
		node: `{"kind":"tree","nodes":[{"id":"run","label":"Run tests","status":"running","tone":"accent","meta":"14s","children":[{"id":"unit","label":"unit","status":"passed","tone":"success"}]}]}`,
	},
	{
		id: "ts-semantic-form-80", title: "Semantic Form With Secret (80 cols)", width: 80, state: "idle",
		note: "Real internal/semantic.Render form with a masked secret field.",
		node: `{"kind":"form","title":"Login","fields":[{"kind":"input","id":"user","label":"User","value":"matt"},{"kind":"input","id":"pw","label":"Password","inputType":"secret","value":"hunter2"}]}`,
	},
	{
		id: "ts-semantic-log-80", title: "Semantic Log Tail (80 cols)", width: 80, state: "idle",
		note: "Real internal/semantic.Render log with tail-follow window.",
		node: `{"kind":"log","title":"Build","maxHeight":3,"lines":[{"text":"compile"},{"text":"bundle"},{"text":"test"},{"text":"done"}]}`,
	},
	{
		id: "ts-semantic-text-80", title: "Semantic Text (80 cols)", width: 80, state: "text",
		note: "Real internal/semantic.Render plain text primitive with toned lines.",
		node: `{"kind":"text","title":"Notes","lines":[{"text":"hello","tone":"dim"},{"text":"world","tone":"cyan"}]}`,
	},
	{
		id: "ts-semantic-input-80", title: "Semantic Input (80 cols)", width: 80, state: "idle",
		note: "Real internal/semantic.Render single-line input with placeholder.",
		node: `{"kind":"input","id":"search","label":"Search","placeholder":"type to filter","value":"abc"}`,
	},
	{
		id: "ts-semantic-list-80", title: "Semantic List (80 cols)", width: 80, state: "idle",
		note: "Real internal/semantic.Render list with badges and detail.",
		node: `{"kind":"list","title":"Models","items":[{"id":"a","label":"alpha","badge":"new","tone":"success"},{"id":"b","label":"beta","detail":"slow"}]}`,
	},
	{
		id: "ts-semantic-picker-80", title: "Semantic Picker (80 cols)", width: 80, state: "idle",
		note: "Real internal/semantic.Render picker with checked item.",
		node: `{"kind":"picker","title":"Pick","items":[{"id":"a","label":"one"},{"id":"b","label":"two","checked":true}]}`,
	},
	{
		id: "ts-semantic-table-80", title: "Semantic Table (80 cols)", width: 80, state: "idle",
		note: "Real internal/semantic.Render table with columns and rows.",
		node: `{"kind":"table","columns":["name","status"],"rows":[{"cells":["api","ok"]},{"cells":["db","down"]}]}`,
	},
	{
		id: "ts-semantic-diff-80", title: "Semantic Diff (80 cols)", width: 80, state: "idle",
		note: "Real internal/semantic.Render diff hunks primitive.",
		node: `{"kind":"diff","hunks":["@@ -1 +1 @@","-old","+new"]}`,
	},
	{
		id: "ts-semantic-panel-80", title: "Semantic Panel (80 cols)", width: 80, state: "idle",
		note: "Real internal/semantic.Render panel wrapping a text child.",
		node: `{"kind":"panel","title":"Info","children":[{"kind":"text","lines":[{"text":"inside"}]}]}`,
	},
	{
		id: "ts-semantic-actions-80", title: "Semantic Actions (80 cols)", width: 80, state: "idle",
		note: "Real internal/semantic.Render action chips primitive.",
		node: `{"kind":"actions","items":[{"id":"ok","label":"OK"},{"id":"cancel","label":"Cancel"}]}`,
	},
}

// buildSemanticStories renders the v1 semantic primitive fixtures through the
// Go semantic renderer for side-by-side comparison with classic Pi.
func buildSemanticStories() []FrameJson {
	var stories []FrameJson
	for _, sc := range semanticStoryCases {
		var node rpc.SemanticNode
		if err := json.Unmarshal([]byte(sc.node), &node); err != nil {
			panic(fmt.Sprintf("storybook-runner: semantic fixture %s: %v", sc.id, err))
		}
		surface := semantic.Render(&node, semantic.Options{Width: sc.width, IsDark: true})
		stories = append(stories, FrameJson{
			ID:       sc.id,
			Title:    sc.title,
			Category: "extension",
			Surface:  "native-tui",
			State:    sc.state,
			Width:    sc.width,
			Runtime:  "go",
			Note:     sc.note,
			Rows:     linesToRows(surface.Lines, sc.width),
		})
	}
	return stories
}
