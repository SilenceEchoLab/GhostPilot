//go:build !windows

package installer

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
)

func unixManifestDirs(home string) []string {
	if runtime.GOOS == "darwin" {
		base := filepath.Join(home, "Library", "Application Support")
		return []string{
			filepath.Join(base, "Google", "Chrome", "NativeMessagingHosts"),
			filepath.Join(base, "Microsoft Edge", "NativeMessagingHosts"),
			filepath.Join(base, "BraveSoftware", "Brave-Browser", "NativeMessagingHosts"),
			filepath.Join(base, "Chromium", "NativeMessagingHosts"),
		}
	}
	cfg := filepath.Join(home, ".config")
	return []string{
		filepath.Join(cfg, "google-chrome", "NativeMessagingHosts"),
		filepath.Join(cfg, "microsoft-edge", "NativeMessagingHosts"),
		filepath.Join(cfg, "BraveSoftware", "Brave-Browser", "NativeMessagingHosts"),
		filepath.Join(cfg, "chromium", "NativeMessagingHosts"),
	}
}

func installPlatform(absBin, extensionID string, manifestJSON []byte) (*InstallResult, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil, fmt.Errorf("installer: home dir: %w", err)
	}
	dirs := unixManifestDirs(home)
	targets := make([]string, 0, len(dirs))
	var firstManifest string
	for _, dir := range dirs {
		if mkErr := os.MkdirAll(dir, 0o755); mkErr != nil {
			continue
		}
		dst := filepath.Join(dir, ManifestFileName)
		if wErr := os.WriteFile(dst, manifestJSON, 0o644); wErr != nil {
			continue
		}
		if firstManifest == "" {
			firstManifest = dst
		}
		targets = append(targets, dst)
	}
	if len(targets) == 0 {
		return nil, fmt.Errorf("installer: failed to write manifest to any browser directory")
	}
	return &InstallResult{
		BinaryPath:   absBin,
		ManifestPath: firstManifest,
		ExtensionID:  extensionID,
		Targets:      targets,
	}, nil
}

func uninstallPlatform(_ string) error {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil
	}
	for _, dir := range unixManifestDirs(home) {
		_ = os.Remove(filepath.Join(dir, ManifestFileName))
	}
	return nil
}
