package osinput

import (
	"math"
	"math/rand"
	"strings"
	"testing"
	"time"
)

func TestSampleGaussianTargetBounds(t *testing.T) {
	rng := rand.New(rand.NewSource(12345))
	rect := Rect{X: 100, Y: 200, Width: 80, Height: 40}

	minX := rect.X + rect.Width*0.2
	maxX := rect.X + rect.Width*0.8
	minY := rect.Y + rect.Height*0.2
	maxY := rect.Y + rect.Height*0.8

	var sumX, sumY float64
	const samples = 500
	for i := 0; i < samples; i++ {
		pt := SampleGaussianTarget(rect, rng)
		if pt.X < minX || pt.X > maxX {
			t.Fatalf("sample X=%v out of [%v, %v]", pt.X, minX, maxX)
		}
		if pt.Y < minY || pt.Y > maxY {
			t.Fatalf("sample Y=%v out of [%v, %v]", pt.Y, minY, maxY)
		}
		sumX += pt.X
		sumY += pt.Y
	}

	meanX := sumX / samples
	meanY := sumY / samples
	if math.Abs(meanX-(rect.X+rect.Width/2)) > 5 {
		t.Fatalf("meanX=%v drifted too far from center %v", meanX, rect.X+rect.Width/2)
	}
	if math.Abs(meanY-(rect.Y+rect.Height/2)) > 5 {
		t.Fatalf("meanY=%v drifted too far from center %v", meanY, rect.Y+rect.Height/2)
	}
}

func TestGenerateBezierPath(t *testing.T) {
	rng := rand.New(rand.NewSource(99))
	from := Point{X: 10, Y: 20}
	to := Point{X: 510, Y: 320}

	path := GenerateBezierPath(from, to, rng)
	if len(path) < 12 || len(path) > 60 {
		t.Fatalf("expected 12..60 steps, got %d", len(path))
	}

	last := path[len(path)-1]
	if last.X != int(to.X) || last.Y != int(to.Y) {
		t.Fatalf("final point = (%d,%d), want (%d,%d)", last.X, last.Y, int(to.X), int(to.Y))
	}

	for i, p := range path {
		if p.Delay <= 0 {
			t.Fatalf("step %d has non-positive delay %v", i, p.Delay)
		}
	}
}

func TestClickPressAndTypingDelays(t *testing.T) {
	rng := rand.New(rand.NewSource(7))
	for i := 0; i < 200; i++ {
		d := ClickPressDuration(rng)
		if d < 45*time.Millisecond || d > 120*time.Millisecond {
			t.Fatalf("ClickPressDuration = %v out of [45ms, 120ms]", d)
		}
		td := TypingDelay(rng)
		if td < 60*time.Millisecond || td > 180*time.Millisecond {
			t.Fatalf("TypingDelay = %v out of [60ms, 180ms]", td)
		}
	}
}

func TestIsSimpleASCII(t *testing.T) {
	if !IsSimpleASCII("hello world 123") {
		t.Fatal("expected short ASCII to be simple")
	}
	if IsSimpleASCII("") {
		t.Fatal("expected empty string to be false")
	}
	if IsSimpleASCII("前端架构师") {
		t.Fatal("expected CJK to use clipboard paste")
	}
	if IsSimpleASCII("hello 前端") {
		t.Fatal("expected mixed CJK to use clipboard paste")
	}
	if IsSimpleASCII(strings.Repeat("a", 41)) {
		t.Fatal("expected >40 char ASCII to use clipboard paste")
	}
}

func TestGenerateScrollSteps(t *testing.T) {
	rng := rand.New(rand.NewSource(42))
	for _, delta := range []float64{300, -450, 900, -120} {
		steps := GenerateScrollSteps(delta, rng)
		if len(steps) < 4 || len(steps) > 10 {
			t.Fatalf("delta=%v: expected 4..10 steps, got %d", delta, len(steps))
		}
		sum := 0
		for _, s := range steps {
			sum += s.Delta
			if s.Delay <= 0 {
				t.Fatalf("delta=%v: non-positive step delay %v", delta, s.Delay)
			}
		}
		if sum != int(math.Round(delta)) {
			t.Fatalf("delta=%v: step sum=%d, want %d", delta, sum, int(math.Round(delta)))
		}
	}
}

func TestViewportToLogicalScreen(t *testing.T) {
	m := ScreenMetrics{
		ScreenX:          100,
		ScreenY:          50,
		OuterWidth:       1216,
		OuterHeight:      896,
		InnerWidth:       1200,
		InnerHeight:      800,
		DevicePixelRatio: 1.5,
	}
	// borderX = (1216-1200)/2 = 8; chromeTop = 896-800-8 = 88
	lx, ly := ViewportToLogicalScreen(m, 200, 300)
	if lx != 308 || ly != 438 {
		t.Fatalf("ViewportToLogicalScreen = (%v, %v), want (308, 438)", lx, ly)
	}
}

func TestNormalizeVirtualDesktop(t *testing.T) {
	// Dual monitor: left monitor at x=-1920..0, primary at 0..1920 -> vx=-1920, vw=3840, vh=1080
	nx, ny := NormalizeVirtualDesktop(-1920, 0, -1920, 0, 3840, 1080)
	if nx != 0 || ny != 0 {
		t.Fatalf("top-left virtual desktop = (%d, %d), want (0, 0)", nx, ny)
	}
	nx, ny = NormalizeVirtualDesktop(1919, 1079, -1920, 0, 3840, 1080)
	if nx != 65535 || ny != 65535 {
		t.Fatalf("bottom-right virtual desktop = (%d, %d), want (65535, 65535)", nx, ny)
	}
}
