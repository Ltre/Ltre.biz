// Package assets holds resources embedded in the application executable.
package assets

import _ "embed"

// IconPNG is the compact image embedded for the window title icon.
//
//go:embed icon-window.png
var IconPNG []byte
