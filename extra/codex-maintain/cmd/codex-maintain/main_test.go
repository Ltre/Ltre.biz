package main

import (
	"context"
	"errors"
	"image/png"
	"math"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/richardwilkes/toolbox/v2/geom"
	"github.com/richardwilkes/unison"
	"github.com/richardwilkes/unison/enums/mod"
	"ltre.biz/codex-maintain/internal/doctor"
)

func TestMockDiagnosisShowsSeparateProblemCards(t *testing.T) {
	oldDiscover, oldActive, oldDoctor, oldUtility := discoverCandidates, discoverActive, runDoctorReport, executeUtility
	executeUtility = func(_ context.Context, id, exe string) (string, error) {
		result := "mock utility " + id + " " + exe
		if id == "all" {
			result += "\n" + strings.Repeat("long mocked output\n", 100) + "last output line"
		}
		return result, nil
	}
	discoverCandidates = func(string) ([]doctor.Candidate, error) { return []doctor.Candidate{{Path: `C:\mock\codex.exe`}}, nil }
	discoverActive = func() ([]string, error) { return nil, nil }
	var healthy atomic.Bool
	var usedDir atomic.Value
	runDoctorReport = func(ctx context.Context, _ string, _ bool, _ bool) (doctor.Report, error) {
		if dir, err := doctor.WorkingDirectory(ctx); err == nil {
			usedDir.Store(dir)
		}
		if healthy.Load() {
			return doctor.Report{SchemaVersion: 1, OverallStatus: "ok", Checks: []doctor.Check{{ID: "network.websocket_reachability", Status: "ok"}}, Raw: `{"healthy":true}`}, nil
		}
		return doctor.Report{SchemaVersion: 1, OverallStatus: "warning", CodexVersion: "mock", Checks: []doctor.Check{
			{ID: "network.websocket_reachability", Category: "Connectivity", Status: "warning", Summary: "WebSocket handshake timed out while connecting to the configured provider endpoint", Details: append([]string{"timeout: 15000 ms", `config: C:\mock\config.toml`}, strings.Split(strings.Repeat("mock report line\n", 100)+"last report line", "\n")...)},
			{ID: "config.mcp", Status: "warning", Summary: "MCP configuration has optional missing environment variables that require attention"},
			{ID: "state.threads", Status: "fail", Summary: "会话文件与状态数据库之间的索引记录不一致，请查看完整诊断结果确认具体原因"},
		}, Raw: "{\n" + strings.Repeat("mock report line\n", 100) + "last report line\n}", Stderr: "mock stderr line"}, nil
	}
	t.Cleanup(func() {
		discoverCandidates, discoverActive, runDoctorReport, executeUtility = oldDiscover, oldActive, oldDoctor, oldUtility
	})
	var ui *app
	var err error
	screen, e := unison.StartHeadless(unison.HeadlessConfig{Width: 1100, Height: 850}, unison.StartupFinishedCallback(func() { ui, err = newApp() }))
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(screen.Stop)
	if err != nil {
		t.Fatal(err)
	}
	var initialRows int
	screen.Do(func() { initialRows = len(ui.problemRows) })
	if initialRows != 0 {
		t.Fatal("problem cards shown before diagnosis")
	}
	testCtx, testCancel := context.WithCancel(context.Background())
	defer testCancel()
	screen.Do(func() { ui.cancel = testCancel; ui.setBusy(true) })
	screen.Sync()
	screen.Do(func() {
		button := ui.cancelButton.RectToRoot(ui.cancelButton.ContentRect(true))
		row := ui.diagnose.Parent().RectToRoot(ui.diagnose.Parent().ContentRect(true))
		if ui.cancelButton.Parent() == nil || button.Width < 50 || button.Right() > row.Right()+1 {
			t.Errorf("cancel button is clipped: button=%v row=%v", button, row)
		}
	})
	screen.Click(screen.PanelCenter(ui.cancelButton))
	if !errors.Is(testCtx.Err(), context.Canceled) {
		t.Fatal("cancel button did not cancel the active operation")
	}
	screen.Do(func() { ui.setBusy(false) })
	selectedDir := t.TempDir()
	screen.Do(func() { ui.workDir.SetText(selectedDir) })
	screen.Click(screen.PanelCenter(ui.diagnose))
	deadline := time.Now().Add(3 * time.Second)
	var done bool
	for time.Now().Before(deadline) {
		screen.Do(func() { done = !ui.busy && len(ui.problemRows) == 3 })
		if done {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !done {
		t.Fatal("mocked report did not produce three separate cards")
	}
	if got, _ := usedDir.Load().(string); !strings.EqualFold(got, selectedDir) {
		t.Fatalf("doctor used scope %q, want %q", got, selectedDir)
	}
	for _, width := range []float32{600, 680, 760, 900} {
		screen.Do(func() { ui.window.SetContentRect(geom.NewRect(50, 50, width, 700)) })
		screen.Sync()
		screen.Do(func() {
			left, right := ui.leftColumn.FrameRect().Width, ui.rightColumn.FrameRect().Width
			if left+right <= 0 || math.Abs(float64(left/(left+right))-0.618) > 0.002 {
				t.Errorf("incorrect ratio after resize to %v: %v/%v", width, left, right)
			}
			if len(ui.problemRows) > 0 && ui.problemRows[0].repair != nil {
				button := ui.problemRows[0].repair
				buttonRect := button.RectToRoot(button.ContentRect(true))
				leftRect := ui.leftColumn.RectToRoot(ui.leftColumn.ContentRect(true))
				if buttonRect.Right() > leftRect.Right()+1 {
					t.Errorf("repair button clipped after resize to %v", width)
				}
			}
			leftRect := ui.leftColumn.RectToRoot(ui.leftColumn.ContentRect(true))
			rightRect := ui.rightColumn.RectToRoot(ui.rightColumn.ContentRect(true))
			for _, row := range ui.problemRows {
				cardRect := row.card.RectToRoot(row.card.ContentRect(true))
				if cardRect.Right() > leftRect.Right()+1 || cardRect.Right() > rightRect.X {
					t.Errorf("problem card overlaps right column at width %v", width)
				}
				for _, field := range []*wrappedText{row.summary, row.guidance} {
					var reconstructed strings.Builder
					for _, line := range field.lines(field.ContentRect(false).Width) {
						reconstructed.WriteString(string(line.Runes()))
					}
					if reconstructed.String() != field.value {
						t.Errorf("wrapped text changed at width %v: got %q, want %q", width, reconstructed.String(), field.value)
					}
				}
			}
			if ui.rawButton.Parent() == nil || ui.rawButton.Parent() != ui.logButton.Parent() || ui.rawButton.Parent().Parent() != ui.logsPanel {
				t.Error("log buttons must share a row in the logs section")
			}
			logsRect := ui.logsPanel.RectToRoot(ui.logsPanel.ContentRect(false))
			rawRect := ui.rawButton.RectToRoot(ui.rawButton.ContentRect(true))
			logRect := ui.logButton.RectToRoot(ui.logButton.ContentRect(true))
			if rawRect.Right() > logRect.X+1 || logRect.Right() > logsRect.Right()+1 || rawRect.Y != logRect.Y {
				t.Errorf("log buttons overlap or overflow at width %v: %v %v (section %v)", width, rawRect, logRect, logsRect)
			}
			top, bottom := ui.toolsPanel.FrameRect().Height, ui.logsPanel.FrameRect().Height
			if top+bottom <= 0 || math.Abs(float64(top/(top+bottom))-0.7) > 0.002 {
				t.Errorf("sidebar should divide height 70/30: %v/%v", top, bottom)
			}
		})
	}
	screen.Do(func() {
		if ui.viewerKind != "" {
			t.Error("diagnostic log must be closed by default")
		}
		left, right := ui.leftColumn.FrameRect().Width, ui.rightColumn.FrameRect().Width
		if left+right <= 0 || math.Abs(float64(left/(left+right))-0.618) > 0.002 {
			t.Errorf("columns should divide available width 61.8/38.2: left=%v right=%v", left, right)
		}
		for _, row := range ui.problemRows {
			if row.details == nil || row.details.Parent() == nil {
				t.Errorf("missing details button: %s", row.check.ID)
			}
			if row.check.ID == "network.websocket_reachability" {
				if row.repair == nil || row.repair.Parent() != row.details.Parent() {
					t.Error("repair button must be on the websocket card")
				}
			} else if row.repair != nil {
				t.Errorf("unexpected repair on %s", row.check.ID)
			}
		}
		if !ui.rawButton.Enabled() {
			t.Error("raw report should be available on demand")
		}
	})
	if name := os.Getenv("CODEX_MAINTAIN_MOCK_SCREENSHOT"); name != "" {
		f, e := os.Create(name)
		if e != nil {
			t.Fatal(e)
		}
		defer f.Close()
		if e = png.Encode(f, screen.Capture()); e != nil {
			t.Fatal(e)
		}
	}
	screen.Click(screen.PanelCenter(ui.rawButton))
	var logVisible bool
	var maxScroll float32
	screen.Do(func() {
		logVisible = ui.viewerKind == "diagnostic" && ui.viewerScroll != nil && ui.viewerScroll.Parent() == ui.root
		if ui.viewerScroll != nil {
			maxScroll = ui.viewerScroll.Bar(false).MaxValue()
		}
		if !strings.Contains(ui.diagnosticLog.Text(), selectedDir) || !strings.Contains(ui.diagnosticLog.Text(), "last report line") || !strings.Contains(ui.diagnosticLog.Text(), "mock stderr line") || !strings.Contains(ui.rawDiagnosticLog.Text(), "last report line") {
			t.Error("formatted details and raw stdout/stderr should be retained")
		}
	})
	if !logVisible {
		t.Fatal("diagnostic log did not open inside the application window")
	}
	if maxScroll <= 0 {
		t.Fatal("expanded diagnostic log must be scrollable")
	}
	if name := os.Getenv("CODEX_MAINTAIN_CONSOLE_INITIAL_SCREENSHOT"); name != "" {
		f, e := os.Create(name)
		if e != nil {
			t.Fatal(e)
		}
		defer f.Close()
		if e = png.Encode(f, screen.Capture()); e != nil {
			t.Fatal(e)
		}
	}
	var originalLog string
	screen.Do(func() { originalLog = ui.diagnosticLog.Text() })
	screen.Click(screen.PanelCenter(ui.viewerScroll))
	screen.Type("unexpected edit")
	screen.KeyPress(unison.KeyBackspace, mod.None)
	screen.Do(func() {
		if ui.diagnosticLog.Text() != originalLog {
			t.Error("diagnostic log must remain read-only")
		}
		ui.diagnosticLog.SelectAll()
		if ui.diagnosticLog.SelectedText() != originalLog {
			t.Error("formatted diagnostic report must remain selectable and copyable")
		}
		ui.diagnosticLog.SetSelectionToStart()
	})
	if name := os.Getenv("CODEX_MAINTAIN_EXPANDED_SCREENSHOT"); name != "" {
		f, e := os.Create(name)
		if e != nil {
			t.Fatal(e)
		}
		defer f.Close()
		if e = png.Encode(f, screen.Capture()); e != nil {
			t.Fatal(e)
		}
	}
	screen.Click(screen.PanelCenter(ui.diagnosticToggle))
	screen.Do(func() {
		if ui.viewerScroll.Content() != ui.rawDiagnosticLog || !strings.Contains(ui.rawDiagnosticLog.Text(), "mock stderr line") {
			t.Error("raw report toggle must preserve original output")
		}
	})
	screen.Click(screen.PanelCenter(ui.diagnosticToggle))
	screen.Do(func() {
		if ui.viewerScroll.Content() != ui.diagnosticLog {
			t.Error("formatted report toggle did not return")
		}
	})
	screen.Wheel(screen.PanelCenter(ui.viewerScroll), geom.NewPoint(0, -3), mod.None)
	var scrolled float32
	screen.Do(func() { scrolled = ui.viewerScroll.Bar(false).Value() })
	if scrolled <= 0 {
		t.Error("mouse wheel did not scroll diagnostic log")
	}
	screen.Do(func() { ui.setLog("模拟后台状态更新") })
	screen.Click(screen.PanelCenter(ui.backButton))
	screen.Do(func() {
		if ui.viewerKind != "" || len(ui.problemRows) != 3 || ui.rawButton.Parent().Parent() != ui.logsPanel {
			t.Error("return must restore the same dashboard and issue cards")
		}
	})
	screen.Click(screen.PanelCenter(ui.logButton))
	screen.Do(func() {
		if ui.viewerKind != "operations" || ui.viewerScroll == nil || !strings.Contains(ui.output.Text(), "模拟后台状态更新") {
			t.Error("operation log must open in the same window and contain the latest state")
		}
	})
	screen.Click(screen.PanelCenter(ui.backButton))
	screen.Click(screen.PanelCenter(ui.toolButtons[0]))
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		screen.Do(func() { done = ui.viewerKind == "tool" && strings.Contains(ui.toolOutput.Text(), "mock utility find") })
		if done {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !done {
		t.Fatal("mock utility result did not appear in full-window viewer")
	}
	screen.Sync()
	screen.Do(func() {
		fieldHeight := ui.toolOutput.FrameRect().Height
		viewHeight := ui.viewerScroll.ContentRect(false).Height
		if fieldHeight < viewHeight-4 {
			t.Errorf("utility output should fill the available height: field=%v viewer=%v", fieldHeight, viewHeight)
		}
	})
	if name := os.Getenv("CODEX_MAINTAIN_TOOL_SCREENSHOT"); name != "" {
		f, e := os.Create(name)
		if e != nil {
			t.Fatal(e)
		}
		defer f.Close()
		if e = png.Encode(f, screen.Capture()); e != nil {
			t.Fatal(e)
		}
	}
	screen.Click(screen.PanelCenter(ui.backButton))
	for i, u := range utilities {
		if i == 0 {
			continue
		}
		screen.Do(func() { ui.toolButtons[i].ClickCallback() })
		done = false
		deadline = time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			screen.Do(func() {
				done = ui.viewerKind == "tool" && strings.Contains(ui.toolOutput.Text(), "mock utility "+u.id+" ")
			})
			if done {
				break
			}
			time.Sleep(20 * time.Millisecond)
		}
		if !done {
			t.Fatalf("utility %s did not show its result", u.id)
		}
		if u.id == "all" {
			screen.Sync()
			screen.Do(func() {
				if !strings.Contains(ui.toolOutput.Text(), "last output line") || ui.viewerScroll.Bar(false).MaxValue() <= 0 {
					t.Error("long asynchronous tool output must remain complete and scrollable")
				}
			})
		}
		screen.Do(ui.closeViewer)
	}
	healthy.Store(true)
	screen.Click(screen.PanelCenter(ui.diagnose))
	done = false
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		screen.Do(func() { done = !ui.busy && ui.report.OverallStatus == "ok" })
		if done {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !done {
		t.Fatal("healthy report did not finish")
	}
	screen.Do(func() {
		if len(ui.problemRows) != 0 {
			t.Error("previous issue cards remained after healthy diagnosis")
		}
	})
}

func TestProblemDetailsPreserveDiagnosticEvidence(t *testing.T) {
	actual, expected, remedy := "15s", "under 15s", "check proxy"
	c := doctor.Check{ID: "network.websocket_reachability", Category: "network", Status: "warning", Summary: "timeout", Details: []string{"endpoint: redacted"}, Issues: []doctor.Issue{{Severity: "warning", Cause: "handshake", Measured: &actual, Expected: &expected, Remedy: &remedy, Fields: []string{"endpoint"}}}}
	text := detailsText(c)
	for _, want := range []string{"timeout", "endpoint: redacted", "handshake", "15s", "under 15s", "check proxy", "endpoint"} {
		if !strings.Contains(text, want) {
			t.Errorf("missing %q in details", want)
		}
	}
	if !actionableWebSocket(c) {
		t.Fatal("websocket warning should offer repair")
	}
	c.Status = "ok"
	if actionableWebSocket(c) {
		t.Fatal("healthy websocket must not offer repair")
	}
	c.ID = "config.mcp"
	c.Status = "warning"
	if actionableWebSocket(c) {
		t.Fatal("MCP warning must not offer websocket repair")
	}
}

func TestMultipleCandidatesRemainSelectable(t *testing.T) {
	oldDiscover, oldActive := discoverCandidates, discoverActive
	discoverCandidates = func(string) ([]doctor.Candidate, error) {
		return []doctor.Candidate{{Path: `C:\mock\one\codex.exe`}, {Path: `C:\mock\two\codex.exe`}}, nil
	}
	discoverActive = func() ([]string, error) { return nil, nil }
	t.Cleanup(func() { discoverCandidates, discoverActive = oldDiscover, oldActive })
	var ui *app
	var initErr error
	screen, err := unison.StartHeadless(unison.HeadlessConfig{Width: 1100, Height: 850}, unison.StartupFinishedCallback(func() { ui, initErr = newApp() }))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(screen.Stop)
	if initErr != nil {
		t.Fatal(initErr)
	}
	screen.Do(func() {
		if ui.candidates.Parent() == nil {
			t.Error("multiple candidates must show selector")
		}
		if ui.path.Text() != "" {
			t.Error("ambiguous candidates must not be selected automatically")
		}
		ui.candidates.ChoiceMadeCallback(ui.candidates, 1, `C:\mock\two\codex.exe`)
		if ui.path.Text() != `C:\mock\two\codex.exe` {
			t.Error("selection must set executable path")
		}
	})
}
