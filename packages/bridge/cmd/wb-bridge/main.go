// wb-bridge main entry point.
// Supports turnkey standalone HTTP/SSE MCP Server mode (double-click or `serve`),
// MCP stdio server mode (piped by Agent Harness or `stdio`), Chrome Native Messaging
// relay mode (`--native-host` / `chrome-extension://...`), self-registration
// (`install` / `uninstall`), and `handover-complete` CLI helper.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/workbuddy/wb-bridge/internal/dataplane"
	"github.com/workbuddy/wb-bridge/internal/installer"
	"github.com/workbuddy/wb-bridge/internal/mcp"
	"github.com/workbuddy/wb-bridge/internal/native"
	"github.com/workbuddy/wb-bridge/internal/protocol"
	"github.com/workbuddy/wb-bridge/internal/tools"
)

type runMode int

const (
	modeMCPServer runMode = iota
	modeHTTPServer
	modeNativeHost
	modeHandoverComplete
	modeInstall
	modeUninstall
)

func detectMode(args []string) runMode {
	if len(args) > 1 {
		switch args[1] {
		case "handover-complete":
			return modeHandoverComplete
		case "serve", "http":
			return modeHTTPServer
		case "stdio":
			return modeMCPServer
		case "install":
			return modeInstall
		case "uninstall":
			return modeUninstall
		}
		for _, arg := range args[1:] {
			if arg == protocol.FlagNativeHost || strings.HasPrefix(arg, protocol.ChromeExtensionArgPrefix) {
				return modeNativeHost
			}
			if arg == "--http" || strings.HasPrefix(arg, "--http=") {
				return modeHTTPServer
			}
		}
	}
	return modeMCPServer
}

func isInteractiveTerminal(f *os.File) bool {
	if f == nil {
		return false
	}
	fi, err := f.Stat()
	if err != nil {
		return false
	}
	return (fi.Mode() & os.ModeCharDevice) != 0
}

func main() {
	logger := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))

	mode := detectMode(os.Args)
	// When launched directly by a user (double-click or interactive terminal with no args),
	// start the turnkey HTTP/SSE MCP Server with automatic Native Messaging Host registration.
	if mode == modeMCPServer && len(os.Args) <= 1 && isInteractiveTerminal(os.Stdin) {
		mode = modeHTTPServer
	}

	switch mode {
	case modeHandoverComplete:
		if err := runHandoverComplete(os.Args[2:], os.Stderr); err != nil {
			logger.Error("handover-complete failed", "err", err)
			os.Exit(1)
		}
	case modeInstall:
		os.Exit(runInstall(os.Args[2:], logger))
	case modeUninstall:
		os.Exit(runUninstall(logger))
	case modeNativeHost:
		os.Exit(runNativeHost(logger))
	case modeHTTPServer:
		subArgs := []string{}
		if len(os.Args) > 1 {
			if os.Args[1] == "serve" || os.Args[1] == "http" {
				subArgs = os.Args[2:]
			} else {
				subArgs = os.Args[1:]
			}
		}
		os.Exit(runHTTPMCPServer(subArgs, logger))
	default:
		os.Exit(runMCPServer(logger))
	}
}

