package osinput

import (
	"math"
	"math/rand"
	"time"
	"unicode/utf8"
)

// TrajectoryPoint is a single step along a humanized mouse trajectory.
type TrajectoryPoint struct {
	X     int
	Y     int
	Delay time.Duration
}

// ScrollStep is a single step in an inertial mouse wheel sequence.
type ScrollStep struct {
	Delta int
	Delay time.Duration
}

// SampleGaussianTarget samples a 2D Gaussian point centered in rect, strictly
// clamped within the inner 20%–80% region of the element so clicks feel natural
// without hitting borders.
func SampleGaussianTarget(rect Rect, rng *rand.Rand) Point {
	if rect.Width <= 0 || rect.Height <= 0 {
		return Point{X: rect.X, Y: rect.Y}
	}
	if rng == nil {
		rng = rand.New(rand.NewSource(time.Now().UnixNano()))
	}

	cx := rect.X + rect.Width*0.5
	cy := rect.Y + rect.Height*0.5
	// sigma = 15% of dimension gives ~95% of samples inside [20%, 80%] before clamping.
	sx := rect.Width * 0.15
	sy := rect.Height * 0.15

	x := cx + rng.NormFloat64()*sx
	y := cy + rng.NormFloat64()*sy

	minX := rect.X + rect.Width*0.2
	maxX := rect.X + rect.Width*0.8
	minY := rect.Y + rect.Height*0.2
	maxY := rect.Y + rect.Height*0.8

	x = clampFloat(x, minX, maxX)
	y = clampFloat(y, minY, maxY)
	return Point{X: x, Y: y}
}

// GenerateBezierPath generates a humanized cubic Bezier trajectory from `from`
// to `to` using randomized perpendicular control points, ease-out-cubic velocity,
// and ±1px micro-jitter on intermediate points. The final point always lands
// exactly on `to`.
func GenerateBezierPath(from, to Point, rng *rand.Rand) []TrajectoryPoint {
	if rng == nil {
		rng = rand.New(rand.NewSource(time.Now().UnixNano()))
	}

	dx := to.X - from.X
	dy := to.Y - from.Y
	dist := math.Hypot(dx, dy)

	if dist < 1.0 {
		return []TrajectoryPoint{{
			X:     int(math.Round(to.X)),
			Y:     int(math.Round(to.Y)),
			Delay: 6 * time.Millisecond,
		}}
	}

	// Step count scales with distance: 12..60 steps.
	steps := int(math.Round(dist / 18.0))
	if steps < 12 {
		steps = 12
	}
	if steps > 60 {
		steps = 60
	}

	// Unit perpendicular vector for organic curve arc.
	px := -dy / dist
	py := dx / dist

	// Control point offsets: randomized arc up to ±22% of distance (capped at 140px).
	maxOffset := math.Min(dist*0.22, 140.0)
	off1 := (rng.Float64()*2.0 - 1.0) * maxOffset
	off2 := (rng.Float64()*2.0 - 1.0) * maxOffset

	// Control points placed at ~25-40% and ~60-80% along the segment.
	t1 := 0.25 + rng.Float64()*0.15
	t2 := 0.60 + rng.Float64()*0.20

	c1 := Point{
		X: from.X + dx*t1 + px*off1,
		Y: from.Y + dy*t1 + py*off1,
	}
	c2 := Point{
		X: from.X + dx*t2 + px*off2,
		Y: from.Y + dy*t2 + py*off2,
	}

	points := make([]TrajectoryPoint, 0, steps)
	for i := 1; i <= steps; i++ {
		u := float64(i) / float64(steps)
		// Ease-out-cubic: fast initial launch, smooth deceleration into target.
		eased := 1.0 - math.Pow(1.0-u, 3.0)
		pt := cubicBezier(from, c1, c2, to, eased)

		x := int(math.Round(pt.X))
		y := int(math.Round(pt.Y))

		// ±1px micro-jitter on intermediate points only; final point is exact.
		if i < steps {
			x += rng.Intn(3) - 1
			y += rng.Intn(3) - 1
		} else {
			x = int(math.Round(to.X))
			y = int(math.Round(to.Y))
		}

		// Step delay: 4..12ms, slightly slower near deceleration end.
		baseMs := 4 + rng.Intn(6)
		if u > 0.75 {
			baseMs += 2 + rng.Intn(4)
		}
		points = append(points, TrajectoryPoint{
			X:     x,
			Y:     y,
			Delay: time.Duration(baseMs) * time.Millisecond,
		})
	}
	return points
}

