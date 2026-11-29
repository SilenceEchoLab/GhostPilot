//go:build !windows

package osinput

import (
	"context"
	"math"
)

type stubEngine struct{}

// New returns a non-Windows stub Engine so cross-compilation succeeds cleanly.
func New() Engine {
	return &stubEngine{}
}

func (*stubEngine) MoveAndClick(context.Context, int, int, MouseButton) error {
	return ErrUnsupportedPlatform
}

func (*stubEngine) Move(context.Context, int, int) error {
	return ErrUnsupportedPlatform
}

func (*stubEngine) Drag(context.Context, int, int, int, int) error {
	return ErrUnsupportedPlatform
}

func (*stubEngine) Scroll(context.Context, int, int, float64, float64) error {
	return ErrUnsupportedPlatform
}

func (*stubEngine) TypeText(context.Context, string) error {
	return ErrUnsupportedPlatform
}

func (*stubEngine) PressKey(context.Context, string, []string) error {
	return ErrUnsupportedPlatform
}

func (*stubEngine) ViewportToPhysical(metrics ScreenMetrics, vpX, vpY float64) (int, int, error) {
	logX, logY := ViewportToLogicalScreen(metrics, vpX, vpY)
	dpr := metrics.DevicePixelRatio
	if dpr <= 0 {
		dpr = 1.0
	}
	return int(math.Round(logX * dpr)), int(math.Round(logY * dpr)), nil
}

func (*stubEngine) CurrentCursorPos() (int, int, error) {
	return 0, 0, ErrUnsupportedPlatform
}
