# 界面资源

`icon.png` 是应用图标原图，供 Unison upack 生成 Windows 可执行文件图标。`icon-window.png` 是从原图生成的 256 像素版本，通过 Go embed 嵌入程序并用于窗口图标；可运行 `scripts/generate-window-icon.ps1` 重新生成。
