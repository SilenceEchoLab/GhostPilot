package native

import (
	"context"
	"net"
	"os"
	"strings"

	"github.com/workbuddy/wb-bridge/internal/protocol"
)

// IPCListener accepts local IPC connections between MCP Server mode and Native Host Relay mode.
type IPCListener interface {
	Accept() (net.Conn, error)
	Close() error
	Addr() string
}

type pipeAddr string

func (a pipeAddr) Network() string { return "pipe" }
func (a pipeAddr) String() string  { return string(a) }

// ResolveIPCPath returns the local IPC endpoint path from WB_BRIDGE_IPC if set,
// otherwise the platform default (Named Pipe on Windows, UDS in TempDir on POSIX).
func ResolveIPCPath() string {
	if v := strings.TrimSpace(os.Getenv(protocol.IPCEnvVar)); v != "" {
		return v
	}
	return defaultIPCPath()
}

// ListenIPC creates a local IPC listener at ipcPath (resolving defaults if empty).
func ListenIPC(ipcPath string) (IPCListener, error) {
	if ipcPath == "" {
		ipcPath = ResolveIPCPath()
	}
	return listenIPC(ipcPath)
}

// DialIPC connects to the local IPC listener at ipcPath (resolving defaults if empty).
func DialIPC(ctx context.Context, ipcPath string) (net.Conn, error) {
	if ipcPath == "" {
		ipcPath = ResolveIPCPath()
	}
	return dialIPC(ctx, ipcPath)
}
