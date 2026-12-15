# pi-manage-todo-list

A [Pi](https://pi.dev) extension that replicates VSCode Copilot Chat `manage_todo_list` tool. Track multi-step work with a structured todo list that persists across sessions and displays live progress in a widget above your editor.

> **Heads up:** [pi-tasks](https://github.com/tintinweb/pi-tasks/) is a superior successor to this extension. New users should prefer it.

<img width="600"  alt="image" src="https://github.com/tintinweb/pi-manage-todo-list/raw/master/media/screenshot.png" />




https://github.com/user-attachments/assets/8efa7668-bdd8-4750-9c8b-638f15c32e4a




## Features

### Core `manage_todo_list` Tool (Copilot-compatible)
- **Two operations**: `read` (retrieve current list) and `write` (complete replacement)
- **TodoItem schema**: `id`, `title`, `description`, `status` (not-started | in-progress | completed)
- **Validation**: Required fields, valid statuses, complete replacement only
- **Multiple in-progress**: Supports parallel work and subagents
- **Short plans**: Empty, one-item, and two-item lists are valid without size warnings
- **LLM guidance**: CRITICAL workflow — plan → mark in-progress → complete → mark completed → repeat

### Enhanced Pi Features
- ✓ **Live widget** above the editor showing unfinished work and its remaining count
- ✓ **Session persistence** across switches, forks, and tree navigation
- ✓ **Themed display** with colors for in-progress items; completed items remain in state but are hidden
- ✓ **User commands**: `/todos` (stats) and `/todos clear` (reset)
- ✓ **Status icons**: `✓` completed, `◉` in-progress, `○` not-started
- ✓ **Enhanced feedback**: Progress stats and continuation instructions in tool responses

## Fork display change

This fork retains [tintinweb's upstream extension](https://github.com/tintinweb/pi-manage-todo-list)
and its MIT license. Core owns the compact transcript shell on Pi versions that
support compact hints. The tool supplies progress, active/pending counts, and
validation errors without exposing todo descriptions. Older SDKs ignore hints
and use the original renderers and default shell. Expanded task titles/statuses,
model-facing results, and session reconstruction retain canonical task IDs and
complete plan progress.

The editor widget shows only unfinished tasks, numbered `1..N` in display order,
with an `N remaining` header. These positions are not task IDs: completing,
removing, or reordering work changes visible positions without changing retained
IDs or state. The widget disappears at zero remaining; completed state remains
available through tool results and session history. The upstream image above
illustrates the older display, not this fork's widget.

## Install

**Option A — Install from npm:**
```bash
pi install npm:pi-manage-todo-list
```

**Option B — Load directly (dev):**
```bash
pi -e ~/projects/pi-manage-todo-list/src/index.ts
```

**Option C — Install from local folder:**
```bash
pi install ~/projects/pi-manage-todo-list
```

Then run `pi` normally; the extension auto-discovers.

## Usage

### LLM-driven (automatic)

The agent automatically uses `manage_todo_list` for complex multi-step work:

```
You: Build a REST API with authentication, rate limiting, and tests.

Agent: I'll break this into a structured todo list:
[calls manage_todo_list with write operation]
1. ○ Design API endpoints (not-started)
2. ○ Implement authentication middleware (not-started)
3. ○ Add rate limiting (not-started)
4. ○ Write integration tests (not-started)

Now starting with the first task...
[calls manage_todo_list to mark #1 as in-progress]
```

The widget displays above your editor:

```text
 Todo List — 4 remaining
  ◉ 1. Design API endpoints
  ○ 2. Implement authentication middleware
  ○ 3. Add rate limiting
  ○ 4. Write integration tests
```

### User commands

| Command | Description |
|---------|-------------|
| `/todos` | Show completion stats and refresh widget |
| `/todos clear` | Clear entire todo list |

## How It Works

**State Management:**
- In-memory state per session via `TodoStateManager`
- Persists via `details` field in tool results
- Auto-reconstructs on `session_start` (covers startup/reload/new/resume/fork) and `session_tree`

**Widget:**
- Read-only display of unfinished tasks with a matching remaining-work count
- Consecutive visible positions, status icons, and in-progress colors
- Canonical IDs remain in state and tool results, independently of visible positions
- Updates after every `manage_todo_list` call; clears when no unfinished task remains

**Tool Rendering:**
- `renderCall`: Shows operation type and item count
- `renderResult`: Expandable view with status breakdown

## Comparison to Copilot

| Feature | Copilot | pi-manage-todo-list |
|---------|---------|---------------------|
| **Tool Schema** | Identical | ✓ |
| **Multiple in-progress** | Allowed | ✓ |
| **Small list warning** | Yes (<3 items) | No minimum list size |
| **LLM Workflow** | Basic | Enhanced with continuation instructions |
| **Progress Stats** | Not in response | ✓ Shows X/Y completed |
| **UI Visibility** | None | Live widget |
| **Persistence** | Conversation only | Session file + tool details |
| **Visual Feedback** | Text only | Themed icons + colors |
| **User Control** | None | `/todos` commands |

## Development

**Lint / typecheck / test / build:**
```bash
npm run lint        # biome check src/
npm run typecheck   # tsc --noEmit
npm test            # vitest run (end-to-end suite)
npm run build       # tsc → dist/
```

**Test with Pi:**
```bash
pi -e ./src/index.ts --print "create 3 todos: review code, write tests, deploy"
```

## Project Structure

```
src/
  types.ts          # TodoItem, TodoDetails, TodoStatus
  state-manager.ts  # In-memory state + validation
  tool.ts           # manage_todo_list tool definition
  ui/
    todo-widget.ts  # Read-only widget above editor
  index.ts          # Extension entry point
test/               # End-to-end vitest suite
```

## Changelog

See [CHANGELOG.md](CHANGELOG.md) for version history and release notes.

## License

MIT (see [LICENSE](LICENSE))

## Author

[tintinweb](https://github.com/tintinweb)