func runInstall(args []string, logger *slog.Logger) int {
	fs := flag.NewFlagSet("install", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	extID := fs.String("extension-id", installer.DefaultExtensionID, "Chrome extension ID")
	binPath := fs.String("binary", "", "Path to ghostpilot executable (defaults to self)")
	if err := fs.Parse(args); err != nil {
		return 1
	}

	res, err := installer.Install(*binPath, *extID)
	if err != nil {
		logger.Error("native host install failed", "err", err)
		return 1
	}
	fmt.Printf("Installed Native Messaging Host (%s)\n", protocol.NativeHostName)
	fmt.Printf("  Binary:   %s\n", res.BinaryPath)
	fmt.Printf("  Manifest: %s\n", res.ManifestPath)
	fmt.Printf("  Ext ID:   %s\n", res.ExtensionID)
	for _, t := range res.Targets {
		fmt.Printf("  Target:   %s\n", t)
	}
	return 0
}

func runUninstall(logger *slog.Logger) int {
	if err := installer.Uninstall(""); err != nil {
		logger.Error("native host uninstall failed", "err", err)
		return 1
	}
	fmt.Printf("Uninstalled Native Messaging Host (%s)\n", protocol.NativeHostName)
	return 0
}

func runNativeHost(logger *slog.Logger) int {
	logger.Info("ghostpilot: starting as Chrome Native Messaging relay")

	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()

	if err := native.RunRelay(ctx, os.Stdin, os.Stdout, ""); err != nil && !errors.Is(err, context.Canceled) {
		logger.Error("native relay error", "err", err)
		return 1
	}
	return 0
}

func runHTTPMCPServer(args []string, logger *slog.Logger) int {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	defaultAddr := strings.TrimSpace(os.Getenv("WB_MCP_ADDR"))
	if defaultAddr == "" {
		defaultAddr = mcp.DefaultHTTPAddr
	}
	addr := fs.String("addr", defaultAddr, "HTTP listen address (default 127.0.0.1:19222)")
	httpFlag := fs.String("http", "", "Alias for --addr")
	token := fs.String("token", strings.TrimSpace(os.Getenv("WB_MCP_TOKEN")), "Optional Bearer token for HTTP MCP requests")
	extID := fs.String("extension-id", installer.DefaultExtensionID, "Chrome extension ID for auto-registration")
	noAutoInstall := fs.Bool("no-auto-install", false, "Skip automatic Chrome/Edge/Brave Native Messaging Host registration")

	if err := fs.Parse(args); err != nil {
		return 1
	}
	listenAddr := *addr
	if strings.TrimSpace(*httpFlag) != "" {
		listenAddr = strings.TrimSpace(*httpFlag)
	}

	var installRes *installer.InstallResult
	if !*noAutoInstall {
		var ierr error
		installRes, ierr = installer.Install("", *extID)
		if ierr != nil {
			logger.Warn("auto-register Native Messaging Host failed (you can run `ghostpilot install` manually)", "err", ierr)
		}
	}

	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()

	dp, err := dataplane.New(logger)
	if err != nil {
		logger.Error("dataplane init failed", "err", err)
		return 1
	}

	ln, err := native.ListenIPC("")
	if err != nil {
		logger.Error("ipc listen failed (is another ghostpilot instance already running?)", "err", err)
		shutdownCtx, sc := context.WithTimeout(context.Background(), 2*time.Second)
		_ = dp.Shutdown(shutdownCtx)
		sc()
		return 1
	}

	host := native.New(logger)
	host.SetConnectionHandler(func(connected bool) {
		if connected {
			fmt.Fprintf(os.Stderr, "\n[CONNECTED] Chrome 扩展已连接! Agent 现在可以通过 MCP 操控浏览器。\n")
		} else {
			fmt.Fprintf(os.Stderr, "\n[DISCONNECTED] Chrome 扩展连接已断开，等待自动重连...\n")
		}
	})

	ipcErrCh := make(chan error, 1)
	go func() {
		ipcErrCh <- host.ServeIPC(ctx, ln, dp.Port(), dp.Token())
	}()

	dispatcher := tools.NewWithDataPlane(host, dp)
	coreServer := mcp.NewWithIO(bytes.NewReader(nil), io.Discard, dispatcher, logger)

	httpSrv, err := mcp.StartHTTPServer(coreServer, mcp.HTTPServerOptions{
		Addr:   listenAddr,
		Token:  *token,
		Logger: logger,
		StatusProvider: func() map[string]any {
			return map[string]any{
				"extensionConnected": host.IsConnected(),
				"dataplanePort":      dp.Port(),
			}
		},
	})
	if err != nil {
		logger.Error("http mcp server start failed", "err", err)
		shutdownCtx, sc := context.WithTimeout(context.Background(), 2*time.Second)
		_ = host.Shutdown(shutdownCtx)
		_ = dp.Shutdown(shutdownCtx)
		sc()
		return 1
	}

	eventsDone := make(chan struct{})
	go func() {
		defer close(eventsDone)
		for {
			select {
			case evt := <-host.Events():
				if evt != nil {
					logger.Info("native event", "event", evt.Event, "tabId", evt.TabID)
					resourcesChanged := dispatcher.HandleNativeEvent(evt)
					notifParams := map[string]any{
						"event":   evt.Event,
						"payload": evt.Payload,
						"dataplane": map[string]any{
							"port":  dp.Port(),
							"token": dp.Token(),
						},
					}
					if evt.TabID != nil {
						notifParams["tabId"] = *evt.TabID
					}
					httpSrv.BroadcastNotification("notifications/"+evt.Event, notifParams)
					if resourcesChanged {
						httpSrv.BroadcastNotification("notifications/resources/list_changed", map[string]any{})
					}
				}
			case <-ctx.Done():
				return
			}
		}
	}()

	printServeBanner(httpSrv.Addr(), installRes, *token)

	exitCode := 0
	select {
	case err := <-ipcErrCh:
		if err != nil && !errors.Is(err, context.Canceled) {
			logger.Error("native ipc error", "err", err)
			exitCode = 1
		}
	case <-ctx.Done():
	}

	fmt.Fprintf(os.Stderr, "\n正在优雅关闭 GhostPilot MCP 服务...\n")
	shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer shutdownCancel()
	_ = httpSrv.Shutdown(shutdownCtx)
	_ = host.Shutdown(shutdownCtx)
	_ = dp.Shutdown(shutdownCtx)
	cancel()
	<-eventsDone
	return exitCode
}

func printServeBanner(boundAddr string, installRes *installer.InstallResult, token string) {
	exePath, _ := os.Executable()
	escapedExe := strings.ReplaceAll(exePath, `\`, `\\`)
	mcpURL := fmt.Sprintf("http://%s/mcp", boundAddr)
	sseURL := fmt.Sprintf("http://%s/sse", boundAddr)
	healthURL := fmt.Sprintf("http://%s/health", boundAddr)

	fmt.Println("======================================================================")
	fmt.Printf("  GhostPilot Browser MCP Server v%s 已启动\n", protocol.MCPServerVersion)
	fmt.Println("======================================================================")
	fmt.Printf("  Streamable HTTP MCP : %s\n", mcpURL)
	fmt.Printf("  Legacy SSE MCP      : %s\n", sseURL)
	fmt.Printf("  健康检查 / 连接状态 : %s\n", healthURL)
	if installRes != nil {
		fmt.Printf("  Native Host 自动注册: 已就绪 (%d 个浏览器目标, 扩展ID: %s)\n", len(installRes.Targets), installRes.ExtensionID)
	}
	fmt.Println("----------------------------------------------------------------------")
	fmt.Println("  [Agent Harness MCP 配置示例 - Streamable HTTP (推荐)]")
	if token != "" {
		fmt.Printf(`  {
    "mcpServers": {
      "ghostpilot": {
        "url": "%s",
        "headers": { "Authorization": "Bearer %s" }
      }
    }
  }
`, mcpURL, token)
	} else {
		fmt.Printf(`  {
    "mcpServers": {
      "ghostpilot": {
        "url": "%s"
      }
    }
  }
`, mcpURL)
	}
	fmt.Println("  [备选 - Stdio 模式配置 (无需提前手动运行本程序)]")
	fmt.Printf(`  {
    "mcpServers": {
      "ghostpilot": {
        "command": "%s"
      }
    }
  }
`, escapedExe)
	fmt.Println("----------------------------------------------------------------------")
	fmt.Println("  请在 Chrome/Edge 中加载 extension 目录，按 Ctrl+C 退出服务。")
	fmt.Println("======================================================================")
}

func runMCPServer(logger *slog.Logger) int {
	logger.Info("ghostpilot: starting as MCP stdio server")

	if os.Getenv("WB_AUTO_INSTALL") == "1" {
		if _, err := installer.Install("", installer.DefaultExtensionID); err != nil {
			logger.Warn("auto-install native host failed", "err", err)
		}
	}

	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()

	dp, err := dataplane.New(logger)
	if err != nil {
		logger.Error("dataplane init failed", "err", err)
		return 1
	}

	ln, err := native.ListenIPC("")
	if err != nil {
		logger.Error("ipc listen failed", "err", err)
		shutdownCtx, sc := context.WithTimeout(context.Background(), 2*time.Second)
		_ = dp.Shutdown(shutdownCtx)
		sc()
		return 1
	}

	host := native.New(logger)

	ipcErrCh := make(chan error, 1)
	go func() {
		ipcErrCh <- host.ServeIPC(ctx, ln, dp.Port(), dp.Token())
	}()

	dispatcher := tools.NewWithDataPlane(host, dp)
	server := mcp.New(dispatcher, logger)

	eventsDone := make(chan struct{})
	go func() {
		defer close(eventsDone)
		for {
			select {
			case evt := <-host.Events():
				if evt != nil {
					logger.Info("native event", "event", evt.Event, "tabId", evt.TabID)
					resourcesChanged := dispatcher.HandleNativeEvent(evt)
					notifParams := map[string]any{
						"event":   evt.Event,
						"payload": evt.Payload,
						"dataplane": map[string]any{
							"port":  dp.Port(),
							"token": dp.Token(),
						},
					}
					if evt.TabID != nil {
						notifParams["tabId"] = *evt.TabID
					}
					server.SendNotification("notifications/"+evt.Event, notifParams)
					if resourcesChanged {
						server.SendNotification("notifications/resources/list_changed", map[string]any{})
					}
				}
			case <-ctx.Done():
				return
			}
		}
	}()

	mcpErrCh := make(chan error, 1)
	go func() {
		mcpErrCh <- server.Run(ctx)
	}()

	exitCode := 0
	select {
	case err := <-mcpErrCh:
		if err != nil && !errors.Is(err, context.Canceled) {
			logger.Error("mcp server error", "err", err)
			exitCode = 1
		}
	case err := <-ipcErrCh:
		if err != nil && !errors.Is(err, context.Canceled) {
			logger.Error("native ipc error", "err", err)
			exitCode = 1
		}
	case <-ctx.Done():
	}

	shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer shutdownCancel()
	_ = host.Shutdown(shutdownCtx)
	_ = dp.Shutdown(shutdownCtx)
	cancel()
	<-eventsDone
	return exitCode
}

func runHandoverComplete(args []string, errOut io.Writer) error {
	fs := flag.NewFlagSet("handover-complete", flag.ContinueOnError)
	fs.SetOutput(errOut)

	port := fs.Int("port", 0, "DataPlane HTTP port")
	token := fs.String("token", "", "DataPlane auth token")
	handoverID := fs.String("handover-id", "", "Handover ID to complete")
	note := fs.String("note", "", "Optional completion note")
	resumed := fs.Bool("resumed", true, "Whether automation should resume")

	if err := fs.Parse(args); err != nil {
		return err
	}
	if *port <= 0 || *port > 65535 {
		return fmt.Errorf("invalid --port %d", *port)
	}
	if strings.TrimSpace(*token) == "" {
		return fmt.Errorf("missing required --token")
	}
	if strings.TrimSpace(*handoverID) == "" {
		return fmt.Errorf("missing required --handover-id")
	}

	payload, err := json.Marshal(protocol.HandoverCompleteRequest{
		HandoverID: strings.TrimSpace(*handoverID),
		Resumed:    *resumed,
		Note:       *note,
	})
	if err != nil {
		return fmt.Errorf("marshal request: %w", err)
	}

	endpoint := fmt.Sprintf("http://%s:%d%s", protocol.DataPlaneHost, *port, protocol.DataPlaneRouteHandoverComplete)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return fmt.Errorf("create request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+*token)
	req.Header.Set(protocol.HeaderToken, *token)

	resp, err := (&http.Client{Timeout: 10 * time.Second}).Do(req)
	if err != nil {
		return fmt.Errorf("post %s: %w", endpoint, err)
	}
	defer resp.Body.Close()

	body, _ := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("unexpected status %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}

	var parsed protocol.HandoverCompleteResponse
	if err := json.Unmarshal(body, &parsed); err != nil || !parsed.OK {
		return fmt.Errorf("handover_complete rejected: %s", strings.TrimSpace(string(body)))
	}
	return nil
}
