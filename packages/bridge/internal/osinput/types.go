// Package osinput implements OS-level humanized mouse & keyboard input
// (pure Go stdlib, CGO_ENABLED=0) for Phase 2 Stealth mode.
package osinput

import (
	"context"
	"errors"
	"math"
)

// ErrUnsupportedPlatform is returned on non-Windows platforms where OS-level
// SendInput is not implemented.
var ErrUnsupportedPlatform = errors.New("osinput: unsupported platform")

// MouseButton identifies which mouse button to click.
type MouseButton int

const (
	MouseLeft MouseButton = iota
	MouseRight
	MouseMiddle
)

// Point represents a 2D coordinate in CSS viewport or screen space.
type Point struct {
	X float64
	Y float64
}

// Rect represents a bounding box in CSS viewport coordinates.
type Rect struct {
	X      float64
	Y      float64
	Width  float64
	Height float64
}

// ScreenMetrics mirrors protocol.ScreenMetrics so osinput has no protocol import cycle.
type ScreenMetrics struct {
	ScreenX          float64
	ScreenY          float64
	OuterWidth       float64
	OuterHeight      float64
	InnerWidth       float64
	InnerHeight      float64
	DevicePixelRatio float64
}

// Engine defines the OS-level humanized input interface used by tools.Dispatcher.
type Engine interface {
	MoveAndClick(ctx context.Context, x, y int, button MouseButton) error
	Move(ctx context.Context, x, y int) error
	Drag(ctx context.Context, fromX, fromY, toX, toY int) error
	Scroll(ctx context.Context, x, y int, deltaX, deltaY float64) error
	TypeText(ctx context.Context, text string) error
	PressKey(ctx context.Context, key string, modifiers []string) error
	ViewportToPhysical(metrics ScreenMetrics, vpX, vpY float64) (int, int, error)
	CurrentCursorPos() (int, int, error)
}

// ViewportToLogicalScreen converts a CSS viewport coordinate (vpX, vpY) into
// logical screen DIPs (independent of per-monitor physical DPI scaling) using
// Chrome's window geometry.
func ViewportToLogicalScreen(m ScreenMetrics, vpX, vpY float64) (float64, float64) {
	// Horizontal window frame border (left/right equal on Windows Chromium; 0 when maximized).
	borderX := (m.OuterWidth - m.InnerWidth) / 2.0
	if borderX < 0 {
		borderX = 0
	}
	// Top browser chrome height (tab bar + omnibox + bookmarks bar).
	// Bottom frame border matches borderX on Windows Chromium.
	chromeTop := m.OuterHeight - m.InnerHeight - borderX
	if chromeTop < 0 {
		chromeTop = m.OuterHeight - m.InnerHeight
		if chromeTop < 0 {
			chromeTop = 0
		}
	}
	return m.ScreenX + borderX + vpX, m.ScreenY + chromeTop + vpY
}

// NormalizeVirtualDesktop maps a physical pixel coordinate (physX, physY) on
// the virtual desktop [vx, vx+vw) x [vy, vy+vh) into Win32 SendInput's
// MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK range [0, 65535].
func NormalizeVirtualDesktop(physX, physY, vx, vy, vw, vh int) (int32, int32) {
	if vw <= 1 {
		vw = 1920
	}
	if vh <= 1 {
		vh = 1080
	}
	nx := math.Round(float64(physX-vx) * 65535.0 / float64(vw-1))
	ny := math.Round(float64(physY-vy) * 65535.0 / float64(vh-1))
	if nx < 0 {
		nx = 0
	} else if nx > 65535 {
		nx = 65535
	}
	if ny < 0 {
		ny = 0
	} else if ny > 65535 {
		ny = 65535
	}
	return int32(nx), int32(ny)
}
