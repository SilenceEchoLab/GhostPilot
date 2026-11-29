//go:build windows

package osinput

import (
	"context"
	"fmt"
	"math"
	"math/rand"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

const (
	// Win32 DPI awareness
	dpiAwarenessContextPerMonitorAwareV2 = ^uintptr(3) // (DPI_AWARENESS_CONTEXT)-4
	monitorDefaultToNearest              = 2
	mdtEffectiveDPI                      = 0

	// Win32 GetSystemMetrics indices for virtual desktop
	smXVirtualScreen  = 76
	smYVirtualScreen  = 77
	smCXVirtualScreen = 78
	smCYVirtualScreen = 79

	// Win32 SendInput constants
	inputMouseType    = 0
	inputKeyboardType = 1

	mouseEventFMove        = 0x0001
	mouseEventFLeftDown    = 0x0002
	mouseEventFLeftUp      = 0x0004
	mouseEventFRightDown   = 0x0008
	mouseEventFRightUp     = 0x0010
	mouseEventFMiddleDown  = 0x0020
	mouseEventFMiddleUp    = 0x0040
	mouseEventFWheel       = 0x0800
	mouseEventFHWheel      = 0x01000
	mouseEventFVirtualDesk = 0x4000
	mouseEventFAbsolute    = 0x8000

	wheelDelta = 120
)

var (
	user32DLL   = syscall.NewLazyDLL("user32.dll")
	shcoreDLL   = syscall.NewLazyDLL("shcore.dll")
	kernel32DLL = syscall.NewLazyDLL("kernel32.dll")

	procSetProcessDpiAwarenessContext = user32DLL.NewProc("SetProcessDpiAwarenessContext")
	procMonitorFromPoint              = user32DLL.NewProc("MonitorFromPoint")
	procGetSystemMetrics              = user32DLL.NewProc("GetSystemMetrics")
	procGetCursorPos                  = user32DLL.NewProc("GetCursorPos")
	procSendInput                     = user32DLL.NewProc("SendInput")
	procVkKeyScanW                    = user32DLL.NewProc("VkKeyScanW")
	procOpenClipboard                 = user32DLL.NewProc("OpenClipboard")
	procCloseClipboard                = user32DLL.NewProc("CloseClipboard")
	procEmptyClipboard                = user32DLL.NewProc("EmptyClipboard")
	procGetClipboardData              = user32DLL.NewProc("GetClipboardData")
	procSetClipboardData              = user32DLL.NewProc("SetClipboardData")

	procGetDpiForMonitor = shcoreDLL.NewProc("GetDpiForMonitor")

	procGlobalAlloc  = kernel32DLL.NewProc("GlobalAlloc")
	procGlobalFree   = kernel32DLL.NewProc("GlobalFree")
	procGlobalLock   = kernel32DLL.NewProc("GlobalLock")
	procGlobalUnlock = kernel32DLL.NewProc("GlobalUnlock")
	procGlobalSize   = kernel32DLL.NewProc("GlobalSize")

	dpiInitOnce sync.Once
)

type winPoint struct {
	X int32
	Y int32
}

type mouseInput struct {
	dx          int32
	dy          int32
	mouseData   uint32
	dwFlags     uint32
	time        uint32
	dwExtraInfo uintptr
}

type inputMouse struct {
	typ uint32
	mi  mouseInput
}

type keybdInput struct {
	wVk         uint16
	wScan       uint16
	dwFlags     uint32
	time        uint32
	dwExtraInfo uintptr
}

type inputKeyboard struct {
	typ uint32
	ki  keybdInput
	pad [8]byte
}

// WindowsEngine implements Engine using pure Go Win32 syscalls (CGO_ENABLED=0).
type WindowsEngine struct {
	mu  sync.Mutex
	rng *rand.Rand
}

// New creates the platform OS-level input engine and initializes Per-Monitor V2 DPI awareness.
func New() Engine {
	dpiInitOnce.Do(func() {
		if procSetProcessDpiAwarenessContext.Find() == nil {
			_, _, _ = procSetProcessDpiAwarenessContext.Call(dpiAwarenessContextPerMonitorAwareV2)
		}
	})
	return &WindowsEngine{
		rng: rand.New(rand.NewSource(time.Now().UnixNano())),
	}
}

// CurrentCursorPos returns the current physical cursor position in screen pixels.
func (e *WindowsEngine) CurrentCursorPos() (int, int, error) {
	var pt winPoint
	r, _, err := procGetCursorPos.Call(uintptr(unsafe.Pointer(&pt)))
	if r == 0 {
		return 0, 0, fmt.Errorf("GetCursorPos failed: %w", err)
	}
	return int(pt.X), int(pt.Y), nil
}

// ViewportToPhysical converts a CSS viewport point (vpX, vpY) to physical
// screen pixels using MonitorFromPoint + GetDpiForMonitor multi-DPI scaling.
func (e *WindowsEngine) ViewportToPhysical(metrics ScreenMetrics, vpX, vpY float64) (int, int, error) {
	logX, logY := ViewportToLogicalScreen(metrics, vpX, vpY)

	dpr := metrics.DevicePixelRatio
	if dpr <= 0 {
		dpr = 1.0
	}

	// Estimate physical point using Chrome's reported DPR to locate the target monitor.
	estX := int32(math.Round(logX * dpr))
	estY := int32(math.Round(logY * dpr))

	scaleX := dpr
	scaleY := dpr
	if monDpiX, monDpiY, ok := getMonitorDPI(estX, estY); ok && monDpiX > 0 && monDpiY > 0 {
		scaleX = float64(monDpiX) / 96.0
		scaleY = float64(monDpiY) / 96.0
	}

	physX := int(math.Round(logX * scaleX))
	physY := int(math.Round(logY * scaleY))
	return physX, physY, nil
}

// Move smoothly moves the OS cursor to physical pixel (x, y) along a humanized
// cubic Bezier trajectory.
func (e *WindowsEngine) Move(ctx context.Context, x, y int) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.moveLocked(ctx, x, y)
}

