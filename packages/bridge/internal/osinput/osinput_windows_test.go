//go:build windows

package osinput

import (
	"testing"
	"unsafe"
)

func TestWindowsInputStructSizes(t *testing.T) {
	mSize := unsafe.Sizeof(inputMouse{})
	kSize := unsafe.Sizeof(inputKeyboard{})
	if mSize != kSize {
		t.Fatalf("inputMouse size (%d) != inputKeyboard size (%d)", mSize, kSize)
	}
	// On 64-bit Windows, sizeof(INPUT) == 40; on 32-bit Windows, sizeof(INPUT) == 28.
	if unsafe.Sizeof(uintptr(0)) == 8 && mSize != 40 {
		t.Fatalf("expected 64-bit INPUT size 40, got %d", mSize)
	}
	if unsafe.Sizeof(uintptr(0)) == 4 && mSize != 28 {
		t.Fatalf("expected 32-bit INPUT size 28, got %d", mSize)
	}
}

func TestWindowsDOMKeyMapping(t *testing.T) {
	cases := map[string]uint16{
		"Enter":     vkReturn,
		"Tab":       vkTab,
		"Escape":    vkEscape,
		"Backspace": vkBack,
		"ArrowDown": vkDown,
		"a":         'A',
		"5":         '5',
	}
	for k, want := range cases {
		got, ok := domKeyToVK(k)
		if !ok || got != want {
			t.Fatalf("domKeyToVK(%q) = (%#x, %v), want (%#x, true)", k, got, ok, want)
		}
	}
}
