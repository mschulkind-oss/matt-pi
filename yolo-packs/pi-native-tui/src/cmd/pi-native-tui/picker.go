package main

import (
	"fmt"
	"strings"

	"charm.land/bubbles/v2/list"
	tea "charm.land/bubbletea/v2"
	"charm.land/lipgloss/v2"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

type pickerKind string

const (
	pickerModel    pickerKind = "model"
	pickerSettings pickerKind = "settings"
	pickerResume   pickerKind = "resume"
)

type pickerItem struct {
	id        string
	title     string
	desc      string
	filterVal string
	model     *rpc.ModelInfo
	session   *rpc.SessionInfo
	setting   string
}

func (i pickerItem) Title() string       { return i.title }
func (i pickerItem) Description() string { return i.desc }
func (i pickerItem) FilterValue() string {
	if i.filterVal != "" {
		return i.filterVal
	}
	return i.title + " " + i.desc
}

type pickerOverlay struct {
	kind     pickerKind
	list     list.Model
	delegate list.DefaultDelegate
	isDark   bool
	state    rpc.SessionState
	levels   []string
}

func newPickerOverlay(kind pickerKind, title string, items []list.Item, cols, rows int, isDark bool) *pickerOverlay {
	delegate := list.NewDefaultDelegate()
	delegate.Styles = list.NewDefaultItemStyles(isDark)

	pw, ph := pickerDimensions(cols, rows)
	m := list.New(items, delegate, pw, ph)
	m.Title = title
	m.Styles = list.DefaultStyles(isDark)
	m.SetFilteringEnabled(true)
	m.DisableQuitKeybindings()
	m.SetShowHelp(false)
	m.SetShowStatusBar(true)
	m.SetShowPagination(true)

	return &pickerOverlay{
		kind:     kind,
		list:     m,
		delegate: delegate,
		isDark:   isDark,
	}
}

func pickerDimensions(cols, rows int) (int, int) {
	pw := minInt(maxInt(36, cols-8), 76)
	ph := minInt(maxInt(10, rows-6), 22)
	return pw, ph
}

func (p *pickerOverlay) SetSize(cols, rows int) {
	pw, ph := pickerDimensions(cols, rows)
	p.list.SetSize(pw, ph)
}

func (p *pickerOverlay) SetDark(isDark bool) {
	p.isDark = isDark
	p.delegate.Styles = list.NewDefaultItemStyles(isDark)
	p.list.SetDelegate(p.delegate)
	p.list.Styles = list.DefaultStyles(isDark)
}

// Update processes a Bubble Tea message for the picker.
// Returns (selectedItem, closed, cmd).
func (p *pickerOverlay) Update(msg tea.Msg) (*pickerItem, bool, tea.Cmd) {
	if km, ok := msg.(tea.KeyPressMsg); ok {
		switch km.String() {
		case "esc":
			if p.list.FilterState() == list.Unfiltered {
				return nil, true, nil
			}
		case "enter":
			if !p.list.SettingFilter() {
				if sel, ok := p.list.SelectedItem().(pickerItem); ok {
					return &sel, false, nil
				}
				return nil, true, nil
			}
		}
	}

	var cmd tea.Cmd
	p.list, cmd = p.list.Update(msg)
	return nil, false, cmd
}

func (p *pickerOverlay) View(pal ThemePalette) string {
	return lipgloss.NewStyle().
		Border(lipgloss.RoundedBorder()).
		BorderForeground(pal.BorderFg).
		Padding(0, 1).
		Render(p.list.View())
}

func buildModelPickerItems(models []rpc.ModelInfo, current *rpc.ModelInfo) []list.Item {
	items := make([]list.Item, 0, len(models))
	for i := range models {
		m := models[i]
		prefix := ""
		if current != nil && current.Provider == m.Provider && current.ID == m.ID {
			prefix = "● "
		}
		title := prefix + m.Provider + "/" + m.ID
		var descParts []string
		if m.Name != "" && m.Name != m.ID {
			descParts = append(descParts, m.Name)
		}
		if m.ContextWindow > 0 {
			descParts = append(descParts, fmt.Sprintf("%dk ctx", m.ContextWindow/1000))
		}
		if m.Reasoning {
			descParts = append(descParts, "reasoning")
		}
		modelCopy := m
		items = append(items, pickerItem{
			id:        m.Provider + "/" + m.ID,
			title:     title,
			desc:      strings.Join(descParts, " · "),
			filterVal: m.Provider + " " + m.ID + " " + m.Name,
			model:     &modelCopy,
		})
	}
	return items
}

func buildSettingsPickerItems(st rpc.SessionState) []list.Item {
	thinking := st.ThinkingLevel
	if thinking == "" {
		thinking = "off"
	}
	steering := st.SteeringMode
	if steering == "" {
		steering = "one-at-a-time"
	}
	followUp := st.FollowUpMode
	if followUp == "" {
		followUp = "one-at-a-time"
	}
	return []list.Item{
		pickerItem{
			id:        "thinkingLevel",
			title:     "Thinking Level",
			desc:      thinking,
			filterVal: "thinking level " + thinking,
			setting:   "thinkingLevel",
		},
		pickerItem{
			id:        "steeringMode",
			title:     "Steering Mode",
			desc:      steering,
			filterVal: "steering mode " + steering,
			setting:   "steeringMode",
		},
		pickerItem{
			id:        "followUpMode",
			title:     "Follow-up Mode",
			desc:      followUp,
			filterVal: "follow-up mode " + followUp,
			setting:   "followUpMode",
		},
		pickerItem{
			id:        "autoCompaction",
			title:     "Auto Compaction",
			desc:      onOffLabel(st.AutoCompactionEnabled),
			filterVal: "auto compaction",
			setting:   "autoCompaction",
		},
		pickerItem{
			id:        "autoRetry",
			title:     "Auto Retry",
			desc:      onOffLabel(st.AutoRetryEnabled),
			filterVal: "auto retry",
			setting:   "autoRetry",
		},
	}
}

func buildResumePickerItems(sessions []rpc.SessionInfo) []list.Item {
	items := make([]list.Item, 0, len(sessions))
	for i := range sessions {
		s := sessions[i]
		title := s.Name
		if title == "" {
			title = s.FirstMessage
		}
		if title == "" {
			title = s.ID
		}
		desc := s.Timestamp
		if desc == "" {
			desc = s.ID
		}
		sessCopy := s
		items = append(items, pickerItem{
			id:        s.Path,
			title:     title,
			desc:      desc,
			filterVal: title + " " + s.ID + " " + s.Timestamp,
			session:   &sessCopy,
		})
	}
	return items
}

func onOffLabel(b bool) string {
	if b {
		return "on"
	}
	return "off"
}
