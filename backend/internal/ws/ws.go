package ws

import (
	"bufio"
	"crypto/rand"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

const (
	wsGUID          = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
	maxFrameSize    = 4 * 1024 * 1024 // 4 MiB
	defaultWriteTTL = 15 * time.Second

	OpText  byte = 0x1
	OpClose byte = 0x8
	OpPing  byte = 0x9
	OpPong  byte = 0xA
)

// Conn is a concurrency-safe RFC 6455 WebSocket connection built on the Go standard library.
type Conn struct {
	netConn  net.Conn
	rw       *bufio.ReadWriter
	writeMu  sync.Mutex
	isClient bool
}

// Upgrade performs an HTTP -> WebSocket handshake on w/r.
func Upgrade(w http.ResponseWriter, r *http.Request) (*Conn, error) {
	if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		http.Error(w, "missing websocket upgrade header", http.StatusBadRequest)
		return nil, errors.New("missing websocket upgrade header")
	}
	if !strings.Contains(strings.ToLower(r.Header.Get("Connection")), "upgrade") {
		http.Error(w, "missing Connection: Upgrade header", http.StatusBadRequest)
		return nil, errors.New("missing Connection: Upgrade header")
	}
	if v := strings.TrimSpace(r.Header.Get("Sec-WebSocket-Version")); v != "" && v != "13" {
		http.Error(w, "unsupported Sec-WebSocket-Version", http.StatusUpgradeRequired)
		return nil, errors.New("unsupported Sec-WebSocket-Version")
	}
	key := strings.TrimSpace(r.Header.Get("Sec-WebSocket-Key"))
	if key == "" {
		http.Error(w, "missing Sec-WebSocket-Key", http.StatusBadRequest)
		return nil, errors.New("missing Sec-WebSocket-Key")
	}
	hj, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "hijacking not supported", http.StatusInternalServerError)
		return nil, errors.New("http hijacking not supported")
	}
	netConn, rw, err := hj.Hijack()
	if err != nil {
		return nil, err
	}

	accept := computeAcceptKey(key)
	var b strings.Builder
	b.WriteString("HTTP/1.1 101 Switching Protocols\r\n")
	b.WriteString("Upgrade: websocket\r\n")
	b.WriteString("Connection: Upgrade\r\n")
	b.WriteString("Sec-WebSocket-Accept: " + accept + "\r\n")
	if proto := selectSubprotocol(r.Header.Get("Sec-WebSocket-Protocol")); proto != "" {
		b.WriteString("Sec-WebSocket-Protocol: " + proto + "\r\n")
	}
	b.WriteString("\r\n")

	_ = netConn.SetWriteDeadline(time.Now().Add(defaultWriteTTL))
	if _, err := rw.WriteString(b.String()); err != nil {
		_ = netConn.Close()
		return nil, err
	}
	if err := rw.Flush(); err != nil {
		_ = netConn.Close()
		return nil, err
	}
	_ = netConn.SetWriteDeadline(time.Time{})

	return &Conn{netConn: netConn, rw: rw}, nil
}

func selectSubprotocol(raw string) string {
	for _, part := range strings.Split(raw, ",") {
		p := strings.TrimSpace(part)
		if p == "codex-remote.v1" {
			return p
		}
	}
	return ""
}

// Dial connects to a ws:// endpoint over TCP.
func Dial(addr, path string, headers http.Header) (*Conn, error) {
	netConn, err := net.Dial("tcp", addr)
	if err != nil {
		return nil, err
	}
	return DialConn(netConn, addr, path, headers)
}

// DialConn performs a client-side RFC 6455 handshake over an existing net.Conn (e.g. TCP or net.Pipe).
func DialConn(netConn net.Conn, host, path string, headers http.Header) (*Conn, error) {
	var keyBytes [16]byte
	_, _ = rand.Read(keyBytes[:])
	key := base64.StdEncoding.EncodeToString(keyBytes[:])

	rw := bufio.NewReadWriter(bufio.NewReader(netConn), bufio.NewWriter(netConn))
	var b strings.Builder
	fmt.Fprintf(&b, "GET %s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n", path, host, key)
	for k, vals := range headers {
		for _, v := range vals {
			fmt.Fprintf(&b, "%s: %s\r\n", k, v)
		}
	}
	b.WriteString("\r\n")
	if _, err := rw.WriteString(b.String()); err != nil {
		_ = netConn.Close()
		return nil, err
	}
	if err := rw.Flush(); err != nil {
		_ = netConn.Close()
		return nil, err
	}

	resp, err := http.ReadResponse(rw.Reader, &http.Request{Method: http.MethodGet})
	if err != nil {
		_ = netConn.Close()
		return nil, err
	}
	if resp.StatusCode != http.StatusSwitchingProtocols {
		_ = netConn.Close()
		return nil, fmt.Errorf("websocket dial failed: status %d", resp.StatusCode)
	}
	if resp.Header.Get("Sec-WebSocket-Accept") != computeAcceptKey(key) {
		_ = netConn.Close()
		return nil, errors.New("invalid Sec-WebSocket-Accept")
	}

	return &Conn{netConn: netConn, rw: rw, isClient: true}, nil
}