func (e *WindowsEngine) moveLocked(ctx context.Context, x, y int) error {
	curX, curY, err := e.CurrentCursorPos()
	if err != nil {
		// Fall back to direct jump if GetCursorPos fails.
		return sendMouseMoveAbs(x, y)
	}

	path := GenerateBezierPath(
		Point{X: float64(curX), Y: float64(curY)},
		Point{X: float64(x), Y: float64(y)},
		e.rng,
	)
	for _, step := range path {
		if err := sendMouseMoveAbs(step.X, step.Y); err != nil {
			return err
		}
		if err := sleepCtx(ctx, step.Delay); err != nil {
			return err
		}
	}
	return nil
}

// MoveAndClick moves to physical pixel (x, y) along a Bezier trajectory and
// performs a humanized click with 45–120ms button hold duration.
func (e *WindowsEngine) MoveAndClick(ctx context.Context, x, y int, button MouseButton) error {
	e.mu.Lock()
	defer e.mu.Unlock()

	if err := e.moveLocked(ctx, x, y); err != nil {
		return err
	}
	// Brief natural pre-click settle pause (15..45ms).
	if err := sleepCtx(ctx, time.Duration(15+e.rng.Intn(31))*time.Millisecond); err != nil {
		return err
	}

	downFlag, upFlag := mouseButtonFlags(button)
	if err := sendMouseFlags(downFlag, 0); err != nil {
		return err
	}
	if err := sleepCtx(ctx, ClickPressDuration(e.rng)); err != nil {
		_ = sendMouseFlags(upFlag, 0)
		return err
	}
	return sendMouseFlags(upFlag, 0)
}

// Drag moves to (fromX, fromY), presses left mouse button, drags along a
// humanized Bezier path to (toX, toY), and releases.
func (e *WindowsEngine) Drag(ctx context.Context, fromX, fromY, toX, toY int) error {
	e.mu.Lock()
	defer e.mu.Unlock()

	if err := e.moveLocked(ctx, fromX, fromY); err != nil {
		return err
	}
	if err := sleepCtx(ctx, time.Duration(25+e.rng.Intn(35))*time.Millisecond); err != nil {
		return err
	}
	if err := sendMouseFlags(mouseEventFLeftDown, 0); err != nil {
		return err
	}
	if err := sleepCtx(ctx, time.Duration(40+e.rng.Intn(50))*time.Millisecond); err != nil {
		_ = sendMouseFlags(mouseEventFLeftUp, 0)
		return err
	}
	if err := e.moveLocked(ctx, toX, toY); err != nil {
		_ = sendMouseFlags(mouseEventFLeftUp, 0)
		return err
	}
	if err := sleepCtx(ctx, time.Duration(30+e.rng.Intn(40))*time.Millisecond); err != nil {
		_ = sendMouseFlags(mouseEventFLeftUp, 0)
		return err
	}
	return sendMouseFlags(mouseEventFLeftUp, 0)
}

