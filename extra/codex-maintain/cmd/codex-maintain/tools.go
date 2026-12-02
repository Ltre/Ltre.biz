package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"time"

	"github.com/richardwilkes/toolbox/v2/geom"
	"github.com/richardwilkes/unison"
	"github.com/richardwilkes/unison/enums/align"
	"github.com/richardwilkes/unison/enums/behavior"
	"ltre.biz/codex-maintain/internal/childproc"
	"ltre.biz/codex-maintain/internal/config"
	"ltre.biz/codex-maintain/internal/doctor"
	"ltre.biz/codex-maintain/internal/proxy"
)

type utility struct{ id, title string }

var utilities = []utility{
	{"find", "查找 Codex 程序"},
	{"all", "完整诊断（展开全部）"},
	{"json", "诊断报告（JSON）"},
	{"network", "检查网络和 WebSocket"},
	{"override", "临时启用系统代理检查"},
	{"http", "检查 HTTP 代理"},
	{"socks", "检查 SOCKS5 代理"},
	{"settings", "查看系统代理设置"},
	{"config", "查看代理配置说明"},
	{"backup", "备份 Codex 配置"},
}

var executeUtility = runUtility
var utilitySettings = proxy.SettingsWindows
var utilityLocalCandidates = proxy.LocalCandidates
var utilityProbe = proxy.Test
var utilityCommand = runUtilityCommand

func runUtilityCommand(ctx context.Context, exe string, args ...string) (string, error) {
	dir, err := doctor.WorkingDirectory(ctx)
	if err != nil {
		return "", err
	}
	cmd := exec.CommandContext(ctx, exe, args...)
	cmd.Dir = dir
	childproc.Hide(cmd)
	out, err := cmd.CombinedOutput()
	if ctx.Err() != nil {
		return string(out), fmt.Errorf("命令超时或已取消：%w", ctx.Err())
	}
	return string(out), err
}

func styleSidebarCard(p *unison.Panel) {
	p.SetBorder(unison.NewCompoundBorder(unison.NewLineBorder(borderColor, geom.NewUniformSize(11), geom.NewUniformInsets(1), false), unison.NewEmptyBorder(geom.NewUniformInsets(12))))
	paintSurface(p, cardColor, 11)
}

func (a *app) buildToolsPanel() {
	a.toolsPanel = unison.NewPanel()
	a.toolsPanel.SetLayout(&unison.FlexLayout{Columns: 1, VSpacing: 8})
	styleSidebarCard(a.toolsPanel)
	a.rightColumn.AddChild(a.toolsPanel)
	a.toolsPanel.AddChild(makeLabel("实用工具", 14, textColor, true))
	list := unison.NewPanel()
	list.SetLayout(&unison.FlexLayout{Columns: 1, VSpacing: 5})
	for _, u := range utilities {
		u := u
		button := unison.NewButton()
		styleButton(button, false)
		button.Font = font(11, false)
		button.VMargin = 4
		button.SetTitle(u.title)
		button.SetLayoutData(&unison.FlexLayoutData{HAlign: align.Fill, HGrab: true})
		button.ClickCallback = func() { a.openUtility(u) }
		list.AddChild(button)
		a.toolButtons = append(a.toolButtons, button)
	}
	scroll := unison.NewScrollPanel()
	scroll.BackgroundInk = cardColor
	scroll.SetContent(list, behavior.Follow, behavior.Unmodified)
	scroll.SetLayoutData(&unison.FlexLayoutData{HAlign: align.Fill, VAlign: align.Fill, HGrab: true, VGrab: true})
	a.toolsPanel.AddChild(scroll)
}

func (a *app) openUtility(u utility) {
	if a.viewerKind != "" {
		return
	}
	a.toolOutput = unison.NewMultiLineField()
	a.toolOutput.Font = font(12, false)
	a.toolOutput.EditableInk = cardColor
	a.toolOutput.OnEditableInk = textColor
	a.toolOutput.SetWrap(true)
	readableLogField(a.toolOutput)
	a.toolOutput.SetText(u.title + "\n\n正在执行，请稍候……")
	a.openViewer("tool")
	a.toolGeneration++
	generation := a.toolGeneration
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	ctx = doctor.WithWorkingDirectory(ctx, strings.TrimSpace(a.workDir.Text()))
	a.toolCancel = cancel
	exe := strings.TrimSpace(a.path.Text())
	go func() {
		defer cancel()
		output, err := executeUtility(ctx, u.id, exe)
		unison.InvokeTask(func() {
			if a.viewerKind != "tool" || generation != a.toolGeneration {
				return
			}
			a.toolCancel = nil
			if err != nil {
				output += "\n\n执行未完成：" + err.Error()
			}
			a.toolOutput.SetText(u.title + "\n\n" + output)
			a.viewerScroll.MarkForLayoutAndRedraw()
		})
	}()
}

