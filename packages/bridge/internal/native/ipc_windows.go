//go:build windows

package native

import (
	"context"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"github.com/workbuddy/wb-bridge/internal/protocol"
)

const (
	pipeAccessDuplex       = 0x00000003
	pipeTypeByte           = 0x00000000
	pipeReadModeByte       = 0x00000000
	pipeWait               = 0x00000000
	pipeUnlimitedInstances = 255
	pipeBufSize            = 65536

	errorPipeConnected    syscall.Errno = 535
	errorPipeBusy         syscall.Errno = 231
	errorOperationAborted syscall.Errno = 995
	errorBrokenPipe       syscall.Errno = 109
	errorHandleEOF        syscall.Errno = 38

	waitObject0 = 0x00000000
	waitFailed  = 0xFFFFFFFF
)

var (
	kernel32DLL              = syscall.NewLazyDLL("kernel32.dll")
	procCreateNamedPipeW     = kernel32DLL.NewProc("CreateNamedPipeW")
	procConnectNamedPipe     = kernel32DLL.NewProc("ConnectNamedPipe")
	procGetOverlappedResult  = kernel32DLL.NewProc("GetOverlappedResult")
	procCreateEventW         = kernel32DLL.NewProc("CreateEventW")
	procSetEvent             = kernel32DLL.NewProc("SetEvent")
	procWaitForMultipleObjs  = kernel32DLL.NewProc("WaitForMultipleObjects")
	procWaitNamedPipeW       = kernel32DLL.NewProc("WaitNamedPipeW")
)

func defaultIPCPath() string {
	return protocol.DefaultWindowsIPCPipe
}

