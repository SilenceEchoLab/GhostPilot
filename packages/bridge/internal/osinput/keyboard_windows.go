//go:build windows

package osinput

import (
	"context"
	"fmt"
	"strings"
	"syscall"
	"time"
	"unicode/utf16"
	"unsafe"
)

const (
	keyEventFKeyUp   = 0x0002
	keyEventFUnicode = 0x0004

	cfUnicodeText = 13
	gmemMoveable  = 0x0002

	vkBack    = 0x08
	vkTab     = 0x09
	vkReturn  = 0x0D
	vkShift   = 0x10
	vkControl = 0x11
	vkMenu    = 0x12 // Alt
	vkEscape  = 0x1B
	vkSpace   = 0x20
	vkPrior   = 0x21 // PageUp
	vkNext    = 0x22 // PageDown
	vkEnd     = 0x23
	vkHome    = 0x24
	vkLeft    = 0x25
	vkUp      = 0x26
	vkRight   = 0x27
	vkDown    = 0x28
	vkDelete  = 0x2E
	vkLWin    = 0x5B
	vkV       = 0x56
)

// TypeText types text into the focused window.
// Short printable ASCII uses per-character keyDown/keyUp with 60–180ms jitter.
// CJK, non-ASCII, or long strings (>40 chars) use clipboard backup -> CF_UNICODETEXT
// write -> Ctrl+V -> 100ms delay -> clipboard restore.
func (e *WindowsEngine) TypeText(ctx context.Context, text string) error {
	if text == "" {
		return nil
	}
	e.mu.Lock()
	defer e.mu.Unlock()

	if IsSimpleASCII(text) {
		return e.typeASCIILocked(ctx, text)
	}
	return e.pasteUnicodeLocked(ctx, text)
}

func (e *WindowsEngine) typeASCIILocked(ctx context.Context, text string) error {
	for _, r := range text {
		if r == '\n' {
			if err := sendVKPress(ctx, vkReturn, nil, e.rng.Intn(35)+25); err != nil {
				return err
			}
		} else if r == '\t' {
			if err := sendVKPress(ctx, vkTab, nil, e.rng.Intn(35)+25); err != nil {
				return err
			}
		} else {
			if err := sendASCIIChar(ctx, r, e.rng.Intn(35)+25); err != nil {
				return err
			}
		}
		if err := sleepCtx(ctx, TypingDelay(e.rng)); err != nil {
			return err
		}
	}
	return nil
}

func (e *WindowsEngine) pasteUnicodeLocked(ctx context.Context, text string) error {
	backup, hadBackup, _ := getClipboardText()

	if err := setClipboardText(text); err != nil {
		return fmt.Errorf("clipboard write: %w", err)
	}

	// Ensure clipboard is always restored even on error or cancel.
	defer func() {
		if hadBackup {
			_ = setClipboardText(backup)
		} else {
			_ = clearClipboard()
		}
	}()

	// Send Ctrl+V
	if err := sendVKPress(ctx, vkV, []uint16{vkControl}, 45); err != nil {
		return fmt.Errorf("send Ctrl+V: %w", err)
	}

	// Wait 100ms so target application finishes reading CF_UNICODETEXT before restore.
	if err := sleepCtx(ctx, 100*time.Millisecond); err != nil {
		return err
	}
	return nil
}

// PressKey presses a named DOM key with optional modifiers (Control, Shift, Alt, Meta).
func (e *WindowsEngine) PressKey(ctx context.Context, key string, modifiers []string) error {
	e.mu.Lock()
	defer e.mu.Unlock()

	vk, ok := domKeyToVK(key)
	if !ok {
		// Fall back to Unicode key event for single unknown rune.
		runes := []rune(key)
		if len(runes) == 1 {
			return sendUnicodeRune(runes[0])
		}
		return fmt.Errorf("unsupported key %q", key)
	}

	modVKs := make([]uint16, 0, len(modifiers))
	for _, m := range modifiers {
		if mvk, mok := domModifierToVK(m); mok {
			modVKs = append(modVKs, mvk)
		}
	}

	holdMs := 45 + e.rng.Intn(46) // 45..90ms
	return sendVKPress(ctx, vk, modVKs, holdMs)
}