// ClickPressDuration returns a humanized mouse button press duration in [45ms, 120ms].
func ClickPressDuration(rng *rand.Rand) time.Duration {
	if rng == nil {
		rng = rand.New(rand.NewSource(time.Now().UnixNano()))
	}
	ms := 45 + rng.Intn(76) // [45, 120]
	return time.Duration(ms) * time.Millisecond
}

// TypingDelay returns a humanized inter-keystroke delay in [60ms, 180ms].
func TypingDelay(rng *rand.Rand) time.Duration {
	if rng == nil {
		rng = rand.New(rand.NewSource(time.Now().UnixNano()))
	}
	ms := 60 + rng.Intn(121) // [60, 180]
	return time.Duration(ms) * time.Millisecond
}

// IsSimpleASCII reports whether text should be typed per-character via keyboard
// events (short printable ASCII) rather than pasted via clipboard (CJK, emoji,
// non-ASCII, or long strings > 40 runes).
func IsSimpleASCII(text string) bool {
	if text == "" {
		return false
	}
	if utf8.RuneCountInString(text) > 40 {
		return false
	}
	for _, r := range text {
		if r == '\n' || r == '\t' {
			continue
		}
		if r < 0x20 || r > 0x7E {
			return false
		}
	}
	return true
}

// GenerateScrollSteps decomposes a scroll delta (in pixels) into 4–10 inertial
// mouseWheel steps whose sum equals int(math.Round(delta)).
func GenerateScrollSteps(delta float64, rng *rand.Rand) []ScrollStep {
	total := int(math.Round(delta))
	if total == 0 {
		return nil
	}
	if rng == nil {
		rng = rand.New(rand.NewSource(time.Now().UnixNano()))
	}

	absTotal := total
	sign := 1
	if absTotal < 0 {
		absTotal = -absTotal
		sign = -1
	}

	n := 4 + rng.Intn(5) // 4..8 steps
	if absTotal > 600 {
		n = 7 + rng.Intn(4) // 7..10 steps
	}
	if absTotal < n {
		n = absTotal
	}

	// Ease-out weight curve: stronger initial flick, tapering inertia.
	weights := make([]float64, n)
	weightSum := 0.0
	for i := 0; i < n; i++ {
		u := float64(i) / float64(n)
		w := math.Pow(1.0-u, 1.4) + 0.15 + rng.Float64()*0.1
		weights[i] = w
		weightSum += w
	}

	steps := make([]ScrollStep, 0, n)
	allocated := 0
	for i := 0; i < n; i++ {
		var chunk int
		if i == n-1 {
			chunk = absTotal - allocated
		} else {
			chunk = int(math.Round(float64(absTotal) * (weights[i] / weightSum)))
			if chunk < 1 && allocated < absTotal {
				chunk = 1
			}
			if allocated+chunk > absTotal {
				chunk = absTotal - allocated
			}
		}
		allocated += chunk
		if chunk == 0 {
			continue
		}
		// Inter-step delay increases slightly as scroll decelerates: 18..55ms.
		delayMs := 18 + int(float64(i)/float64(n)*22) + rng.Intn(16)
		steps = append(steps, ScrollStep{
			Delta: sign * chunk,
			Delay: time.Duration(delayMs) * time.Millisecond,
		})
	}
	return steps
}

func cubicBezier(p0, p1, p2, p3 Point, t float64) Point {
	mt := 1.0 - t
	mt2 := mt * mt
	mt3 := mt2 * mt
	t2 := t * t
	t3 := t2 * t
	return Point{
		X: mt3*p0.X + 3*mt2*t*p1.X + 3*mt*t2*p2.X + t3*p3.X,
		Y: mt3*p0.Y + 3*mt2*t*p1.Y + 3*mt*t2*p2.Y + t3*p3.Y,
	}
}

func clampFloat(v, lo, hi float64) float64 {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}