func isNamedPipePath(p string) bool {
	return strings.HasPrefix(strings.ToLower(p), `\\.\pipe\`)
}

type pipeConn struct {
	h          syscall.Handle
	addr       pipeAddr
	closeEvent syscall.Handle
	closed     atomic.Bool
	closeOnce  sync.Once
	rw         sync.RWMutex
}

func newPipeConn(h syscall.Handle, ipcPath string) (*pipeConn, error) {
	closeEvent, err := createEvent(true, false)
	if err != nil {
		_ = syscall.CloseHandle(h)
		return nil, fmt.Errorf("CreateEventW pipeConn: %w", err)
	}
	return &pipeConn{
		h:          h,
		addr:       pipeAddr(ipcPath),
		closeEvent: closeEvent,
	}, nil
}

func (c *pipeConn) LocalAddr() net.Addr  { return c.addr }
func (c *pipeConn) RemoteAddr() net.Addr { return c.addr }

func (c *pipeConn) SetDeadline(t time.Time) error      { return os.ErrNoDeadline }
func (c *pipeConn) SetReadDeadline(t time.Time) error  { return os.ErrNoDeadline }
func (c *pipeConn) SetWriteDeadline(t time.Time) error { return os.ErrNoDeadline }

func (c *pipeConn) Read(b []byte) (int, error) {
	if len(b) == 0 {
		return 0, nil
	}
	c.rw.RLock()
	defer c.rw.RUnlock()
	if c.closed.Load() {
		return 0, net.ErrClosed
	}

	ev, err := createEvent(true, false)
	if err != nil {
		return 0, err
	}
	defer func() {
		_ = syscall.CloseHandle(ev)
	}()

	ov := &syscall.Overlapped{HEvent: ev}
	var done uint32
	err = syscall.ReadFile(c.h, b, &done, ov)
	if err == nil {
		return int(done), nil
	}
	if err == errorBrokenPipe || err == errorHandleEOF {
		return 0, io.EOF
	}
	if err != syscall.ERROR_IO_PENDING {
		if c.closed.Load() || err == errorOperationAborted {
			return 0, net.ErrClosed
		}
		return 0, err
	}

	handles := [2]syscall.Handle{ev, c.closeEvent}
	waitRet, _, waitErr := procWaitForMultipleObjs.Call(
		2,
		uintptr(unsafe.Pointer(&handles[0])),
		0,
		syscall.INFINITE,
	)
	switch waitRet {
	case waitObject0:
		if gerr := getOverlappedResult(c.h, ov, &done, false); gerr != nil {
			if gerr == errorBrokenPipe || gerr == errorHandleEOF {
				return 0, io.EOF
			}
			if c.closed.Load() || gerr == errorOperationAborted {
				return 0, net.ErrClosed
			}
			return 0, gerr
		}
		return int(done), nil
	case waitObject0 + 1:
		_ = syscall.CancelIoEx(c.h, ov)
		var tmp uint32
		_ = getOverlappedResult(c.h, ov, &tmp, true)
		return 0, net.ErrClosed
	default:
		_ = syscall.CancelIoEx(c.h, ov)
		var tmp uint32
		_ = getOverlappedResult(c.h, ov, &tmp, true)
		if waitRet == waitFailed {
			return 0, waitErr
		}
		return 0, fmt.Errorf("pipe Read WaitForMultipleObjects returned %d", waitRet)
	}
}

func (c *pipeConn) Write(b []byte) (int, error) {
	if len(b) == 0 {
		return 0, nil
	}
	c.rw.RLock()
	defer c.rw.RUnlock()
	if c.closed.Load() {
		return 0, net.ErrClosed
	}

	ev, err := createEvent(true, false)
	if err != nil {
		return 0, err
	}
	defer func() {
		_ = syscall.CloseHandle(ev)
	}()

	ov := &syscall.Overlapped{HEvent: ev}
	var done uint32
	err = syscall.WriteFile(c.h, b, &done, ov)
	if err == nil {
		return int(done), nil
	}
	if err != syscall.ERROR_IO_PENDING {
		if c.closed.Load() || err == errorOperationAborted {
			return 0, net.ErrClosed
		}
		return 0, err
	}

	handles := [2]syscall.Handle{ev, c.closeEvent}
	waitRet, _, waitErr := procWaitForMultipleObjs.Call(
		2,
		uintptr(unsafe.Pointer(&handles[0])),
		0,
		syscall.INFINITE,
	)
	switch waitRet {
	case waitObject0:
		if gerr := getOverlappedResult(c.h, ov, &done, false); gerr != nil {
			if c.closed.Load() || gerr == errorOperationAborted {
				return 0, net.ErrClosed
			}
			return 0, gerr
		}
		return int(done), nil
	case waitObject0 + 1:
		_ = syscall.CancelIoEx(c.h, ov)
		var tmp uint32
		_ = getOverlappedResult(c.h, ov, &tmp, true)
		return 0, net.ErrClosed
	default:
		_ = syscall.CancelIoEx(c.h, ov)
		var tmp uint32
		_ = getOverlappedResult(c.h, ov, &tmp, true)
		if waitRet == waitFailed {
			return 0, waitErr
		}
		return 0, fmt.Errorf("pipe Write WaitForMultipleObjects returned %d", waitRet)
	}
}

func (c *pipeConn) Close() error {
	c.closeOnce.Do(func() {
		c.closed.Store(true)
		_ = setEvent(c.closeEvent)
		_ = syscall.CancelIoEx(c.h, nil)

		c.rw.Lock()
		if c.h != 0 {
			_ = syscall.CloseHandle(c.h)
			c.h = 0
		}
		if c.closeEvent != 0 {
			_ = syscall.CloseHandle(c.closeEvent)
			c.closeEvent = 0
		}
		c.rw.Unlock()
	})
	return nil
}

type unixNetListener struct {
	net.Listener
	path      string
	closeOnce sync.Once
}

func (l *unixNetListener) Addr() string { return l.path }

func (l *unixNetListener) Close() error {
	var err error
	l.closeOnce.Do(func() {
		err = l.Listener.Close()
		_ = os.Remove(l.path)
	})
	return err
}

func listenIPC(ipcPath string) (IPCListener, error) {
	if !isNamedPipePath(ipcPath) {
		if err := os.MkdirAll(filepath.Dir(ipcPath), 0o755); err != nil {
			return nil, fmt.Errorf("ipc mkdir: %w", err)
		}
		if err := os.Remove(ipcPath); err != nil && !os.IsNotExist(err) {
			return nil, fmt.Errorf("ipc remove stale socket: %w", err)
		}
		ln, err := net.Listen("unix", ipcPath)
		if err != nil {
			return nil, err
		}
		return &unixNetListener{Listener: ln, path: ipcPath}, nil
	}
	return listenNamedPipe(ipcPath)
}

func dialIPC(ctx context.Context, ipcPath string) (net.Conn, error) {
	if !isNamedPipePath(ipcPath) {
		return (&net.Dialer{}).DialContext(ctx, "unix", ipcPath)
	}
	return dialNamedPipe(ctx, ipcPath)
}

type pipeListener struct {
	path       string
	utf16Path  *uint16
	closeEvent syscall.Handle
	acceptMu   sync.Mutex
	stateMu    sync.Mutex
	nextHandle syscall.Handle
	closed     bool
	closeOnce  sync.Once
}

func listenNamedPipe(ipcPath string) (*pipeListener, error) {
	utf16Path, err := syscall.UTF16PtrFromString(ipcPath)
	if err != nil {
		return nil, fmt.Errorf("named pipe path: %w", err)
	}

	h, err := createPipeInstance(utf16Path)
	if err != nil {
		return nil, fmt.Errorf("CreateNamedPipeW(%s): %w", ipcPath, err)
	}

	closeEvent, err := createEvent(true, false)
	if err != nil {
		_ = syscall.CloseHandle(h)
		return nil, fmt.Errorf("CreateEventW: %w", err)
	}

	return &pipeListener{
		path:       ipcPath,
		utf16Path:  utf16Path,
		closeEvent: closeEvent,
		nextHandle: h,
	}, nil
}

func (l *pipeListener) Addr() string { return l.path }

func (l *pipeListener) Accept() (net.Conn, error) {
	l.acceptMu.Lock()
	defer l.acceptMu.Unlock()

	l.stateMu.Lock()
	if l.closed {
		l.stateMu.Unlock()
		return nil, net.ErrClosed
	}
	h := l.nextHandle
	l.nextHandle = 0
	l.stateMu.Unlock()

	var err error
	if h == 0 {
		h, err = createPipeInstance(l.utf16Path)
		if err != nil {
			if l.isClosed() {
				return nil, net.ErrClosed
			}
			return nil, fmt.Errorf("CreateNamedPipeW(%s): %w", l.path, err)
		}
	}

	if err := l.waitForConnect(h); err != nil {
		_ = syscall.CloseHandle(h)
		return nil, err
	}

	// Pre-create next listening instance before returning so sequential or
	// reconnecting clients never see ERROR_FILE_NOT_FOUND between Accept calls.
	l.stateMu.Lock()
	if l.closed {
		l.stateMu.Unlock()
		_ = syscall.CloseHandle(h)
		return nil, net.ErrClosed
	}
	if l.nextHandle == 0 {
		if nextH, createErr := createPipeInstance(l.utf16Path); createErr == nil {
			l.nextHandle = nextH
		}
	}
	l.stateMu.Unlock()

	return newPipeConn(h, l.path)
}

func (l *pipeListener) waitForConnect(h syscall.Handle) error {
	connectEvent, err := createEvent(true, false)
	if err != nil {
		return fmt.Errorf("CreateEventW connect: %w", err)
	}
	defer func() {
		_ = syscall.CloseHandle(connectEvent)
	}()

	ov := &syscall.Overlapped{HEvent: connectEvent}
	r1, _, callErr := procConnectNamedPipe.Call(uintptr(h), uintptr(unsafe.Pointer(ov)))
	if r1 != 0 {
		return nil
	}

	switch callErr {
	case errorPipeConnected:
		return nil
	case syscall.ERROR_IO_PENDING:
		handles := [2]syscall.Handle{connectEvent, l.closeEvent}
		waitRet, _, waitErr := procWaitForMultipleObjs.Call(
			2,
			uintptr(unsafe.Pointer(&handles[0])),
			0, // bWaitAll = FALSE
			syscall.INFINITE,
		)
		switch waitRet {
		case waitObject0:
			var transferred uint32
			if err := getOverlappedResult(h, ov, &transferred, false); err != nil {
				if err == errorOperationAborted || l.isClosed() {
					return net.ErrClosed
				}
				return fmt.Errorf("GetOverlappedResult(ConnectNamedPipe): %w", err)
			}
			return nil
		case waitObject0 + 1:
			_ = syscall.CancelIoEx(h, ov)
			var transferred uint32
			_ = getOverlappedResult(h, ov, &transferred, true)
			return net.ErrClosed
		default:
			_ = syscall.CancelIoEx(h, ov)
			var transferred uint32
			_ = getOverlappedResult(h, ov, &transferred, true)
			if waitRet == waitFailed {
				return fmt.Errorf("WaitForMultipleObjects: %w", waitErr)
			}
			return fmt.Errorf("WaitForMultipleObjects returned %d", waitRet)
		}
	default:
		if callErr == errorOperationAborted || l.isClosed() {
			return net.ErrClosed
		}
		return fmt.Errorf("ConnectNamedPipe: %w", callErr)
	}
}

func (l *pipeListener) isClosed() bool {
	l.stateMu.Lock()
	defer l.stateMu.Unlock()
	return l.closed
}

func (l *pipeListener) Close() error {
	l.closeOnce.Do(func() {
		l.stateMu.Lock()
		l.closed = true
		parked := l.nextHandle
		l.nextHandle = 0
		l.stateMu.Unlock()

		_ = setEvent(l.closeEvent)
		if parked != 0 {
			_ = syscall.CloseHandle(parked)
		}

		// Wait for any in-flight Accept to exit WaitForMultipleObjects before closing closeEvent.
		l.acceptMu.Lock()
		if l.closeEvent != 0 {
			_ = syscall.CloseHandle(l.closeEvent)
			l.closeEvent = 0
		}
		l.acceptMu.Unlock()
	})
	return nil
}

func dialNamedPipe(ctx context.Context, ipcPath string) (net.Conn, error) {
	utf16Path, err := syscall.UTF16PtrFromString(ipcPath)
	if err != nil {
		return nil, fmt.Errorf("named pipe path: %w", err)
	}

	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		h, err := syscall.CreateFile(
			utf16Path,
			syscall.GENERIC_READ|syscall.GENERIC_WRITE,
			0,
			nil,
			syscall.OPEN_EXISTING,
			syscall.FILE_FLAG_OVERLAPPED,
			0,
		)
		if err == nil {
			return newPipeConn(h, ipcPath)
		}
		if err == errorPipeBusy {
			_ = waitNamedPipe(utf16Path, 100)
			continue
		}
		return nil, fmt.Errorf("CreateFile(%s): %w", ipcPath, err)
	}
}

func createPipeInstance(utf16Path *uint16) (syscall.Handle, error) {
	h, _, err := procCreateNamedPipeW.Call(
		uintptr(unsafe.Pointer(utf16Path)),
		uintptr(pipeAccessDuplex|syscall.FILE_FLAG_OVERLAPPED),
		uintptr(pipeTypeByte|pipeReadModeByte|pipeWait),
		uintptr(pipeUnlimitedInstances),
		uintptr(pipeBufSize),
		uintptr(pipeBufSize),
		0,
		0,
	)
	if syscall.Handle(h) == syscall.InvalidHandle {
		return 0, err
	}
	return syscall.Handle(h), nil
}

func createEvent(manualReset, initialState bool) (syscall.Handle, error) {
	var mr, is uintptr
	if manualReset {
		mr = 1
	}
	if initialState {
		is = 1
	}
	h, _, err := procCreateEventW.Call(0, mr, is, 0)
	if h == 0 {
		return 0, err
	}
	return syscall.Handle(h), nil
}

func setEvent(h syscall.Handle) error {
	if h == 0 {
		return nil
	}
	r1, _, err := procSetEvent.Call(uintptr(h))
	if r1 == 0 {
		return err
	}
	return nil
}

func getOverlappedResult(h syscall.Handle, ov *syscall.Overlapped, transferred *uint32, wait bool) error {
	var w uintptr
	if wait {
		w = 1
	}
	r1, _, err := procGetOverlappedResult.Call(
		uintptr(h),
		uintptr(unsafe.Pointer(ov)),
		uintptr(unsafe.Pointer(transferred)),
		w,
	)
	if r1 == 0 {
		return err
	}
	return nil
}

func waitNamedPipe(utf16Path *uint16, timeoutMs uint32) error {
	r1, _, err := procWaitNamedPipeW.Call(uintptr(unsafe.Pointer(utf16Path)), uintptr(timeoutMs))
	if r1 == 0 {
		return err
	}
	return nil
}
