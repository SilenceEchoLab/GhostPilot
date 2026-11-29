package protocol

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestPhase2StealthWireContracts(t *testing.T) {
	// ScreenMetrics with 0 screenX/screenY must serialize all 7 fields (no omitempty).
	metrics := ScreenMetrics{
		ScreenX:          0,
		ScreenY:          0,
		OuterWidth:       1920,
		OuterHeight:      1080,
		InnerWidth:       1920,
		InnerHeight:      960,
		DevicePixelRatio: 1.5,
	}
	res := StealthResolveResult{
		Rect:       &TargetRect{X: 100, Y: 200, Width: 120, Height: 36},
		TargetRect: &TargetRect{X: 300, Y: 400, Width: 80, Height: 30},
		Metrics:    metrics,
		URL:        "https://www.zhipin.com/web/geek/job",
		DiffID:     "diff_1",
	}
	raw, err := json.Marshal(res)
	if err != nil {
		t.Fatalf("marshal StealthResolveResult: %v", err)
	}
	s := string(raw)
	for _, want := range []string{
		`"screenX":0`,
		`"screenY":0`,
		`"outerWidth":1920`,
		`"devicePixelRatio":1.5`,
		`"diffId":"diff_1"`,
	} {
		if !strings.Contains(s, want) {
			t.Fatalf("StealthResolveResult JSON %s missing %s", s, want)
		}
	}

	var decoded StealthResolveResult
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("unmarshal StealthResolveResult: %v", err)
	}
	if decoded.Metrics != metrics || decoded.Rect == nil || decoded.Rect.Width != 120 {
		t.Fatalf("unexpected decoded StealthResolveResult: %+v", decoded)
	}

	// StealthResolveArgs preserves pointer elementId=0.
	elID := 0
	rArgs := StealthResolveArgs{
		TabID:          9,
		ElementID:      &elID,
		ScrollIntoView: true,
		FocusTab:       true,
		StartDiff:      true,
	}
	raw, err = json.Marshal(rArgs)
	if err != nil {
		t.Fatalf("marshal StealthResolveArgs: %v", err)
	}
	if !strings.Contains(string(raw), `"elementId":0`) {
		t.Fatalf("StealthResolveArgs must serialize elementId:0: %s", raw)
	}

	// SnapshotElement.Href and SnapshotArgs/Result Mode
	el := SnapshotElement{ID: 1, Role: "link", Name: "Jobs", Href: "https://www.zhipin.com/job/1"}
	raw, err = json.Marshal(el)
	if err != nil {
		t.Fatalf("marshal SnapshotElement: %v", err)
	}
	if !strings.Contains(string(raw), `"href":"https://www.zhipin.com/job/1"`) {
		t.Fatalf("SnapshotElement missing href: %s", raw)
	}

	// StealthDiffArgs round-trip
	dArgs := StealthDiffArgs{TabID: 9, DiffID: "diff_1", URLBefore: "https://www.zhipin.com/", QuietMs: 300, MaxMs: 1200}
	raw, err = json.Marshal(dArgs)
	if err != nil {
		t.Fatalf("marshal StealthDiffArgs: %v", err)
	}
	var decodedDiff StealthDiffArgs
	if err := json.Unmarshal(raw, &decodedDiff); err != nil || decodedDiff != dArgs {
		t.Fatalf("StealthDiffArgs round-trip failed: %+v err=%v", decodedDiff, err)
	}
}
