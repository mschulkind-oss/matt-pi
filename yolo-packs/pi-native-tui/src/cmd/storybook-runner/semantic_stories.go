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

type footerStoryFixture struct {
	name  string
	title string
	state string
	note  string
	node  string
}

var footerStoryFixtures = []footerStoryFixture{
	{
		name: "idle", title: "Status Bar Idle", state: "idle",
		note: "Real extensions/footer.ts idle SemanticNode.",
		node: `{"kind":"metricsBar","wideThresholdCols":140,"narrowMode":"collapse","items":[{"id":"dir","label":"","value":"matt-pi","tone":"cyan","priority":3,"spans":[{"text":"matt-pi","tone":"cyan"}]},{"id":"branch","label":"","value":"⎇ main","tone":"accent","priority":1,"spans":[{"text":"⎇ main","tone":"accent"}]}],"right":[{"id":"model","label":"","value":"claude-sonnet-4-6","tone":"text","priority":1,"spans":[{"text":"claude-sonnet-4-6","tone":"text"}]},{"id":"thinking","label":"","value":"◑ medium","tone":"cyan","priority":2,"spans":[{"text":"◑ medium","tone":"cyan"}]},{"id":"context","label":"","value":"━━━━━━━━━━ 24k/200k (12%)","tone":"success","priority":1,"spans":[{"text":"━","tone":"success"},{"text":"━━━━━━━━━","tone":"dim"},{"text":" 24k/200k (12%)","tone":"success"}]},{"id":"tokens","label":"","value":"↑12k ↓1.8k","tone":"muted","priority":4,"spans":[{"text":"↑12k ↓1.8k","tone":"muted"}]},{"id":"cost","label":"","value":"$0.08","tone":"muted","priority":3,"spans":[{"text":"$0.08","tone":"muted"}]}]}`,
	},
	{
		name: "streaming-pills", title: "Status Bar Streaming + Pills", state: "streaming",
		note: "Real extensions/footer.ts streaming SemanticNode with extension pills.",
		node: `{"kind":"metricsBar","wideThresholdCols":140,"narrowMode":"collapse","items":[{"id":"dir","label":"","value":"matt-pi","tone":"cyan","priority":3,"spans":[{"text":"matt-pi","tone":"cyan"}]},{"id":"branch","label":"","value":"⎇ feat/status-bar [wt]","tone":"accent","priority":1,"spans":[{"text":"⎇ feat/status-bar [wt]","tone":"accent"}]},{"id":"git-dirty","label":"","value":"●1 ~2 ↑1","tone":"muted","priority":3,"spans":[{"text":"●1","tone":"success"},{"text":" ","tone":"dim"},{"text":"~2","tone":"warning"},{"text":" ","tone":"dim"},{"text":"↑1","tone":"cyan"}]},{"id":"status-quota","label":"","value":"⚠ rate-limit 12s","tone":"error","priority":1,"spans":[{"text":"⚠ rate-limit 12s","tone":"error"}]},{"id":"status-subagents","label":"","value":"subagents: 2 active","tone":"muted","priority":3,"spans":[{"text":"subagents: 2 active","tone":"muted"}]},{"id":"status-todos","label":"","value":"todos: 3/5","tone":"muted","priority":3,"spans":[{"text":"todos: 3/5","tone":"muted"}]}],"right":[{"id":"model","label":"","value":"claude-opus-4-6","tone":"text","priority":1,"spans":[{"text":"claude-opus-4-6","tone":"text"}]},{"id":"thinking","label":"","value":"◕ high","tone":"cyan","priority":2,"spans":[{"text":"◕ high","tone":"cyan"}]},{"id":"context","label":"","value":"━━━━━━━━━━ 156k/200k (78%)","tone":"warning","priority":1,"spans":[{"text":"━━━━━━━━","tone":"warning"},{"text":"━━","tone":"dim"},{"text":" 156k/200k (78%)","tone":"warning"}]},{"id":"tokens","label":"","value":"↑42k ↓9.1k","tone":"muted","priority":4,"spans":[{"text":"↑42k ↓9.1k","tone":"muted"}]},{"id":"cost","label":"","value":"$0.88","tone":"muted","priority":3,"spans":[{"text":"$0.88","tone":"muted"}]}]}`,
	},
	{
		name: "context-warning-92", title: "Status Bar Context Warning (92%)", state: "warning",
		note: "Real extensions/footer.ts high-context SemanticNode.",
		node: `{"kind":"metricsBar","wideThresholdCols":140,"narrowMode":"collapse","items":[{"id":"dir","label":"","value":"matt-pi","tone":"cyan","priority":3,"spans":[{"text":"matt-pi","tone":"cyan"}]},{"id":"branch","label":"","value":"⎇ main","tone":"accent","priority":1,"spans":[{"text":"⎇ main","tone":"accent"}]},{"id":"git-dirty","label":"","value":"~4","tone":"muted","priority":3,"spans":[{"text":"~4","tone":"warning"}]},{"id":"status-quota","label":"","value":"⚠ rate-limit 12s","tone":"error","priority":1,"spans":[{"text":"⚠ rate-limit 12s","tone":"error"}]}],"right":[{"id":"model","label":"","value":"claude-sonnet-4-6","tone":"text","priority":1,"spans":[{"text":"claude-sonnet-4-6","tone":"text"}]},{"id":"thinking","label":"","value":"◕ high","tone":"cyan","priority":2,"spans":[{"text":"◕ high","tone":"cyan"}]},{"id":"context","label":"","value":"━━━━━━━━━━ 184k/200k (92%) ↻1","tone":"error","priority":1,"spans":[{"text":"━━━━━━━━━","tone":"error"},{"text":"━","tone":"dim"},{"text":" 184k/200k (92%) ↻1","tone":"error"}]},{"id":"tokens","label":"","value":"↑64k ↓15k","tone":"muted","priority":4,"spans":[{"text":"↑64k ↓15k","tone":"muted"}]},{"id":"cost","label":"","value":"$1.24","tone":"muted","priority":3,"spans":[{"text":"$1.24","tone":"muted"}]}]}`,
	},
	{
		name: "dirty-worktree", title: "Status Bar Dirty Worktree", state: "idle",
		note: "Real extensions/footer.ts linked-worktree SemanticNode with dirty counters.",
		node: `{"kind":"metricsBar","wideThresholdCols":140,"narrowMode":"collapse","items":[{"id":"dir","label":"","value":"matt-pi","tone":"cyan","priority":3,"spans":[{"text":"matt-pi","tone":"cyan"}]},{"id":"branch","label":"","value":"⎇ lane/item-s1 [wt]","tone":"accent","priority":1,"spans":[{"text":"⎇ lane/item-s1 [wt]","tone":"accent"}]},{"id":"git-dirty","label":"","value":"●3 ~5 U2 ↑2 ↓1","tone":"muted","priority":3,"spans":[{"text":"●3","tone":"success"},{"text":" ","tone":"dim"},{"text":"~5","tone":"warning"},{"text":" ","tone":"dim"},{"text":"U2","tone":"muted"},{"text":" ","tone":"dim"},{"text":"↑2","tone":"cyan"},{"text":" ","tone":"dim"},{"text":"↓1","tone":"error"}]},{"id":"status-mcp","label":"","value":"MCP 2","tone":"muted","priority":3,"spans":[{"text":"MCP 2","tone":"muted"}]}],"right":[{"id":"model","label":"","value":"gpt-5","tone":"text","priority":1,"spans":[{"text":"gpt-5","tone":"text"}]},{"id":"thinking","label":"","value":"● xhigh","tone":"cyan","priority":2,"spans":[{"text":"● xhigh","tone":"cyan"}]},{"id":"context","label":"","value":"━━━━━━━━━━ 90k/200k (45%)","tone":"success","priority":1,"spans":[{"text":"━━━━━","tone":"success"},{"text":"━━━━━","tone":"dim"},{"text":" 90k/200k (45%)","tone":"success"}]},{"id":"tokens","label":"","value":"↑28k ↓6.4k","tone":"muted","priority":4,"spans":[{"text":"↑28k ↓6.4k","tone":"muted"}]},{"id":"cost","label":"","value":"$0.42","tone":"muted","priority":3,"spans":[{"text":"$0.42","tone":"muted"}]}]}`,
	},
}

