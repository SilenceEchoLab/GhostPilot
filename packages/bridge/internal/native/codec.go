package native

import (
	"encoding/binary"
	"fmt"
	"io"

	"github.com/workbuddy/wb-bridge/internal/protocol"
)

// MaxNativeExtToHostBytes is the defensive maximum frame size accepted when
// reading from the extension or relay (16 MiB) to guard against corrupt headers.
const MaxNativeExtToHostBytes = 16 * 1024 * 1024

// ReadFrame reads a single 4-byte little-endian length-prefixed frame from r.
// Zero-length frames and frames exceeding maxBytes (when maxBytes > 0) are rejected.
func ReadFrame(r io.Reader, maxBytes int) ([]byte, error) {
	var header [protocol.NativeFrameHeaderSize]byte
	if _, err := io.ReadFull(r, header[:]); err != nil {
		return nil, err
	}

	length := binary.LittleEndian.Uint32(header[:])
	if length == 0 {
		return nil, fmt.Errorf("native: empty frame (length 0)")
	}
	if maxBytes > 0 && uint64(length) > uint64(maxBytes) {
		return nil, fmt.Errorf("native: frame size %d exceeds max %d", length, maxBytes)
	}

	buf := make([]byte, length)
	if _, err := io.ReadFull(r, buf); err != nil {
		return nil, fmt.Errorf("native: read frame body (%d bytes): %w", length, err)
	}
	return buf, nil
}

// WriteFrame writes payload as a single contiguous 4-byte little-endian
// length-prefixed frame to w. Empty payloads and payloads exceeding maxBytes
// (when maxBytes > 0) are rejected.
func WriteFrame(w io.Writer, payload []byte, maxBytes int) error {
	if len(payload) == 0 {
		return fmt.Errorf("native: cannot write empty frame")
	}
	if maxBytes > 0 && len(payload) > maxBytes {
		return fmt.Errorf("native: frame size %d exceeds max %d", len(payload), maxBytes)
	}

	frame := make([]byte, protocol.NativeFrameHeaderSize+len(payload))
	binary.LittleEndian.PutUint32(frame[:protocol.NativeFrameHeaderSize], uint32(len(payload)))
	copy(frame[protocol.NativeFrameHeaderSize:], payload)
	return writeFull(w, frame)
}

func writeFull(w io.Writer, data []byte) error {
	for len(data) > 0 {
		n, err := w.Write(data)
		if n > 0 {
			data = data[n:]
		}
		if err != nil {
			return err
		}
		if n == 0 {
			return io.ErrShortWrite
		}
	}
	return nil
}