func sendASCIIChar(ctx context.Context, r rune, holdMs int) error {
	res, _, _ := procVkKeyScanW.Call(uintptr(uint16(r)))
	signed := int16(res)
	if signed == -1 {
		return sendUnicodeRune(r)
	}
	vk := uint16(signed & 0xFF)
	shiftState := byte((uint16(signed) >> 8) & 0xFF)

	var mods []uint16
	if shiftState&1 != 0 {
		mods = append(mods, vkShift)
	}
	if shiftState&2 != 0 {
		mods = append(mods, vkControl)
	}
	if shiftState&4 != 0 {
		mods = append(mods, vkMenu)
	}
	return sendVKPress(ctx, vk, mods, holdMs)
}

func sendVKPress(ctx context.Context, vk uint16, mods []uint16, holdMs int) error {
	for _, m := range mods {
		if err := sendKeyVK(m, false); err != nil {
			return err
		}
	}
	if err := sendKeyVK(vk, false); err != nil {
		releaseMods(mods)
		return err
	}
	if err := sleepCtx(ctx, time.Duration(holdMs)*time.Millisecond); err != nil {
		_ = sendKeyVK(vk, true)
		releaseMods(mods)
		return err
	}
	err := sendKeyVK(vk, true)
	releaseMods(mods)
	return err
}

func releaseMods(mods []uint16) {
	for i := len(mods) - 1; i >= 0; i-- {
		_ = sendKeyVK(mods[i], true)
	}
}

func sendKeyVK(vk uint16, up bool) error {
	var flags uint32
	if up {
		flags = keyEventFKeyUp
	}
	in := inputKeyboard{
		typ: inputKeyboardType,
		ki: keybdInput{
			wVk:     vk,
			dwFlags: flags,
		},
	}
	return sendInputs(unsafe.Pointer(&in), 1, unsafe.Sizeof(in))
}

func sendUnicodeRune(r rune) error {
	encoded := utf16.Encode([]rune{r})
	for _, u := range encoded {
		down := inputKeyboard{
			typ: inputKeyboardType,
			ki: keybdInput{
				wScan:   u,
				dwFlags: keyEventFUnicode,
			},
		}
		up := inputKeyboard{
			typ: inputKeyboardType,
			ki: keybdInput{
				wScan:   u,
				dwFlags: keyEventFUnicode | keyEventFKeyUp,
			},
		}
		if err := sendInputs(unsafe.Pointer(&down), 1, unsafe.Sizeof(down)); err != nil {
			return err
		}
		if err := sendInputs(unsafe.Pointer(&up), 1, unsafe.Sizeof(up)); err != nil {
			return err
		}
	}
	return nil
}

func openClipboardWithRetry() error {
	var lastErr error
	for i := 0; i < 6; i++ {
		r, _, err := procOpenClipboard.Call(0)
		if r != 0 {
			return nil
		}
		lastErr = err
		time.Sleep(10 * time.Millisecond)
	}
	return fmt.Errorf("OpenClipboard failed: %w", lastErr)
}

func getClipboardText() (string, bool, error) {
	if err := openClipboardWithRetry(); err != nil {
		return "", false, err
	}
	defer procCloseClipboard.Call()

	hData, _, _ := procGetClipboardData.Call(cfUnicodeText)
	if hData == 0 {
		return "", false, nil
	}
	ptr, _, err := procGlobalLock.Call(hData)
	if ptr == 0 {
		return "", false, fmt.Errorf("GlobalLock failed: %w", err)
	}
	defer procGlobalUnlock.Call(hData)

	sizeBytes, _, _ := procGlobalSize.Call(hData)
	maxUnits := int(sizeBytes / 2)
	if maxUnits <= 0 {
		return "", true, nil
	}

	u16 := unsafe.Slice((*uint16)(unsafe.Pointer(ptr)), maxUnits)
	// Truncate at first NUL terminator.
	n := 0
	for n < len(u16) && u16[n] != 0 {
		n++
	}
	return syscall.UTF16ToString(u16[:n]), true, nil
}