func footerSemanticStoryCases() []semanticStoryCase {
	stories := make([]semanticStoryCase, 0, len(footerStoryFixtures)*3)
	for _, fixture := range footerStoryFixtures {
		for _, width := range []int{80, 120, 160} {
			stories = append(stories, semanticStoryCase{
				id:    fmt.Sprintf("ts-footer-%s-%d", fixture.name, width),
				title: fmt.Sprintf("%s (%d cols)", fixture.title, width),
				width: width, state: fixture.state, note: fixture.note, node: fixture.node,
			})
		}
	}
	return stories
}

func fleetDashboardSemanticStoryCases() []semanticStoryCase {
	stories := make([]semanticStoryCase, 0, 3)
	for _, width := range []int{80, 120, 160} {
		stories = append(stories, semanticStoryCase{
			id:    fmt.Sprintf("ts-subagent-fleet-dashboard-%d", width),
			title: fmt.Sprintf("Subagent Fleet Dashboard (%d cols)", width),
			width: width, state: "streaming",
			note: "SubagentFleetComponent semantic split dashboard rendered by internal/semantic.Render.",
			node: `{"kind":"panel","layout":"split","title":"Subagent Fleet · live","children":[{"kind":"list","title":"Roster · 3","items":[{"id":"async:wf-1:0","label":"worker","icon":"●","detail":"Migrate semantic fleet · wf-1 · workflow","checked":true,"badge":"running","tone":"accent"},{"id":"async:wf-1:1","label":"reviewer","icon":"●","detail":"Check transcript rendering · wf-1 · workflow","badge":"running","tone":"muted"},{"id":"foreground-recent:done:0","label":"scout","icon":"✓","detail":"done · single","badge":"completed","tone":"muted"}]},{"kind":"log","title":"worker · running · tools folded","followEnd":true,"maxHeight":28,"lines":[{"text":"Reading fleet.ts"},{"text":"Updated semantic dashboard","tone":"cyan"},{"text":"Running targeted tests"}]}],"actions":[{"id":"refresh","label":"Refresh","shortcut":"r"},{"id":"steer","label":"Steer","shortcut":"s"},{"id":"stop","label":"Stop","shortcut":"D","destructive":true},{"id":"toggle-tools","label":"Tools","shortcut":"x/X/ctrl+o"},{"id":"prompt-audit","label":"Prompt Audit","shortcut":"p"},{"id":"inspect","label":"Inspect","shortcut":"enter"},{"id":"close","label":"Close","shortcut":"q/esc"}]}`,
		})
	}
	return stories
}

