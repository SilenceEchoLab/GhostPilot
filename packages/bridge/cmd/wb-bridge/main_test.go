package main

import (
	"context"
	"io"
	"testing"
	"time"

	"github.com/workbuddy/wb-bridge/internal/dataplane"
	"github.com/workbuddy/wb-bridge/internal/protocol"
)

func TestDetectMode(t *testing.T) {
	cases := []struct {
		name string
		args []string
		want runMode
	}{
		{"empty slice", nil, modeMCPServer},
		{"no args", []string{"wb-bridge"}, modeMCPServer},
		{"short arg <17 chars (no panic)", []string{"wb-bridge", "--help"}, modeMCPServer},
		{"short unknown arg", []string{"wb-bridge", "-v"}, modeMCPServer},
		{"native-host flag", []string{"wb-bridge", protocol.FlagNativeHost}, modeNativeHost},
		{"chrome-extension origin", []string{"wb-bridge", "chrome-extension://lfpnoblmnfnpjlpddgkddccoepohphge/"}, modeNativeHost},
		{"chrome-extension as 2nd arg", []string{"wb-bridge", "--parent-window=0", "chrome-extension://lfpnoblmnfnpjlpddgkddccoepohphge/"}, modeNativeHost},
		{"handover-complete subcommand", []string{"wb-bridge", "handover-complete", "--port", "8080"}, modeHandoverComplete},
		{"serve subcommand", []string{"wb-bridge", "serve"}, modeHTTPServer},
		{"http flag", []string{"wb-bridge", "--http=127.0.0.1:19222"}, modeHTTPServer},
		{"stdio subcommand", []string{"wb-bridge", "stdio"}, modeMCPServer},
		{"install subcommand", []string{"wb-bridge", "install"}, modeInstall},
		{"uninstall subcommand", []string{"wb-bridge", "uninstall"}, modeUninstall},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := detectMode(tc.args); got != tc.want {
				t.Fatalf("detectMode(%v) = %v, want %v", tc.args, got, tc.want)
			}
		})
	}
}

func TestRunHandoverCompleteAgainstDataPlane(t *testing.T) {
	dp, err := dataplane.New(nil)
	if err != nil {
		t.Fatalf("dataplane.New: %v", err)
	}
	defer dp.Shutdown(context.Background())

	dp.RegisterHandover("ho-cli-1")
	waitCh := make(chan protocol.HandoverCompleteRequest, 1)
	go func() {
		req, werr := dp.WaitHandover(context.Background(), "ho-cli-1")
		if werr == nil {
			waitCh <- req
		}
	}()

	err = runHandoverComplete([]string{
		"--port", itoa(dp.Port()),
		"--token", dp.Token(),
		"--handover-id", "ho-cli-1",
		"--note", "user finished login",
		"--resumed=true",
	}, io.Discard)
	if err != nil {
		t.Fatalf("runHandoverComplete: %v", err)
	}

	select {
	case req := <-waitCh:
		if req.HandoverID != "ho-cli-1" || !req.Resumed || req.Note != "user finished login" {
			t.Fatalf("unexpected handover completion: %+v", req)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for WaitHandover")
	}

	// Missing required flags -> error
	if err := runHandoverComplete([]string{"--port", "1234"}, io.Discard); err == nil {
		t.Fatal("expected error when token/handover-id missing")
	}
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var buf [20]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	return string(buf[i:])
}
