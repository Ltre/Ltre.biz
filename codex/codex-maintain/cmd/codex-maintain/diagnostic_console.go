package main

import (
	"fmt"
	"regexp"
	"strings"

	"github.com/richardwilkes/toolbox/v2/geom"
	"github.com/richardwilkes/unison"
	"github.com/richardwilkes/unison/enums/pathop"
	"github.com/richardwilkes/unison/enums/weight"
	"ltre.biz/codex-maintain/internal/doctor"
)

var consolePath = regexp.MustCompile(`(?i)(?:[a-z]:\\|\\\\\?\\|https?://|wss?://)[^\s"\],]+`)

func formatPrettyReport(r doctor.Report) string {
	var b strings.Builder
	fmt.Fprintf(&b, "Codex Doctor  %s\n总体状态: %s\n", r.CodexVersion, r.OverallStatus)
	if r.SchemaVersion > 0 {
		fmt.Fprintf(&b, "报告格式版本: %d\n", r.SchemaVersion)
	}
	type group struct {
		name   string
		checks []doctor.Check
	}
	var groups []group
	index := map[string]int{}
	for _, c := range r.Checks {
		category := c.Category
		if category == "" {
			category = "其他检查"
		}
		i, ok := index[category]
		if !ok {
			i = len(groups)
			index[category] = i
			groups = append(groups, group{name: category})
		}
		groups[i].checks = append(groups[i].checks, c)
	}
	for _, g := range groups {
		fmt.Fprintf(&b, "\n%s\n", g.name)
		for _, c := range g.checks {
			mark := "?"
			switch strings.ToLower(c.Status) {
			case "ok":
				mark = "✓"
			case "warn", "warning":
				mark = "⚠"
			case "error", "fail", "failed":
				mark = "✗"
			}
			fmt.Fprintf(&b, "  %s  %s  [%s]   %s\n", mark, c.ID, c.Status, c.Summary)
			for _, detail := range c.Details {
				fmt.Fprintf(&b, "     %s\n", detail)
			}
			for _, issue := range c.Issues {
				if issue.Severity != "" {
					fmt.Fprintf(&b, "     严重程度: %s\n", issue.Severity)
				}
				fmt.Fprintf(&b, "     原因: %s\n", issue.Cause)
				if issue.Measured != nil {
					fmt.Fprintf(&b, "     实际: %s\n", *issue.Measured)
				}
				if issue.Expected != nil {
					fmt.Fprintf(&b, "     预期: %s\n", *issue.Expected)
				}
				if issue.Remedy != nil {
					fmt.Fprintf(&b, "     建议: %s\n", *issue.Remedy)
				}
				if len(issue.Fields) > 0 {
					fmt.Fprintf(&b, "     相关字段: %s\n", strings.Join(issue.Fields, ", "))
				}
			}
			if c.Remediation != nil {
				fmt.Fprintf(&b, "     处理建议: %s\n", *c.Remediation)
			}
		}
	}
	if r.Stderr != "" {
		fmt.Fprintf(&b, "\n标准错误输出\n%s\n", r.Stderr)
	}
	if r.ExitError != "" {
		fmt.Fprintf(&b, "\n进程退出状态: %s\n", r.ExitError)
	}
	return b.String()
}

// Keep the native field for selection, copying and accessibility. The overlay
// colors unwrapped lines; while text is selected, native selection takes priority.
func styleDiagnosticField(f *unison.Field) {
	d := unison.MonospacedFont.Descriptor()
	d.Size = 12
	d.Weight = weight.Regular
	f.Font = d.Font()
	f.EditableInk = unison.RGB(15, 19, 27)
	f.OnEditableInk = unison.RGB(219, 226, 237)
	f.SelectionInk = unison.RGB(52, 91, 145)
	f.OnSelectionInk = unison.RGB(255, 255, 255)
	f.SetBorder(unison.NewEmptyBorder(geom.NewUniformInsets(14)))
	f.SetWrap(false)
	readableLogField(f)
	f.DrawCallback = func(canvas *unison.Canvas, dirty geom.Rect) {
		f.DefaultDraw(canvas, dirty)
		if f.HasSelectionRange() {
			return
		}
		canvas.Save()
		defer canvas.Restore()
		canvas.ClipRect(f.ContentRect(false), pathop.Intersect, false)
		x := f.ContentRect(false).X + 1
		y := f.ContentRect(false).Y
		for _, line := range strings.Split(f.Text(), "\n") {
			decoration := &unison.TextDecoration{Font: f.Font, OnBackgroundInk: f.OnEditableInk}
			full := unison.NewText(line, decoration)
			baseline := y + full.Baseline()
			trimmed := strings.TrimSpace(line)
			var ink unison.Ink
			switch {
			case strings.HasPrefix(trimmed, "✓"):
				ink = unison.RGB(80, 218, 139)
			case strings.HasPrefix(trimmed, "⚠"):
				ink = unison.RGB(255, 191, 74)
			case strings.HasPrefix(trimmed, "✗"):
				ink = unison.RGB(255, 111, 124)
			case line != "" && !strings.HasPrefix(line, " ") && !strings.Contains(line, ":"):
				ink = unison.RGB(150, 191, 255)
			}
			if ink != nil {
				unison.NewText(line, &unison.TextDecoration{Font: f.Font, OnBackgroundInk: ink}).Draw(canvas, geom.NewPoint(x, baseline))
			}
			if strings.HasPrefix(line, "     ") {
				if key, _, ok := strings.Cut(line, ":"); ok {
					unison.NewText(key+":", &unison.TextDecoration{Font: f.Font, OnBackgroundInk: unison.RGB(150, 164, 183)}).Draw(canvas, geom.NewPoint(x, baseline))
				}
			}
			for _, loc := range consolePath.FindAllStringIndex(line, -1) {
				before := unison.NewText(line[:loc[0]], decoration)
				unison.NewText(line[loc[0]:loc[1]], &unison.TextDecoration{Font: f.Font, OnBackgroundInk: unison.RGB(104, 205, 255)}).Draw(canvas, geom.NewPoint(x+before.Width(), baseline))
			}
			y += max(full.Height(), f.Font.LineHeight())
		}
	}
}
