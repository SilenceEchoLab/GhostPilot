// Package installer provides pure-Go, zero-dependency self-registration of
// wb-bridge as a Chrome / Edge / Brave Native Messaging Host.
package installer

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/workbuddy/wb-bridge/internal/protocol"
)

const (
	// DefaultExtensionID matches the fixed RSA key embedded in packages/extension/manifest.json.
	DefaultExtensionID = "lfpnoblmnfnpjlpddgkddccoepohphge"
	ManifestFileName   = protocol.NativeHostName + ".json"
)

var validExtIDRe = regexp.MustCompile(`^[a-p]{32}$`)

// NativeHostManifest represents the Chrome Native Messaging Host JSON descriptor.
type NativeHostManifest struct {
	Name           string   `json:"name"`
	Description    string   `json:"description"`
	Path           string   `json:"path"`
	Type           string   `json:"type"`
	AllowedOrigins []string `json:"allowed_origins"`
}

// InstallResult summarizes what Install registered on the current system.
type InstallResult struct {
	BinaryPath   string   `json:"binaryPath"`
	ManifestPath string   `json:"manifestPath"`
	ExtensionID  string   `json:"extensionId"`
	Targets      []string `json:"targets"`
}

// BuildManifest validates inputs and builds the BOM-free JSON payload for Chrome Native Messaging.
func BuildManifest(binaryPath, extensionID string) ([]byte, error) {
	if strings.TrimSpace(binaryPath) == "" {
		return nil, fmt.Errorf("installer: empty binary path")
	}
	absBin, err := filepath.Abs(binaryPath)
	if err != nil {
		return nil, fmt.Errorf("installer: resolve binary path: %w", err)
	}
	if extensionID == "" {
		extensionID = DefaultExtensionID
	}
	if !validExtIDRe.MatchString(extensionID) {
		return nil, fmt.Errorf("installer: invalid extension id %q (expected 32 chars in [a-p])", extensionID)
	}

	m := NativeHostManifest{
		Name:           protocol.NativeHostName,
		Description:    "GhostPilot Browser Native Bridge",
		Path:           absBin,
		Type:           "stdio",
		AllowedOrigins: []string{fmt.Sprintf("chrome-extension://%s/", extensionID)},
	}
	raw, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return nil, fmt.Errorf("installer: marshal manifest: %w", err)
	}
	return append(raw, '\n'), nil
}

// Install registers binaryPath (or the current executable when empty) as the
// Chrome/Edge/Brave Native Messaging Host for extensionID (or DefaultExtensionID).
func Install(binaryPath, extensionID string) (*InstallResult, error) {
	if strings.TrimSpace(binaryPath) == "" {
		exe, err := os.Executable()
		if err != nil {
			return nil, fmt.Errorf("installer: determine executable path: %w", err)
		}
		if resolved, rerr := filepath.EvalSymlinks(exe); rerr == nil {
			exe = resolved
		}
		binaryPath = exe
	}
	absBin, err := filepath.Abs(binaryPath)
	if err != nil {
		return nil, fmt.Errorf("installer: resolve binary path: %w", err)
	}
	if extensionID == "" {
		extensionID = DefaultExtensionID
	}
	raw, err := BuildManifest(absBin, extensionID)
	if err != nil {
		return nil, err
	}
	return installPlatform(absBin, extensionID, raw)
}

// Uninstall removes the Native Messaging Host registration for the current user.
func Uninstall(binaryPath string) error {
	if strings.TrimSpace(binaryPath) == "" {
		if exe, err := os.Executable(); err == nil {
			binaryPath = exe
		}
	}
	if binaryPath != "" {
		if abs, err := filepath.Abs(binaryPath); err == nil {
			binaryPath = abs
		}
	}
	return uninstallPlatform(binaryPath)
}
