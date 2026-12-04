package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"ltre.biz/codex-maintain/internal/doctor"
	"ltre.biz/codex-maintain/internal/proxy"
)

func TestUtilitiesWithIsolatedDependencies(t *testing.T) {
	oldCommand, oldSettings, oldLocal, oldProbe := utilityCommand, utilitySettings, utilityLocalCandidates, utilityProbe
	t.Cleanup(func() {
		utilityCommand, utilitySettings, utilityLocalCandidates, utilityProbe = oldCommand, oldSettings, oldLocal, oldProbe
	})
	dir := t.TempDir()
	t.Setenv("LOCALAPPDATA", dir)
	t.Setenv("CODEX_HOME", dir)
	root := filepath.Join(dir, "OpenAI", "Codex", "bin", "v1")
	if err := os.MkdirAll(root, 0700); err != nil {
		t.Fatal(err)
	}
	exe := filepath.Join(root, "codex.exe")
	if err := os.WriteFile(exe, []byte("mock"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "config.toml"), []byte("[features]\n"), 0600); err != nil {
		t.Fatal(err)
	}
	var gotExe string
	var gotArgs []string
	utilityCommand = func(_ context.Context, name string, args ...string) (string, error) {
		gotExe, gotArgs = name, append([]string(nil), args...)
		return "mock doctor output", nil
	}
	utilitySettings = func(context.Context) (proxy.Settings, error) {
		return proxy.Settings{Enabled: true, Server: "https=127.0.0.1:1001;socks=127.0.0.1:1002"}, nil
	}
	utilityLocalCandidates = func(context.Context) ([]proxy.Candidate, error) { return nil, nil }
	utilityProbe = func(_ context.Context, c proxy.Candidate) (string, error) { return "HTTP 200 mock " + c.Address, nil }

	ctx := context.Background()
	find, err := runUtility(ctx, "find", "")
	if err != nil || !strings.Contains(find, exe) {
		t.Fatalf("find: %s %v", find, err)
	}
	for _, tc := range []struct {
		id   string
		args []string
	}{
		{"all", []string{"doctor", "--all"}},
		{"json", []string{"doctor", "--json"}},
		{"network", []string{"doctor", "--network-only"}},
		{"override", []string{"doctor", "--network-only", "-c", "features.respect_system_proxy=true"}},
	} {
		out, err := runUtility(ctx, tc.id, exe)
		if err != nil || gotExe != exe || !reflect.DeepEqual(gotArgs, tc.args) || !strings.Contains(out, "mock doctor output") {
			t.Errorf("%s: out=%s exe=%s args=%v err=%v", tc.id, out, gotExe, gotArgs, err)
		}
	}
	for _, tc := range []struct{ id, want string }{{"http", "127.0.0.1:1001"}, {"socks", "127.0.0.1:1002"}, {"settings", "https=127.0.0.1:1001"}, {"config", filepath.Join(dir, "config.toml")}, {"backup", "备份完成"}} {
		out, err := runUtility(ctx, tc.id, exe)
		if err != nil || !strings.Contains(out, tc.want) {
			t.Errorf("%s: %s / %v", tc.id, out, err)
		}
	}
	utilityProbe = func(context.Context, proxy.Candidate) (string, error) {
		return "mock detail", errors.New("mock timeout")
	}
	out, err := runUtility(ctx, "socks", exe)
	if err == nil || !strings.Contains(out, "mock timeout") {
		t.Errorf("failed proxy must be reported: %s %v", out, err)
	}
	utilityCommand = func(context.Context, string, ...string) (string, error) {
		return "partial output", errors.New("mock exit failure")
	}
	out, err = runUtility(ctx, "network", exe)
	if err == nil || !strings.Contains(out, "partial output") {
		t.Errorf("doctor failure should retain output: %s %v", out, err)
	}
	if _, err := runUtility(ctx, "network", ""); err == nil {
		t.Error("missing executable must fail")
	}
	if _, err := runUtility(ctx, "unknown", exe); err == nil {
		t.Error("unknown action must fail")
	}
}

func TestUtilitySubprocess(t *testing.T) {
	switch os.Getenv("CODEX_MAINTAIN_TEST_HELPER") {
	case "output":
		fmt.Print("simulated child output")
		os.Exit(0)
	case "cwd":
		cwd, _ := os.Getwd()
		fmt.Print(cwd)
		os.Exit(0)
	case "wait":
		time.Sleep(5 * time.Second)
		os.Exit(0)
	}
}

func TestUtilityCommandStartsAndCancelsIsolatedSubprocess(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("CODEX_MAINTAIN_TEST_HELPER", "output")
	out, err := runUtilityCommand(context.Background(), exe, "-test.run=^TestUtilitySubprocess$")
	if err != nil || !strings.Contains(out, "simulated child output") {
		t.Fatalf("subprocess: %s %v", out, err)
	}
	t.Setenv("CODEX_MAINTAIN_TEST_HELPER", "cwd")
	wantDir := t.TempDir()
	out, err = runUtilityCommand(doctor.WithWorkingDirectory(context.Background(), wantDir), exe, "-test.run=^TestUtilitySubprocess$")
	if err != nil || !strings.EqualFold(filepath.Clean(out), filepath.Clean(wantDir)) {
		t.Fatalf("utility cwd: got %q, want %q: %v", out, wantDir, err)
	}
	t.Setenv("CODEX_MAINTAIN_TEST_HELPER", "wait")
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	_, err = runUtilityCommand(ctx, exe, "-test.run=^TestUtilitySubprocess$")
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("timeout was not reported: %v", err)
	}
}

// Opt-in: sends real HTTPS requests via detected local/system proxies, without
// starting Codex or reading or changing its configuration.
func TestProxyUtilityIntegration(t *testing.T) {
	if os.Getenv("CODEX_MAINTAIN_PROXY_INTEGRATION") != "1" {
		t.Skip("real proxy integration not requested")
	}
	for _, id := range []string{"http", "socks"} {
		ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
		out, err := checkProxies(ctx, id)
		cancel()
		if err != nil || !strings.Contains(out, "成功：HTTP 2") {
			t.Errorf("%s check failed: %s %v", id, out, err)
		}
	}
}

func TestBackupUsesCodexHomeAndDoesNotOverwrite(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("CODEX_HOME", dir)
	path := filepath.Join(dir, "config.toml")
	const original = "[features]\nrespect_system_proxy = false\n"
	if err := os.WriteFile(path, []byte(original), 0600); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		result, err := backupConfiguration()
		if err != nil || !strings.Contains(result, "备份完成") {
			t.Fatalf("backup %d: %s %v", i, result, err)
		}
	}
	files, err := filepath.Glob(path + ".backup-*")
	if err != nil || len(files) != 2 {
		t.Fatalf("expected two backups: %v %v", files, err)
	}
	for _, name := range append(files, path) {
		content, err := os.ReadFile(name)
		if err != nil || string(content) != original {
			t.Fatalf("unexpected file %s: %q %v", name, content, err)
		}
	}
}
