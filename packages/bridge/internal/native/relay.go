package native

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"sync"
	"time"

	"github.com/workbuddy/wb-bridge/internal/protocol"
)

const (
	relayDialTimeout = 1 * time.Second
	relayDialBackoff = 50 * time.Millisecond
)

// RunRelay connects to the primary MCP server's local IPC endpoint and relays
// 4-byte LE frames bidirectionally between (in, out) and the IPC connection.
//
// When the IPC peer closes the connection (e.g. after sending detach_all on MCP
// shutdown), Pump B drains all pending frames to out, observes io.EOF, and
// RunRelay returns immediately without waiting on a blocked in.Read.
func RunRelay(ctx context.Context, in io.Reader, out io.Writer, ipcPath string) error {
	if ipcPath == "" {
		ipcPath = ResolveIPCPath()
	}

	conn, err := dialRelayWithRetry(ctx, ipcPath, relayDialTimeout)
	if err != nil {
		return err
	}
	defer conn.Close()

	relayCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	var outMu sync.Mutex

	// Pump A: Chrome / stdin -> IPC conn.
	// Not waited on at exit because os.Stdin.Read on Chrome pipe cannot be
	// interrupted portably when the MCP server closes IPC first.
	go func() {
		defer cancel()
		for {
			frame, rerr := ReadFrame(in, MaxNativeExtToHostBytes)
			if rerr != nil {
				_ = conn.Close()
				return
			}
			if werr := WriteFrame(conn, frame, MaxNativeExtToHostBytes); werr != nil {
				_ = conn.Close()
				return
			}
		}
	}()

	// Pump B: IPC conn -> Chrome / stdout.
	pumpBErr := make(chan error, 1)
	go func() {
		defer cancel()
		for {
			frame, rerr := ReadFrame(conn, protocol.MaxNativeHostToExtBytes)
			if rerr != nil {
				pumpBErr <- rerr
				return
			}
			outMu.Lock()
			werr := WriteFrame(out, frame, protocol.MaxNativeHostToExtBytes)
			outMu.Unlock()
			if werr != nil {
				pumpBErr <- werr
				return
			}
		}
	}()

	// Close conn if ctx is canceled or Pump A finishes.
	go func() {
		<-relayCtx.Done()
		_ = conn.Close()
	}()

	err = <-pumpBErr
	if err == nil || errors.Is(err, io.EOF) || errors.Is(err, net.ErrClosed) {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return nil
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return fmt.Errorf("native relay: %w", err)
}

func dialRelayWithRetry(ctx context.Context, ipcPath string, window time.Duration) (net.Conn, error) {
	deadline := time.Now().Add(window)
	var lastErr error

	for {
		conn, err := DialIPC(ctx, ipcPath)
		if err == nil {
			return conn, nil
		}
		lastErr = err

		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if time.Now().After(deadline) {
			return nil, fmt.Errorf("native relay dial %s: %w", ipcPath, lastErr)
		}

		timer := time.NewTimer(relayDialBackoff)
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil, ctx.Err()
		case <-timer.C:
		}
	}
}