func setClipboardText(text string) error {
	if err := openClipboardWithRetry(); err != nil {
		return err
	}
	defer procCloseClipboard.Call()

	r, _, err := procEmptyClipboard.Call()
	if r == 0 {
		return fmt.Errorf("EmptyClipboard failed: %w", err)
	}

	u16 := utf16.Encode([]rune(text))
	u16 = append(u16, 0) // NUL terminator
	byteLen := uintptr(len(u16) * 2)

	hMem, _, err := procGlobalAlloc.Call(gmemMoveable, byteLen)
	if hMem == 0 {
		return fmt.Errorf("GlobalAlloc failed: %w", err)
	}

	ptr, _, err := procGlobalLock.Call(hMem)
	if ptr == 0 {
		_, _, _ = procGlobalFree.Call(hMem)
		return fmt.Errorf("GlobalLock failed: %w", err)
	}
	dst := unsafe.Slice((*uint16)(unsafe.Pointer(ptr)), len(u16))
	copy(dst, u16)
	_, _, _ = procGlobalUnlock.Call(hMem)

	res, _, err := procSetClipboardData.Call(cfUnicodeText, hMem)
	if res == 0 {
		_, _, _ = procGlobalFree.Call(hMem)
		return fmt.Errorf("SetClipboardData failed: %w", err)
	}
	// Ownership of hMem transfers to the OS once SetClipboardData succeeds.
	return nil
}

func clearClipboard() error {
	if err := openClipboardWithRetry(); err != nil {
		return err
	}
	defer procCloseClipboard.Call()
	_, _, _ = procEmptyClipboard.Call()
	return nil
}

func domModifierToVK(mod string) (uint16, bool) {
	switch strings.ToLower(strings.TrimSpace(mod)) {
	case "control", "ctrl":
		return vkControl, true
	case "shift":
		return vkShift, true
	case "alt":
		return vkMenu, true
	case "meta", "win", "super", "command", "cmd":
		return vkLWin, true
	default:
		return 0, false
	}
}

func domKeyToVK(key string) (uint16, bool) {
	switch strings.ToLower(strings.TrimSpace(key)) {
	case "enter", "return":
		return vkReturn, true
	case "tab":
		return vkTab, true
	case "escape", "esc":
		return vkEscape, true
	case "backspace":
		return vkBack, true
	case "delete", "del":
		return vkDelete, true
	case "space", " ":
		return vkSpace, true
	case "arrowup", "up":
		return vkUp, true
	case "arrowdown", "down":
		return vkDown, true
	case "arrowleft", "left":
		return vkLeft, true
	case "arrowright", "right":
		return vkRight, true
	case "home":
		return vkHome, true
	case "end":
		return vkEnd, true
	case "pageup":
		return vkPrior, true
	case "pagedown":
		return vkNext, true
	case "f1":
		return 0x70, true
	case "f2":
		return 0x71, true
	case "f3":
		return 0x72, true
	case "f4":
		return 0x73, true
	case "f5":
		return 0x74, true
	case "f6":
		return 0x75, true
	case "f7":
		return 0x76, true
	case "f8":
		return 0x77, true
	case "f9":
		return 0x78, true
	case "f10":
		return 0x79, true
	case "f11":
		return 0x7A, true
	case "f12":
		return 0x7B, true
	}

	if len(key) == 1 {
		ch := key[0]
		if ch >= 'a' && ch <= 'z' {
			return uint16(ch - 'a' + 'A'), true
		}
		if (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') {
			return uint16(ch), true
		}
	}
	return 0, false
}