// semanticStoryCases mirrors the TS semantic and footer cases so both runtimes
// render the same SemanticNode JSON.
var semanticStoryCases = append([]semanticStoryCase{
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
		id: "ts-semantic-picker-placeholder-80", title: "Semantic Picker Placeholder (80 cols)", width: 80, state: "idle",
		note: "Real internal/semantic.Render picker with placeholder and active marker.",
		node: `{"kind":"picker","title":"Pick Model","placeholder":"Search models","items":[{"id":"a","label":"alpha","detail":"fast"},{"id":"b","label":"beta"}]}`,
	},
	{
		id: "ts-semantic-automode-model-picker-80", title: "Semantic Automode Model Picker (80 cols)", width: 80, state: "idle",
		note: "Real internal/semantic.Render pi-automode classifier model picker with current-model marker.",
		node: `{"kind":"picker","title":"Select classifier model","placeholder":"Type to filter models...","items":[{"id":"anthropic/claude-sonnet","label":"claude-sonnet","detail":"[anthropic]","checked":true,"badge":"\u2713"},{"id":"google/gemini-pro","label":"gemini-pro","detail":"[google]"},{"id":"openai/gpt-5","label":"gpt-5","detail":"[openai]"}]}`,
	},
	{
		id: "ts-semantic-automode-model-picker-120", title: "Semantic Automode Model Picker (120 cols)", width: 120, state: "idle",
		note: "Real internal/semantic.Render pi-automode classifier model picker with current-model marker.",
		node: `{"kind":"picker","title":"Select classifier model","placeholder":"Type to filter models...","items":[{"id":"anthropic/claude-sonnet","label":"claude-sonnet","detail":"[anthropic]","checked":true,"badge":"\u2713"},{"id":"google/gemini-pro","label":"gemini-pro","detail":"[google]"},{"id":"openai/gpt-5","label":"gpt-5","detail":"[openai]"}]}`,
	},
	{
		id: "ts-semantic-automode-model-picker-160", title: "Semantic Automode Model Picker (160 cols)", width: 160, state: "idle",
		note: "Real internal/semantic.Render pi-automode classifier model picker with current-model marker.",
		node: `{"kind":"picker","title":"Select classifier model","placeholder":"Type to filter models...","items":[{"id":"anthropic/claude-sonnet","label":"claude-sonnet","detail":"[anthropic]","checked":true,"badge":"\u2713"},{"id":"google/gemini-pro","label":"gemini-pro","detail":"[google]"},{"id":"openai/gpt-5","label":"gpt-5","detail":"[openai]"}]}`,
	},
	{
		id: "ts-semantic-panel-split-80", title: "Semantic Split Panel (80 cols)", width: 80, state: "idle",
		note: "Real internal/semantic.Render split panel with 38/62 columns and divider.",
		node: `{"kind":"panel","layout":"split","children":[{"kind":"list","title":"Roster","items":[{"id":"a","label":"alpha"},{"id":"b","label":"beta"}]},{"kind":"text","title":"Detail","lines":[{"text":"selected alpha"}]}]}`,
	},
	{
		id: "ts-semantic-picker-placeholder-120", title: "Semantic Picker Placeholder (120 cols)", width: 120, state: "idle",
		note: "Real internal/semantic.Render picker with placeholder and active marker.",
		node: `{"kind":"picker","title":"Pick Model","placeholder":"Search models","items":[{"id":"a","label":"alpha","detail":"fast"},{"id":"b","label":"beta"}]}`,
	},
	{
		id: "ts-semantic-panel-split-120", title: "Semantic Split Panel (120 cols)", width: 120, state: "idle",
		note: "Real internal/semantic.Render split panel with 38/62 columns and divider.",
		node: `{"kind":"panel","layout":"split","children":[{"kind":"list","title":"Roster","items":[{"id":"a","label":"alpha"},{"id":"b","label":"beta"}]},{"kind":"text","title":"Detail","lines":[{"text":"selected alpha"}]}]}`,
	},
	{
		id: "ts-semantic-picker-placeholder-160", title: "Semantic Picker Placeholder (160 cols)", width: 160, state: "idle",
		note: "Real internal/semantic.Render picker with placeholder and active marker.",
		node: `{"kind":"picker","title":"Pick Model","placeholder":"Search models","items":[{"id":"a","label":"alpha","detail":"fast"},{"id":"b","label":"beta"}]}`,
	},
	{
		id: "ts-semantic-panel-split-160", title: "Semantic Split Panel (160 cols)", width: 160, state: "idle",
		note: "Real internal/semantic.Render split panel with 38/62 columns and divider.",
		node: `{"kind":"panel","layout":"split","children":[{"kind":"list","title":"Roster","items":[{"id":"a","label":"alpha"},{"id":"b","label":"beta"}]},{"kind":"text","title":"Detail","lines":[{"text":"selected alpha"}]}]}`,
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
	{
		id: "ts-semantic-todo-list-80", title: "Semantic Todo List (80 cols)", width: 80, state: "idle",
		note: "Real todo-widget SemanticNode list rendered by internal/semantic.Render.",
		node: `{"kind":"list","title":"Todo List — 2 remaining","items":[{"id":"1","icon":"◉","label":"1. Build parser","tone":"warning"},{"id":"2","icon":"○","label":"2. Write tests"}]}`,
	},
	{
		id: "ts-semantic-metrics-strip-80", title: "Semantic Metrics Strip (80 cols)", width: 80, state: "streaming",
		note: "Real working-stopwatch metricsBar single dim strip rendered by internal/semantic.Render.",
		node: `{"kind":"metricsBar","items":[{"id":"working-stopwatch","label":"","value":"Working · 1m40s","tone":"dim","spans":[{"text":"Working · 1m40s","tone":"dim"}]}]}`,
	},
	{
		id: "ts-semantic-queued-strip-80", title: "Semantic Queued Strip (80 cols)", width: 80, state: "streaming",
		note: "Real queued-message-watch metricsBar strip rendered by internal/semantic.Render.",
		node: `{"kind":"metricsBar","items":[{"id":"queued-message-watch","label":"","value":"2 queued, oldest 3m50s · holding: tool bash","tone":"dim","spans":[{"text":"2 queued, oldest 3m50s · holding: tool bash","tone":"dim"}]}]}`,
	},
	{
		id: "ts-semantic-quota-strip-80", title: "Semantic Quota Strip (80 cols)", width: 80, state: "streaming",
		note: "Real quota-resume metricsBar strip rendered by internal/semantic.Render.",
		node: `{"kind":"metricsBar","items":[{"id":"quota","label":"","value":"quota: blocked · resumes in 4m12s","tone":"dim","spans":[{"text":"quota: blocked · resumes in 4m12s","tone":"dim"}]}]}`,
	},
	{
		id: "ts-semantic-todo-list-120", title: "Semantic Todo List (120 cols)", width: 120, state: "idle",
		note: "Real todo-widget SemanticNode list rendered by internal/semantic.Render.",
		node: `{"kind":"list","title":"Todo List — 2 remaining","items":[{"id":"1","icon":"◉","label":"1. Build parser","tone":"warning"},{"id":"2","icon":"○","label":"2. Write tests"}]}`,
	},
	{
		id: "ts-semantic-metrics-strip-120", title: "Semantic Metrics Strip (120 cols)", width: 120, state: "streaming",
		note: "Real working-stopwatch metricsBar single dim strip rendered by internal/semantic.Render.",
		node: `{"kind":"metricsBar","items":[{"id":"working-stopwatch","label":"","value":"Working · 1m40s","tone":"dim","spans":[{"text":"Working · 1m40s","tone":"dim"}]}]}`,
	},
	{
		id: "ts-semantic-queued-strip-120", title: "Semantic Queued Strip (120 cols)", width: 120, state: "streaming",
		note: "Real queued-message-watch metricsBar strip rendered by internal/semantic.Render.",
		node: `{"kind":"metricsBar","items":[{"id":"queued-message-watch","label":"","value":"2 queued, oldest 3m50s · holding: tool bash","tone":"dim","spans":[{"text":"2 queued, oldest 3m50s · holding: tool bash","tone":"dim"}]}]}`,
	},
	{
		id: "ts-semantic-quota-strip-120", title: "Semantic Quota Strip (120 cols)", width: 120, state: "streaming",
		note: "Real quota-resume metricsBar strip rendered by internal/semantic.Render.",
		node: `{"kind":"metricsBar","items":[{"id":"quota","label":"","value":"quota: blocked · resumes in 4m12s","tone":"dim","spans":[{"text":"quota: blocked · resumes in 4m12s","tone":"dim"}]}]}`,
	},
	{
		id: "ts-semantic-todo-list-160", title: "Semantic Todo List (160 cols)", width: 160, state: "idle",
		note: "Real todo-widget SemanticNode list rendered by internal/semantic.Render.",
		node: `{"kind":"list","title":"Todo List — 2 remaining","items":[{"id":"1","icon":"◉","label":"1. Build parser","tone":"warning"},{"id":"2","icon":"○","label":"2. Write tests"}]}`,
	},
	{
		id: "ts-semantic-metrics-strip-160", title: "Semantic Metrics Strip (160 cols)", width: 160, state: "streaming",
		note: "Real working-stopwatch metricsBar single dim strip rendered by internal/semantic.Render.",
		node: `{"kind":"metricsBar","items":[{"id":"working-stopwatch","label":"","value":"Working · 1m40s","tone":"dim","spans":[{"text":"Working · 1m40s","tone":"dim"}]}]}`,
	},
	{
		id: "ts-semantic-queued-strip-160", title: "Semantic Queued Strip (160 cols)", width: 160, state: "streaming",
		note: "Real queued-message-watch metricsBar strip rendered by internal/semantic.Render.",
		node: `{"kind":"metricsBar","items":[{"id":"queued-message-watch","label":"","value":"2 queued, oldest 3m50s · holding: tool bash","tone":"dim","spans":[{"text":"2 queued, oldest 3m50s · holding: tool bash","tone":"dim"}]}]}`,
	},
	{
		id: "ts-semantic-quota-strip-160", title: "Semantic Quota Strip (160 cols)", width: 160, state: "streaming",
		note: "Real quota-resume metricsBar strip rendered by internal/semantic.Render.",
		node: `{"kind":"metricsBar","items":[{"id":"quota","label":"","value":"quota: blocked · resumes in 4m12s","tone":"dim","spans":[{"text":"quota: blocked · resumes in 4m12s","tone":"dim"}]}]}`,
	},
	{
		id: "ts-semantic-fleet-strip-80", title: "Semantic Fleet Strip (80 cols)", width: 80, state: "streaming",
		note: "Real pi-subagents fleet-status SemanticTree strip rendered by internal/semantic.Render.",
		node: `{"kind":"tree","nodes":[{"id":"async:wf-1","label":"workflow","detail":"Audit semantic surfaces","status":"running","tone":"accent","meta":"01:24","expanded":true,"children":[{"id":"async:wf-1:0","label":"worker","detail":"Migrate fleet-status.ts","status":"running","tone":"accent","meta":"00:42 · ↓12.4k"},{"id":"async:wf-1:1","label":"verifier","detail":"Check storybook parity","status":"running · tool failed","tone":"warning","meta":"00:18"}]}]}`,
	},
	{
		id: "ts-semantic-fleet-strip-120", title: "Semantic Fleet Strip (120 cols)", width: 120, state: "streaming",
		note: "Real pi-subagents fleet-status SemanticTree strip rendered by internal/semantic.Render.",
		node: `{"kind":"tree","nodes":[{"id":"async:wf-1","label":"workflow","detail":"Audit semantic surfaces","status":"running","tone":"accent","meta":"01:24","expanded":true,"children":[{"id":"async:wf-1:0","label":"worker","detail":"Migrate fleet-status.ts","status":"running","tone":"accent","meta":"00:42 · ↓12.4k"},{"id":"async:wf-1:1","label":"verifier","detail":"Check storybook parity","status":"running · tool failed","tone":"warning","meta":"00:18"}]}]}`,
	},
	{
		id: "ts-semantic-fleet-strip-160", title: "Semantic Fleet Strip (160 cols)", width: 160, state: "streaming",
		note: "Real pi-subagents fleet-status SemanticTree strip rendered by internal/semantic.Render.",
		node: `{"kind":"tree","nodes":[{"id":"async:wf-1","label":"workflow","detail":"Audit semantic surfaces","status":"running","tone":"accent","meta":"01:24","expanded":true,"children":[{"id":"async:wf-1:0","label":"worker","detail":"Migrate fleet-status.ts","status":"running","tone":"accent","meta":"00:42 · ↓12.4k"},{"id":"async:wf-1:1","label":"verifier","detail":"Check storybook parity","status":"running · tool failed","tone":"warning","meta":"00:18"}]}]}`,
	},
	{
		id: "ts-background-task-strip-80", title: "Background Task Strip (80 cols)", width: 80, state: "streaming",
		note: "Real background-tasks buildTaskStatusSemanticNode strip rendered by internal/semantic.Render.",
		node: `{"kind":"list","items":[{"id":"summary","label":"Background tasks · 1 running · 0 stopping · 1 watch","tone":"accent"},{"id":"watchers","label":"watchers: ● flapboard-dotfiles","tone":"muted"}]}`,
	},
	{
		id: "ts-background-task-strip-120", title: "Background Task Strip (120 cols)", width: 120, state: "streaming",
		note: "Real background-tasks buildTaskStatusSemanticNode strip rendered by internal/semantic.Render.",
		node: `{"kind":"list","items":[{"id":"summary","label":"Background tasks · 1 running · 0 stopping · 1 watch","tone":"accent"},{"id":"watchers","label":"watchers: ● flapboard-dotfiles","tone":"muted"}]}`,
	},
	{
		id: "ts-background-task-strip-160", title: "Background Task Strip (160 cols)", width: 160, state: "streaming",
		note: "Real background-tasks buildTaskStatusSemanticNode strip rendered by internal/semantic.Render.",
		node: `{"kind":"list","items":[{"id":"summary","label":"Background tasks · 1 running · 0 stopping · 1 watch","tone":"accent"},{"id":"watchers","label":"watchers: ● flapboard-dotfiles","tone":"muted"}]}`,
	},
	{
		id: "ts-background-task-dashboard-80", title: "Background Task Dashboard (80 cols)", width: 80, state: "streaming",
		note: "TaskDashboardComponent semantic panel rendered by internal/semantic.Render.",
		node: `{"kind":"panel","layout":"stack","title":"Background tasks · live · 1s","children":[{"kind":"metricsBar","items":[{"id":"running","label":"","value":"● 1 run","tone":"accent","spans":[{"text":"● 1 run","tone":"accent"}]},{"id":"completed","label":"","value":"✓ 2 done","tone":"success","spans":[{"text":"✓ 2 done","tone":"success"}]}],"narrowMode":"wrap"},{"kind":"list","title":"Tasks","items":[{"id":"abc12345","label":"Build project","icon":"●","checked":true,"badge":"+640 B unread","detail":"abc12345 · 00:42 · 1 watch","tone":"accent"},{"id":"def67890","label":"Test suite","icon":"✓","detail":"def67890 · 00:18","tone":"success"}]},{"kind":"text","title":"Running · Build project","wrap":true,"lines":[{"text":"Command  npm run build","tone":"text"},{"text":"Process  ID abc12345 · PID 1234 · policy wake","tone":"dim"},{"text":"active watch watch001 · wake model · output “ready”","tone":"cyan"}]},{"kind":"log","title":"Output tail · 24 kB · 640 B unread","followEnd":true,"maxHeight":8,"lines":[{"text":"… 12 earlier lines hidden","tone":"dim"},{"text":"building semantic dashboard"},{"text":"ready"}]},{"kind":"actions","items":[{"id":"refresh","label":"Refresh","shortcut":"r"},{"id":"toggle-output","label":"Expand output","shortcut":"l"},{"id":"stop","label":"Stop","shortcut":"x","destructive":true},{"id":"close","label":"Close","shortcut":"esc"}]}]}`,
	},
	{
		id: "ts-background-task-dashboard-120", title: "Background Task Dashboard (120 cols)", width: 120, state: "streaming",
		note: "TaskDashboardComponent semantic panel rendered by internal/semantic.Render.",
		node: `{"kind":"panel","layout":"stack","title":"Background tasks · live · 1s","children":[{"kind":"metricsBar","items":[{"id":"running","label":"","value":"● 1 run","tone":"accent","spans":[{"text":"● 1 run","tone":"accent"}]},{"id":"completed","label":"","value":"✓ 2 done","tone":"success","spans":[{"text":"✓ 2 done","tone":"success"}]}],"narrowMode":"wrap"},{"kind":"list","title":"Tasks","items":[{"id":"abc12345","label":"Build project","icon":"●","checked":true,"badge":"+640 B unread","detail":"abc12345 · 00:42 · 1 watch","tone":"accent"},{"id":"def67890","label":"Test suite","icon":"✓","detail":"def67890 · 00:18","tone":"success"}]},{"kind":"text","title":"Running · Build project","wrap":true,"lines":[{"text":"Command  npm run build","tone":"text"},{"text":"Process  ID abc12345 · PID 1234 · policy wake","tone":"dim"},{"text":"active watch watch001 · wake model · output “ready”","tone":"cyan"}]},{"kind":"log","title":"Output tail · 24 kB · 640 B unread","followEnd":true,"maxHeight":8,"lines":[{"text":"… 12 earlier lines hidden","tone":"dim"},{"text":"building semantic dashboard"},{"text":"ready"}]},{"kind":"actions","items":[{"id":"refresh","label":"Refresh","shortcut":"r"},{"id":"toggle-output","label":"Expand output","shortcut":"l"},{"id":"stop","label":"Stop","shortcut":"x","destructive":true},{"id":"close","label":"Close","shortcut":"esc"}]}]}`,
	},
	{
		id: "ts-background-task-dashboard-160", title: "Background Task Dashboard (160 cols)", width: 160, state: "streaming",
		note: "TaskDashboardComponent semantic panel rendered by internal/semantic.Render.",
		node: `{"kind":"panel","layout":"stack","title":"Background tasks · live · 1s","children":[{"kind":"metricsBar","items":[{"id":"running","label":"","value":"● 1 run","tone":"accent","spans":[{"text":"● 1 run","tone":"accent"}]},{"id":"completed","label":"","value":"✓ 2 done","tone":"success","spans":[{"text":"✓ 2 done","tone":"success"}]}],"narrowMode":"wrap"},{"kind":"list","title":"Tasks","items":[{"id":"abc12345","label":"Build project","icon":"●","checked":true,"badge":"+640 B unread","detail":"abc12345 · 00:42 · 1 watch","tone":"accent"},{"id":"def67890","label":"Test suite","icon":"✓","detail":"def67890 · 00:18","tone":"success"}]},{"kind":"text","title":"Running · Build project","wrap":true,"lines":[{"text":"Command  npm run build","tone":"text"},{"text":"Process  ID abc12345 · PID 1234 · policy wake","tone":"dim"},{"text":"active watch watch001 · wake model · output “ready”","tone":"cyan"}]},{"kind":"log","title":"Output tail · 24 kB · 640 B unread","followEnd":true,"maxHeight":8,"lines":[{"text":"… 12 earlier lines hidden","tone":"dim"},{"text":"building semantic dashboard"},{"text":"ready"}]},{"kind":"actions","items":[{"id":"refresh","label":"Refresh","shortcut":"r"},{"id":"toggle-output","label":"Expand output","shortcut":"l"},{"id":"stop","label":"Stop","shortcut":"x","destructive":true},{"id":"close","label":"Close","shortcut":"esc"}]}]}`,
	},
}, append(footerSemanticStoryCases(), fleetDashboardSemanticStoryCases()...)...)

// buildSemanticStories renders the v1 semantic primitive fixtures through the
// Go semantic renderer for side-by-side comparison with classic Pi.
func buildSemanticStories() []FrameJson {
	var stories []FrameJson
	for _, sc := range semanticStoryCases {
		var node rpc.SemanticNode
		if err := json.Unmarshal([]byte(sc.node), &node); err != nil {
			panic(fmt.Sprintf("storybook-runner: semantic fixture %s: %v", sc.id, err))
		}
		rendered := semantic.Render(&node, semantic.Options{Width: sc.width, IsDark: true})
		category := "extension"
		storySurface := "native-tui"
		if len(sc.id) >= 10 && sc.id[:10] == "ts-footer-" {
			category = "status-bar"
			storySurface = "status-bar"
		}
		stories = append(stories, FrameJson{
			ID:       sc.id,
			Title:    sc.title,
			Category: category,
			Surface:  storySurface,
			State:    sc.state,
			Width:    sc.width,
			Runtime:  "go",
			Note:     sc.note,
			Rows:     linesToRows(rendered.Lines, sc.width),
		})
	}
	return stories
}
