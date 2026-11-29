package installer

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"

	"github.com/workbuddy/wb-bridge/internal/protocol"
)

func TestBuildManifestValidationAndStructure(t *testing.T) {
	tmpBin := filepath.Join(t.TempDir(), "ghostpilot.exe")
	raw, err := BuildManifest(tmpBin, "")
	if err != nil {
		t.Fatalf("BuildManifest failed: %v", err)
	}

	// Must be BOM-free UTF-8
	if len(raw) >= 3 && raw[0] == 0xEF && raw[1] == 0xBB && raw[2] == 0xBF {
		t.Fatal("manifest must not contain UTF-8 BOM")
	}

	var m NativeHostManifest
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatalf("unmarshal manifest: %v", err)
	}
	if m.Name != protocol.NativeHostName {
		t.Errorf("name = %q, want %q", m.Name, protocol.NativeHostName)
	}
	if m.Type != "stdio" {
		t.Errorf("type = %q, want stdio", m.Type)
	}
	if !strings.HasSuffix(m.Path, "ghostpilot.exe") {
		t.Errorf("unexpected path %q", m.Path)
	}
	wantOrigin := "chrome-extension://" + DefaultExtensionID + "/"
	if len(m.AllowedOrigins) != 1 || m.AllowedOrigins[0] != wantOrigin {
		t.Errorf("allowed_origins = %v, want [%s]", m.AllowedOrigins, wantOrigin)
	}

	if _, err := BuildManifest(tmpBin, "invalid-ext-id"); err == nil {
		t.Fatal("expected error for invalid extension ID")
	}
	if _, err := BuildManifest("", DefaultExtensionID); err == nil {
		t.Fatal("expected error for empty binary path")
	}
}
