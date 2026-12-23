package adapter

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os/exec"
	"sync"
	"sync/atomic"
)

// NotificationHandler receives unsolicited JSON-RPC notifications (e.g. turn/delta).
type NotificationHandler func(method string, params json.RawMessage)

// ServerRequestHandler receives server-initiated JSON-RPC requests (e.g. approval prompts) that require a response.
type ServerRequestHandler func(id json.RawMessage, method string, params json.RawMessage)

type rpcRequest struct {
	JSONRPC string `json:"jsonrpc"`
	ID      int64  `json:"id,omitempty"`
	Method  string `json:"method"`
	Params  any    `json:"params,omitempty"`
}

type rpcResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  any             `json:"result,omitempty"`
	Error   *rpcError       `json:"error,omitempty"`
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

func (e *rpcError) Error() string {
	return fmt.Sprintf("json-rpc error %d: %s", e.Code, e.Message)
}

type rpcInbound struct {
	ID     json.RawMessage `json:"id,omitempty"`
	Method string          `json:"method,omitempty"`
	Params json.RawMessage `json:"params,omitempty"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  *rpcError       `json:"error,omitempty"`
}

type notifyItem struct {
	method string
	params json.RawMessage
}

// CodexClient communicates with `codex app-server` via JSON-RPC over stdio.
// Note: As verified in M0, codex-cli 0.179.0 omits "jsonrpc":"2.0" on responses; we parse by ID/Method.
type CodexClient struct {
	cmd     *exec.Cmd
	stdin   io.WriteCloser
	writeMu sync.Mutex

	nextID   atomic.Int64
	pendMu   sync.Mutex
	pending  map[int64]chan rpcInbound
	notifyCh chan notifyItem

	reqHandlerMu    sync.RWMutex
	onServerRequest ServerRequestHandler

	readDone   chan struct{}
	notifyDone chan struct{}
	waitDone   chan struct{}
	closed     atomic.Bool
}

// StartCodexAppServer launches `codex app-server` and begins streaming JSON-RPC frames.
func StartCodexAppServer(ctx context.Context, codexBin string, onNotify NotificationHandler) (*CodexClient, error) {
	if codexBin == "" {
		codexBin = "codex"
	}
	cmd := exec.CommandContext(ctx, codexBin, "app-server")
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		return nil, err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		_ = stdin.Close()
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		return nil, err
	}

	// Drain stderr to logs so startup/runtime diagnostics are visible and never block child writes.
	go func() {
		buf := make([]byte, 4096)
		for {
			n, rerr := stderr.Read(buf)
			if n > 0 {
				log.Printf("[codex app-server stderr] %s", string(buf[:n]))
			}
			if rerr != nil {
				return
			}
		}
	}()

	return newCodexClientWithPipes(cmd, stdin, stdout, onNotify), nil
}

// newCodexClientWithPipes enables deterministic unit testing with in-memory io.Pipe.
func newCodexClientWithPipes(cmd *exec.Cmd, stdin io.WriteCloser, stdout io.Reader, onNotify NotificationHandler) *CodexClient {
	c := &CodexClient{
		cmd:        cmd,
		stdin:      stdin,
		pending:    make(map[int64]chan rpcInbound),
		notifyCh:   make(chan notifyItem, 128),
		readDone:   make(chan struct{}),
		notifyDone: make(chan struct{}),
		waitDone:   make(chan struct{}),
	}

	// Dispatch notifications on a separate goroutine so slow handlers never stall JSON-RPC reads.
	go func() {
		defer close(c.notifyDone)
		for item := range c.notifyCh {
			if onNotify != nil {
				onNotify(item.method, item.params)
			}
		}
	}()

	go c.readLoop(stdout)

	// Reap child process only AFTER readLoop finishes reading stdout to avoid Wait/pipe race and zombies.
	go func() {
		defer close(c.waitDone)
		<-c.readDone
		if c.cmd != nil {
			_ = c.cmd.Wait()
		}
	}()

	return c
}

// SetServerRequestHandler registers a callback for server-initiated JSON-RPC requests (e.g. approvals).
func (c *CodexClient) SetServerRequestHandler(fn ServerRequestHandler) {
	c.reqHandlerMu.Lock()
	c.onServerRequest = fn
	c.reqHandlerMu.Unlock()
}

func (c *CodexClient) readLoop(r io.Reader) {
	defer func() {
		close(c.notifyCh)
		close(c.readDone)
		c.failAllPending(io.EOF)
	}()

	// Stream-decode JSON objects without an arbitrary 8MB single-line scanner cap.
	dec := json.NewDecoder(r)
	for {
		var msg rpcInbound
		if err := dec.Decode(&msg); err != nil {
			return
		}
		hasID := len(msg.ID) > 0 && string(msg.ID) != "null"
		if hasID && msg.Method != "" {
			// Server-initiated JSON-RPC request (e.g. item/commandExecution/requestApproval).
			c.reqHandlerMu.RLock()
			handler := c.onServerRequest
			c.reqHandlerMu.RUnlock()
			if handler != nil {
				idCopy := append(json.RawMessage(nil), msg.ID...)
				paramsCopy := append(json.RawMessage(nil), msg.Params...)
				go handler(idCopy, msg.Method, paramsCopy)
			}
			continue
		}
		if hasID {
			var numID int64
			if json.Unmarshal(msg.ID, &numID) == nil {
				c.pendMu.Lock()
				ch, ok := c.pending[numID]
				if ok {
					delete(c.pending, numID)
				}
				c.pendMu.Unlock()
				if ok {
					ch <- msg
					close(ch)
				}
			}
			continue
		}
		if msg.Method != "" {
			select {
			case c.notifyCh <- notifyItem{method: msg.Method, params: msg.Params}:
			default:
				// Drop oldest/overflow notification instead of blocking stdout reads.
			}
		}
	}
}

func (c *CodexClient) failAllPending(err error) {
	c.pendMu.Lock()
	defer c.pendMu.Unlock()
	for id, ch := range c.pending {
		ch <- rpcInbound{Error: &rpcError{Code: -32000, Message: err.Error()}}
		close(ch)
		delete(c.pending, id)
	}
}

func (c *CodexClient) sendRaw(req rpcRequest) error {
	raw, err := json.Marshal(req)
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	_, err = c.stdin.Write(raw)
	return err
}

// Call sends a JSON-RPC request and waits for the matching response or context cancellation.
func (c *CodexClient) Call(ctx context.Context, method string, params any) (json.RawMessage, error) {
	if c.closed.Load() {
		return nil, errors.New("codex client closed")
	}
	id := c.nextID.Add(1)
	ch := make(chan rpcInbound, 1)

	c.pendMu.Lock()
	c.pending[id] = ch
	c.pendMu.Unlock()

	if err := c.sendRaw(rpcRequest{JSONRPC: "2.0", ID: id, Method: method, Params: params}); err != nil {
		c.pendMu.Lock()
		delete(c.pending, id)
		c.pendMu.Unlock()
		return nil, err
	}

	select {
	case <-ctx.Done():
		c.pendMu.Lock()
		delete(c.pending, id)
		c.pendMu.Unlock()
		return nil, ctx.Err()
	case resp := <-ch:
		if resp.Error != nil {
			return nil, resp.Error
		}
		return resp.Result, nil
	}
}

// Notify sends a fire-and-forget JSON-RPC notification (no ID).
func (c *CodexClient) Notify(method string, params any) error {
	return c.sendRaw(rpcRequest{JSONRPC: "2.0", Method: method, Params: params})
}

// Respond sends a JSON-RPC response to a server-initiated request (such as an approval prompt).
func (c *CodexClient) Respond(id json.RawMessage, result any) error {
	if c.closed.Load() {
		return errors.New("codex client closed")
	}
	raw, err := json.Marshal(rpcResponse{JSONRPC: "2.0", ID: id, Result: result})
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	_, err = c.stdin.Write(raw)
	return err
}

// Initialize performs the standard Codex App Server handshake.
func (c *CodexClient) Initialize(ctx context.Context, clientName, version string) (json.RawMessage, error) {
	res, err := c.Call(ctx, "initialize", map[string]any{
		"clientInfo": map[string]string{
			"name":    clientName,
			"version": version,
		},
	})
	if err != nil {
		return nil, err
	}
	if err := c.Notify("initialized", map[string]any{}); err != nil {
		return nil, err
	}
	return res, nil
}

// ListThreads queries recent Codex threads.
func (c *CodexClient) ListThreads(ctx context.Context, limit int) (json.RawMessage, error) {
	if limit <= 0 {
		limit = 20
	}
	return c.Call(ctx, "thread/list", map[string]any{"limit": limit})
}

// ListSkills queries available Codex skills.
func (c *CodexClient) ListSkills(ctx context.Context) (json.RawMessage, error) {
	return c.Call(ctx, "skills/list", map[string]any{})
}

// ListModels queries the host's configured models and supported reasoning efforts.
func (c *CodexClient) ListModels(ctx context.Context) (json.RawMessage, error) {
	return c.Call(ctx, "model/list", map[string]any{})
}

// ReadConfig reads the host Codex configuration (default model, reasoning effort, provider).
func (c *CodexClient) ReadConfig(ctx context.Context) (json.RawMessage, error) {
	return c.Call(ctx, "config/read", map[string]any{})
}

// ListMCPServers queries host MCP server runtime statuses.
func (c *CodexClient) ListMCPServers(ctx context.Context) (json.RawMessage, error) {
	return c.Call(ctx, "mcpServerStatus/list", map[string]any{})
}

// ReloadMCPServers asks codex app-server to reload MCP server configuration.
func (c *CodexClient) ReloadMCPServers(ctx context.Context) (json.RawMessage, error) {
	return c.Call(ctx, "config/mcpServer/reload", map[string]any{})
}

// ReadThread fetches full turns and items for an existing Codex thread.
func (c *CodexClient) ReadThread(ctx context.Context, threadID string) (json.RawMessage, error) {
	return c.Call(ctx, "thread/read", map[string]any{
		"threadId":     threadID,
		"includeTurns": true,
	})
}

// ResumeThread loads an existing persisted Codex thread into app-server memory before turn/start.
func (c *CodexClient) ResumeThread(ctx context.Context, threadID string) (json.RawMessage, error) {
	return c.Call(ctx, "thread/resume", map[string]any{
		"threadId": threadID,
	})
}

// ForkThread forks an existing Codex thread into a new independent thread.
func (c *CodexClient) ForkThread(ctx context.Context, threadID, cwd, model, approvalPolicy, sandboxMode string) (json.RawMessage, error) {
	params := map[string]any{
		"threadId": threadID,
	}
	if cwd != "" {
		params["cwd"] = cwd
	}
	if model != "" {
		params["model"] = model
	}
	if approvalPolicy != "" {
		params["approvalPolicy"] = approvalPolicy
	}
	if sandboxMode != "" {
		params["sandbox"] = sandboxMode
	}
	return c.Call(ctx, "thread/fork", params)
}

// StartThread creates a new Codex thread in cwd.
func (c *CodexClient) StartThread(ctx context.Context, cwd, model, effort, approvalPolicy, sandboxMode string) (json.RawMessage, error) {
	params := map[string]any{}
	if cwd != "" {
		params["cwd"] = cwd
	}
	if model != "" {
		params["model"] = model
	}
	if effort != "" {
		params["reasoningEffort"] = effort
	}
	if approvalPolicy != "" {
		params["approvalPolicy"] = approvalPolicy
	}
	if sandboxMode != "" {
		params["sandbox"] = sandboxMode
	}
	return c.Call(ctx, "thread/start", params)
}

// SkillInput attaches a structured Codex skill invocation to turn/start input.
type SkillInput struct {
	Name string
	Path string
}

// StartTurn sends a user message turn (and optional structured skill references) into an existing Codex thread.
func (c *CodexClient) StartTurn(ctx context.Context, threadID, text, model, effort, approvalPolicy string, sandboxPolicy any, skills ...SkillInput) (json.RawMessage, error) {
	inputs := []map[string]any{
		{"type": "text", "text": text},
	}
	for _, sk := range skills {
		if sk.Name != "" && sk.Path != "" {
			inputs = append(inputs, map[string]any{
				"type": "skill",
				"name": sk.Name,
				"path": sk.Path,
			})
		}
	}
	params := map[string]any{
		"threadId": threadID,
		"input":    inputs,
	}
	if model != "" {
		params["model"] = model
	}
	if effort != "" {
		params["reasoningEffort"] = effort
	}
	if approvalPolicy != "" {
		params["approvalPolicy"] = approvalPolicy
	}
	if sandboxPolicy != nil {
		params["sandboxPolicy"] = sandboxPolicy
	}
	return c.Call(ctx, "turn/start", params)
}

// InterruptTurn interrupts an in-progress Codex turn.
func (c *CodexClient) InterruptTurn(ctx context.Context, threadID, turnID string) (json.RawMessage, error) {
	params := map[string]any{"threadId": threadID}
	if turnID != "" {
		params["turnId"] = turnID
	}
	return c.Call(ctx, "turn/interrupt", params)
}

// Close shuts down the stdio pipe, terminates the child process, and waits cleanly for goroutines and process reaping.
func (c *CodexClient) Close() error {
	if !c.closed.CompareAndSwap(false, true) {
		return nil
	}
	_ = c.stdin.Close()
	if c.cmd != nil && c.cmd.Process != nil {
		_ = c.cmd.Process.Kill()
	}
	<-c.waitDone
	<-c.notifyDone
	return nil
}

// CodexBridge manages a lazily initialized CodexClient instance for agentd.
type CodexBridge struct {
	mu              sync.Mutex
	bin             string
	client          *CodexClient
	initInfo        json.RawMessage
	onNotify        NotificationHandler
	onServerRequest ServerRequestHandler
}

// NewCodexBridge creates a lazy bridge to `codex app-server`.
func NewCodexBridge(bin string, onNotify NotificationHandler) *CodexBridge {
	if bin == "" {
		bin = "codex"
	}
	return &CodexBridge{bin: bin, onNotify: onNotify}
}

// SetServerRequestHandler wires server-initiated JSON-RPC requests (e.g. real Codex approval prompts).
func (b *CodexBridge) SetServerRequestHandler(fn ServerRequestHandler) {
	b.mu.Lock()
	b.onServerRequest = fn
	c := b.client
	b.mu.Unlock()
	if c != nil {
		c.SetServerRequestHandler(fn)
	}
}

// EnsureStarted starts and handshakes `codex app-server` if not already running.
func (b *CodexBridge) EnsureStarted(ctx context.Context) (*CodexClient, json.RawMessage, error) {
	b.mu.Lock()
	defer b.mu.Unlock()

	if b.client != nil && !b.client.closed.Load() {
		return b.client, b.initInfo, nil
	}
	// Use background context for long-lived child process; request ctx only bounds handshake.
	client, err := StartCodexAppServer(context.Background(), b.bin, b.onNotify)
	if err != nil {
		return nil, nil, err
	}
	if b.onServerRequest != nil {
		client.SetServerRequestHandler(b.onServerRequest)
	}
	info, err := client.Initialize(ctx, "codex-remote", "0.1.0")
	if err != nil {
		_ = client.Close()
		return nil, nil, err
	}
	b.client = client
	b.initInfo = info
	return b.client, b.initInfo, nil
}

// Close shuts down the managed Codex App Server child process if running.
func (b *CodexBridge) Close() error {
	b.mu.Lock()
	c := b.client
	b.client = nil
	b.mu.Unlock()
	if c != nil {
		return c.Close()
	}
	return nil
}