func computeAcceptKey(key string) string {
	h := sha1.Sum([]byte(key + wsGUID))
	return base64.StdEncoding.EncodeToString(h[:])
}

// SetReadDeadline configures read timeout on the underlying connection.
func (c *Conn) SetReadDeadline(t time.Time) error {
	return c.netConn.SetReadDeadline(t)
}

// ReadFrame reads a single WebSocket frame (text, ping, pong, or close).
func (c *Conn) ReadFrame() (byte, []byte, error) {
	var hdr [2]byte
	if _, err := io.ReadFull(c.rw, hdr[:]); err != nil {
		return 0, nil, err
	}
	opcode := hdr[0] & 0x0F
	masked := (hdr[1] & 0x80) != 0
	length := uint64(hdr[1] & 0x7F)

	// RFC 6455 §5.1: server must reject unmasked client frames.
	if !c.isClient && !masked {
		return 0, nil, errors.New("client frame must be masked")
	}
	// RFC 6455 §5.5: control frames must have payload length <= 125.
	if opcode >= 0x8 && length > 125 {
		return 0, nil, errors.New("control frame payload exceeds 125 bytes")
	}

	switch length {
	case 126:
		var ext [2]byte
		if _, err := io.ReadFull(c.rw, ext[:]); err != nil {
			return 0, nil, err
		}
		length = uint64(binary.BigEndian.Uint16(ext[:]))
	case 127:
		var ext [8]byte
		if _, err := io.ReadFull(c.rw, ext[:]); err != nil {
			return 0, nil, err
		}
		length = binary.BigEndian.Uint64(ext[:])
	}
	if length > maxFrameSize {
		return 0, nil, errors.New("websocket frame exceeds max size")
	}

	var maskKey [4]byte
	if masked {
		if _, err := io.ReadFull(c.rw, maskKey[:]); err != nil {
			return 0, nil, err
		}
	}

	payload := make([]byte, length)
	if _, err := io.ReadFull(c.rw, payload); err != nil {
		return 0, nil, err
	}
	if masked {
		for i := range payload {
			payload[i] ^= maskKey[i%4]
		}
	}
	return opcode, payload, nil
}

// WriteFrame writes a WebSocket frame safely under mutex with bounded write deadline.
func (c *Conn) WriteFrame(opcode byte, payload []byte) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()

	_ = c.netConn.SetWriteDeadline(time.Now().Add(defaultWriteTTL))
	defer func() { _ = c.netConn.SetWriteDeadline(time.Time{}) }()

	var head [14]byte
	head[0] = 0x80 | (opcode & 0x0F)
	n := len(payload)
	idx := 2
	maskBit := byte(0)
	if c.isClient {
		maskBit = 0x80
	}

	switch {
	case n < 126:
		head[1] = maskBit | byte(n)
	case n <= 65535:
		head[1] = maskBit | 126
		binary.BigEndian.PutUint16(head[2:4], uint16(n))
		idx = 4
	default:
		head[1] = maskBit | 127
		binary.BigEndian.PutUint64(head[2:10], uint64(n))
		idx = 10
	}

	outPayload := payload
	if c.isClient {
		var maskKey [4]byte
		_, _ = rand.Read(maskKey[:])
		copy(head[idx:idx+4], maskKey[:])
		idx += 4
		outPayload = make([]byte, n)
		for i := 0; i < n; i++ {
			outPayload[i] = payload[i] ^ maskKey[i%4]
		}
	}

	if _, err := c.rw.Write(head[:idx]); err != nil {
		return err
	}
	if n > 0 {
		if _, err := c.rw.Write(outPayload); err != nil {
			return err
		}
	}
	return c.rw.Flush()
}

// WriteJSON marshals v as JSON and writes a Text frame.
func (c *Conn) WriteJSON(v any) error {
	raw, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return c.WriteFrame(OpText, raw)
}

// Close sends a best-effort close frame (with short deadline) and closes the underlying TCP connection.
func (c *Conn) Close() error {
	_ = c.netConn.SetWriteDeadline(time.Now().Add(300 * time.Millisecond))
	_ = c.WriteFrame(OpClose, nil)
	return c.netConn.Close()
}
