package main

import (
	"strings"
	"testing"

	"ltre.biz/codex-maintain/internal/doctor"
)

func TestFormattedDiagnosticRetainsChecksAndEvidence(t *testing.T) {
	actual, expected, remedy := "15s", "10s", "check proxy"
	r := doctor.Report{SchemaVersion: 1, CodexVersion: "mock", OverallStatus: "warning", Stderr: "mock stderr", ExitError: "exit 1", Checks: []doctor.Check{
		{ID: "network.websocket", Category: "Connectivity", Status: "warning", Summary: "timeout", Details: []string{`cwd: C:\mock\workspace`}, Issues: []doctor.Issue{{Severity: "warning", Cause: "timeout cause", Measured: &actual, Expected: &expected, Remedy: &remedy, Fields: []string{"route"}}}, Remediation: &remedy},
		{ID: "config.test", Category: "Configuration", Status: "ok", Summary: "loaded"},
		{ID: "unknown.test", Category: "Configuration", Status: "unexpected", Summary: "unknown"},
	}}
	got := formatPrettyReport(r)
	for _, want := range []string{"mock", "Connectivity", "⚠", "network.websocket", "timeout", `C:\mock\workspace`, "timeout cause", "15s", "10s", "check proxy", "route", "✓", "config.test", "?", "unexpected", "mock stderr", "exit 1"} {
		if !strings.Contains(got, want) {
			t.Errorf("missing %q in formatted report", want)
		}
	}
	if !consolePath.MatchString(`cwd: C:\mock\workspace`) || !consolePath.MatchString("url: https://example.com/") {
		t.Error("expected file paths and URLs to be highlighted")
	}
}