func runUtility(ctx context.Context, id, exe string) (string, error) {
	switch id {
	case "find":
		root, err := doctor.DefaultRoot()
		if err != nil {
			return "", err
		}
		candidates, err := doctor.Discover(root)
		if err != nil {
			return "扫描目录：" + root, err
		}
		var b strings.Builder
		fmt.Fprintf(&b, "扫描目录：%s\n候选程序：%d\n按修改时间倒序；最新的程序不一定是桌面端当前使用的版本。\n", root, len(candidates))
		for _, c := range candidates {
			fmt.Fprintf(&b, "\n%s\n修改时间：%s\n", c.Path, c.Modified.Local().Format("2006-01-02 15:04:05"))
		}
		if len(candidates) == 0 {
			b.WriteString("\n没有找到 codex.exe。")
		}
		return b.String(), nil
	case "all", "json", "network", "override":
		if exe == "" {
			return "", errors.New("请先在主界面选择 Codex 程序路径。")
		}
		dir, err := doctor.WorkingDirectory(ctx)
		if err != nil {
			return "", err
		}
		args := []string{"doctor"}
		switch id {
		case "all":
			args = append(args, "--all")
		case "json":
			args = append(args, "--json")
		case "network":
			args = append(args, "--network-only")
		case "override":
			args = append(args, "--network-only", "-c", "features.respect_system_proxy=true")
		}
		out, err := utilityCommand(ctx, exe, args...)
		result := fmt.Sprintf("程序：%s\n诊断工作目录：%s\n参数：%s\n\n%s", exe, dir, strings.Join(args, " "), out)
		if id == "override" {
			result = "仅对本次诊断临时启用系统代理，不修改配置。\n\n" + result
		}
		if id == "network" || id == "override" {
			result += "\n一次握手成功不能保证长期连接稳定。"
		}
		return result, err
	case "settings":
		s, err := utilitySettings(ctx)
		if err != nil {
			return "", err
		}
		return fmt.Sprintf("手动系统代理启用：%v\n代理服务器：%s\nPAC 自动配置地址：%s\n\nPAC 规则需要另外检查，不能仅凭此结果确定实际路由。", s.Enabled, s.Server, s.PAC), nil
	case "http", "socks":
		return checkProxies(ctx, id)
	case "config":
		path, err := config.Path()
		if err != nil {
			return "", err
		}
		return fmt.Sprintf("配置路径：%s\n\n[features]\nrespect_system_proxy = true\n\n如需修改，请先执行诊断；发现 WebSocket 问题后使用问题卡片的修复按钮。该流程先检查代理和 WebSocket，再备份并修改配置。修改后需完全重启桌面端。", path), nil
	case "backup":
		return backupConfiguration()
	}
	return "", errors.New("未知工具")
}

func checkProxies(ctx context.Context, protocol string) (string, error) {
	want := "http"
	if protocol == "socks" {
		want = "socks5h"
	}
	var b strings.Builder
	s, settingsErr := utilitySettings(ctx)
	var candidates []proxy.Candidate
	if settingsErr == nil {
		candidates = append(candidates, proxy.DiagnosticCandidates(s, want)...)
	} else {
		fmt.Fprintf(&b, "读取系统代理失败：%v\n", settingsErr)
	}
	local, localErr := utilityLocalCandidates(ctx)
	if localErr != nil {
		fmt.Fprintf(&b, "查找本地代理监听失败：%v\n", localErr)
	} else {
		candidates = append(candidates, local...)
	}
	seen := map[string]bool{}
	count := 0
	passed := 0
	skipped := 0
	for _, c := range candidates {
		if c.Protocol != want || seen[c.Address] {
			continue
		}
		seen[c.Address] = true
		if count >= 8 {
			skipped++
			continue
		}
		count++
		fmt.Fprintf(&b, "\n%s://%s（%s）\n", c.Protocol, c.Address, c.Source)
		probeCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
		out, err := utilityProbe(probeCtx, c)
		cancel()
		if err != nil {
			fmt.Fprintf(&b, "失败：%v\n%s\n", err, out)
		} else {
			passed++
			fmt.Fprintf(&b, "成功：%s\n", out)
		}
		if ctx.Err() != nil {
			return b.String(), ctx.Err()
		}
	}
	if count == 0 {
		return b.String(), fmt.Errorf("未发现 %s 代理候选；请检查系统代理及本地代理软件是否启动。PAC 路由不会自动解析。", want)
	}
	if skipped > 0 {
		fmt.Fprintf(&b, "\n候选过多，跳过 %d 项（最多检查 8 项）。\n", skipped)
	}
	b.WriteString("\nHTTPS 请求结果不代表 WebSocket 握手成功。")
	if passed == 0 {
		return b.String(), fmt.Errorf("%d 个 %s 代理候选均未通过 HTTPS 检查", count, want)
	}
	return b.String(), nil
}

func backupConfiguration() (string, error) {
	path, err := config.Path()
	if err != nil {
		return "", err
	}
	src, err := os.Open(path)
	if err != nil {
		return "配置：" + path, err
	}
	defer src.Close()
	base := path + ".backup-" + time.Now().Format("20060102-150405")
	for n := 0; ; n++ {
		name := base
		if n > 0 {
			name = fmt.Sprintf("%s-%d", base, n)
		}
		out, err := os.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if errors.Is(err, os.ErrExist) {
			continue
		}
		if err != nil {
			return "配置：" + path, err
		}
		_, copyErr := io.Copy(out, src)
		closeErr := out.Close()
		if copyErr != nil {
			return "备份不完整：" + name, copyErr
		}
		if closeErr != nil {
			return "备份可能不完整：" + name, closeErr
		}
		return fmt.Sprintf("备份完成。\n原文件：%s\n备份文件：%s", path, name), nil
	}
}