// Scroll moves to physical pixel (x, y) and performs inertial multi-step
// mouseWheel scrolling. DOM convention: positive deltaY scrolls DOWN.
func (e *WindowsEngine) Scroll(ctx context.Context, x, y int, deltaX, deltaY float64) error {
	e.mu.Lock()
	defer e.mu.Unlock()

	if err := e.moveLocked(ctx, x, y); err != nil {
		return err
	}

	// Vertical scroll: Win32 positive WHEEL_DELTA scrolls UP, DOM positive deltaY scrolls DOWN.
	if math.Abs(deltaY) >= 1.0 {
		steps := GenerateScrollSteps(-deltaY, e.rng)
		for _, st := range steps {
			// Scale ~100px per standard wheel notch (WHEEL_DELTA = 120).
			wDelta := int32(math.Round(float64(st.Delta) * float64(wheelDelta) / 100.0))
			if wDelta == 0 {
				if st.Delta > 0 {
					wDelta = 1
				} else {
					wDelta = -1
				}
			}
			if err := sendMouseFlags(mouseEventFWheel, uint32(wDelta)); err != nil {
				return err
			}
			if err := sleepCtx(ctx, st.Delay); err != nil {
				return err
			}
		}
	}

	// Horizontal scroll: positive deltaX scrolls right (matches Win32 MOUSEEVENTF_HWHEEL).
	if math.Abs(deltaX) >= 1.0 {
		steps := GenerateScrollSteps(deltaX, e.rng)
		for _, st := range steps {
			wDelta := int32(math.Round(float64(st.Delta) * float64(wheelDelta) / 100.0))
			if wDelta == 0 {
				if st.Delta > 0 {
					wDelta = 1
				} else {
					wDelta = -1
				}
			}
			if err := sendMouseFlags(mouseEventFHWheel, uint32(wDelta)); err != nil {
				return err
			}
			if err := sleepCtx(ctx, st.Delay); err != nil {
				return err
			}
		}
	}
	return nil
}

func getMonitorDPI(physX, physY int32) (uint32, uint32, bool) {
	if procMonitorFromPoint.Find() != nil || procGetDpiForMonitor.Find() != nil {
		return 0, 0, false
	}
	// On 64-bit Windows, POINT (8 bytes) is passed packed into one uintptr: low 32 = x, high 32 = y.
	packedPt := uintptr(uint32(physX)) | (uintptr(uint32(physY)) << 32)
	hMon, _, _ := procMonitorFromPoint.Call(packedPt, monitorDefaultToNearest)
	if hMon == 0 {
		return 0, 0, false
	}
	var dpiX, dpiY uint32
	hr, _, _ := procGetDpiForMonitor.Call(
		hMon,
		mdtEffectiveDPI,
		uintptr(unsafe.Pointer(&dpiX)),
		uintptr(unsafe.Pointer(&dpiY)),
	)
	if hr != 0 {
		return 0, 0, false
	}
	return dpiX, dpiY, true
}

func getVirtualScreenBounds() (vx, vy, vw, vh int) {
	vxRaw, _, _ := procGetSystemMetrics.Call(smXVirtualScreen)
	vyRaw, _, _ := procGetSystemMetrics.Call(smYVirtualScreen)
	vwRaw, _, _ := procGetSystemMetrics.Call(smCXVirtualScreen)
	vhRaw, _, _ := procGetSystemMetrics.Call(smCYVirtualScreen)
	return int(int32(vxRaw)), int(int32(vyRaw)), int(int32(vwRaw)), int(int32(vhRaw))
}

func sendMouseMoveAbs(physX, physY int) error {
	vx, vy, vw, vh := getVirtualScreenBounds()
	nx, ny := NormalizeVirtualDesktop(physX, physY, vx, vy, vw, vh)

	in := inputMouse{
		typ: inputMouseType,
		mi: mouseInput{
			dx:      nx,
			dy:      ny,
			dwFlags: mouseEventFMove | mouseEventFAbsolute | mouseEventFVirtualDesk,
		},
	}
	return sendInputs(unsafe.Pointer(&in), 1, unsafe.Sizeof(in))
}

func sendMouseFlags(flags uint32, mouseData uint32) error {
	in := inputMouse{
		typ: inputMouseType,
		mi: mouseInput{
			mouseData: mouseData,
			dwFlags:   flags,
		},
	}
	return sendInputs(unsafe.Pointer(&in), 1, unsafe.Sizeof(in))
}

func sendInputs(ptr unsafe.Pointer, count uintptr, size uintptr) error {
	r, _, err := procSendInput.Call(count, uintptr(ptr), size)
	if r != count {
		return fmt.Errorf("SendInput sent %d/%d events: %w", r, count, err)
	}
	return nil
}

func mouseButtonFlags(b MouseButton) (down, up uint32) {
	switch b {
	case MouseRight:
		return mouseEventFRightDown, mouseEventFRightUp
	case MouseMiddle:
		return mouseEventFMiddleDown, mouseEventFMiddleUp
	default:
		return mouseEventFLeftDown, mouseEventFLeftUp
	}
}

func sleepCtx(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return nil
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}
