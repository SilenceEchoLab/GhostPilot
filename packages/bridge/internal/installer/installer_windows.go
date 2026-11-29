//go:build windows

package installer

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"unicode/utf16"
	"unsafe"

	"github.com/workbuddy/wb-bridge/internal/protocol"
)

const (
	hkeyCurrentUser = uintptr(0x80000001)
	keySetValue     = 0x0002
	keyCreateSubKey = 0x0004
	keyWrite        = 0x20006
	regSZ           = 1
)

var (
	advapi32DLL       = syscall.NewLazyDLL("advapi32.dll")
	procRegCreateKeyW = advapi32DLL.NewProc("RegCreateKeyExW")
	procRegSetValueW  = advapi32DLL.NewProc("RegSetValueExW")
	procRegCloseKey   = advapi32DLL.NewProc("RegCloseKey")
	procRegDeleteKeyW = advapi32DLL.NewProc("RegDeleteKeyW")
)

var windowsRegSubKeys = []string{
	`Software\Google\Chrome\NativeMessagingHosts\` + protocol.NativeHostName,
	`Software\Microsoft\Edge\NativeMessagingHosts\` + protocol.NativeHostName,
	`Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\` + protocol.NativeHostName,
}

func installPlatform(absBin, extensionID string, manifestJSON []byte) (*InstallResult, error) {
	manifestPath, err := writeWindowsManifest(absBin, manifestJSON)
	if err != nil {
		return nil, err
	}

	targets := make([]string, 0, len(windowsRegSubKeys))
	var firstErr error
	for _, subKey := range windowsRegSubKeys {
		if rerr := setHKCUDefaultString(subKey, manifestPath); rerr != nil {
			if firstErr == nil {
				firstErr = rerr
			}
			continue
		}
		targets = append(targets, `HKCU\`+subKey)
	}

	if len(targets) == 0 && firstErr != nil {
		return nil, fmt.Errorf("installer: failed to register any browser registry key: %w", firstErr)
	}

	return &InstallResult{
		BinaryPath:   absBin,
		ManifestPath: manifestPath,
		ExtensionID:  extensionID,
		Targets:      targets,
	}, nil
}

func uninstallPlatform(absBin string) error {
	for _, subKey := range windowsRegSubKeys {
		_ = deleteHKCUKey(subKey)
	}
	if absBin != "" {
		_ = os.Remove(filepath.Join(filepath.Dir(absBin), ManifestFileName))
	}
	if localAppData := os.Getenv("LOCALAPPDATA"); localAppData != "" {
		_ = os.Remove(filepath.Join(localAppData, "GhostPilot", ManifestFileName))
	}
	return nil
}

func writeWindowsManifest(absBin string, data []byte) (string, error) {
	// Prefer writing next to ghostpilot.exe for portability; fall back to %LOCALAPPDATA%\GhostPilot.
	primary := filepath.Join(filepath.Dir(absBin), ManifestFileName)
	if err := os.WriteFile(primary, data, 0o644); err == nil {
		return primary, nil
	}
	localAppData := os.Getenv("LOCALAPPDATA")
	if localAppData == "" {
		return "", fmt.Errorf("installer: cannot write manifest next to %s and LOCALAPPDATA is unset", absBin)
	}
	fallbackDir := filepath.Join(localAppData, "GhostPilot")
	if err := os.MkdirAll(fallbackDir, 0o755); err != nil {
		return "", fmt.Errorf("installer: mkdir %s: %w", fallbackDir, err)
	}
	fallback := filepath.Join(fallbackDir, ManifestFileName)
	if err := os.WriteFile(fallback, data, 0o644); err != nil {
		return "", fmt.Errorf("installer: write %s: %w", fallback, err)
	}
	return fallback, nil
}

func setHKCUDefaultString(subKey, value string) error {
	subKeyPtr, err := syscall.UTF16PtrFromString(subKey)
	if err != nil {
		return err
	}
	var hKey uintptr
	var disposition uint32
	ret, _, _ := procRegCreateKeyW.Call(
		hkeyCurrentUser,
		uintptr(unsafe.Pointer(subKeyPtr)),
		0,
		0,
		0,
		uintptr(keyWrite|keyCreateSubKey|keySetValue),
		0,
		uintptr(unsafe.Pointer(&hKey)),
		uintptr(unsafe.Pointer(&disposition)),
	)
	if ret != 0 {
		return fmt.Errorf("RegCreateKeyExW(%s) failed with code %d", subKey, ret)
	}
	defer procRegCloseKey.Call(hKey)

	valUTF16 := utf16.Encode([]rune(value))
	valUTF16 = append(valUTF16, 0)
	byteLen := uint32(len(valUTF16) * 2)

	ret, _, _ = procRegSetValueW.Call(
		hKey,
		0, // NULL = (Default) value
		0,
		regSZ,
		uintptr(unsafe.Pointer(&valUTF16[0])),
		uintptr(byteLen),
	)
	if ret != 0 {
		return fmt.Errorf("RegSetValueExW(%s) failed with code %d", subKey, ret)
	}
	return nil
}

func deleteHKCUKey(subKey string) error {
	subKeyPtr, err := syscall.UTF16PtrFromString(subKey)
	if err != nil {
		return err
	}
	ret, _, _ := procRegDeleteKeyW.Call(
		hkeyCurrentUser,
		uintptr(unsafe.Pointer(subKeyPtr)),
	)
	if ret != 0 {
		return fmt.Errorf("RegDeleteKeyW(%s) failed with code %d", subKey, ret)
	}
	return nil
}
