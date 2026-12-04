package main

import (
	"strings"
	"unicode"

	"github.com/richardwilkes/toolbox/v2/geom"
	"github.com/richardwilkes/unison"
	"github.com/richardwilkes/unison/enums/role"
)

// wrappedText measures and draws the complete text at the available width.
// Oversized words and unspaced text are split further so they cannot escape a card.
type wrappedText struct {
	unison.Panel
	value      string
	decoration unison.TextDecoration
}

func newWrappedText(value string, size float32, ink unison.Ink, bold bool) *wrappedText {
	w := &wrappedText{value: value, decoration: unison.TextDecoration{Font: font(size, bold), OnBackgroundInk: ink}}
	w.Self = w
	w.Accessibility.Role = role.Label
	w.Accessibility.Name = value
	w.SetSizer(w.sizes)
	w.DrawCallback = w.draw
	return w
}

func (w *wrappedText) lines(width float32) []*unison.Text {
	width = max(width, 1)
	var lines []*unison.Text
	for _, original := range strings.Split(w.value, "\n") {
		if original == "" {
			lines = append(lines, unison.NewText("", &w.decoration))
			continue
		}
		line := unison.NewText(original, &w.decoration)
		for len(line.Runes()) > 0 {
			count := len(line.Runes())
			if line.Width() > width {
				count = max(1, min(line.RuneIndexForPosition(width), count))
				for count > 1 && line.Slice(0, count).Width() > width {
					count--
				}
				for i := count - 1; i > 0; i-- {
					if unicode.IsSpace(line.Runes()[i]) && i >= count/2 {
						count = i + 1
						break
					}
				}
			}
			lines = append(lines, line.Slice(0, count))
			line = line.Slice(count, len(line.Runes()))
		}
	}
	return lines
}

func (w *wrappedText) sizes(hint geom.Size) (geom.Size, geom.Size, geom.Size) {
	width := hint.Width
	if width <= 0 {
		width = 220
	}
	height := float32(len(w.lines(width))) * w.decoration.Font.LineHeight()
	minSize := geom.NewSize(1, height)
	prefSize := geom.NewSize(width, height)
	return minSize, prefSize, unison.MaxSize(prefSize)
}
func (w *wrappedText) draw(canvas *unison.Canvas, _ geom.Rect) {
	r := w.ContentRect(false)
	y := r.Y
	for _, line := range w.lines(r.Width) {
		line.Draw(canvas, geom.NewPoint(r.X, y+line.Baseline()))
		y += w.decoration.Font.LineHeight()
	}
}
