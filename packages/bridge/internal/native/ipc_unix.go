//go:build !windows

package native

import (
	"context"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"sync"

	"github.com/workbuddy/wb-bridge/internal/protocol"
)

func defaultIPCPath() string {
	return filepath.Join(os.TempDir(), protocol.DefaultPOSIXIPCSocketName)
}

type unixListener struct {
	net.Listener
	path      string
	closeOnce sync.Once
}

func (l *unixListener) Addr() string { return l.path }

func (l *unixListener) Close() error {
	var err error
	l.closeOnce.Do(func() {
		err = l.Listener.Close()
		_ = os.Remove(l.path)
	})
	return err
}

func listenIPC(ipcPath string) (IPCListener, error) {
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
	return &unixListener{Listener: ln, path: ipcPath}, nil
}

func dialIPC(ctx context.Context, ipcPath string) (net.Conn, error) {
	return (&net.Dialer{}).DialContext(ctx, "unix", ipcPath)
}
