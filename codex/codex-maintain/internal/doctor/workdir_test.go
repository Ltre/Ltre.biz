package doctor

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestDoctorDirectoryHelper(t *testing.T) {
	if os.Getenv("CODEX_MAINTAIN_TEST_DOCTOR") != "1" {
		return
	}
	dir, err := os.Getwd()
	if err != nil {
		os.Exit(3)
	}
	data, _ := json.Marshal(map[string]any{"schemaVersion": 1, "checks": []any{map[string]any{"id": "mock.cwd", "status": "ok", "summary": dir}}})
	fmt.Print(string(data))
	os.Exit(0)
}

func TestDiagnosticScopeIsIndependentOfLaunchDirectory(t *testing.T) {
	old := commandContext
	t.Cleanup(func() { commandContext = old })
	helper, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("CODEX_MAINTAIN_TEST_DOCTOR", "1")
	commandContext = func(ctx context.Context, _ string, _ ...string) *exec.Cmd {
		return exec.CommandContext(ctx, helper, "-test.run=^TestDoctorDirectoryHelper$")
	}
	selected := t.TempDir()
	start, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chdir(start) })
	for _, launch := range []string{t.TempDir(), t.TempDir()} {
		if err = os.Chdir(launch); err != nil {
			t.Fatal(err)
		}
		r, err := Run(WithWorkingDirectory(context.Background(), selected), "mock", false, false)
		if err != nil || len(r.Checks) != 1 || !strings.EqualFold(filepath.Clean(r.Checks[0].Summary), filepath.Clean(selected)) {
			t.Fatalf("launch=%s selected=%s report=%+v error=%v", launch, selected, r, err)
		}
	}
	for _, invalid := range []string{"", "relative", filepath.Join(t.TempDir(), "missing")} {
		if _, err := WorkingDirectory(WithWorkingDirectory(context.Background(), invalid)); err == nil {
			t.Errorf("accepted invalid directory %q", invalid)
		}
	}
}
