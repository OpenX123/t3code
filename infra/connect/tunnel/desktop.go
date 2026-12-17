package main

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"github.com/hashicorp/yamux"
)

const relayOrigin = "https://relay.artai.top"

type relayIssue string

func (code relayIssue) Error() string { return string(code) }

type bridge struct {
	token, id, name, backend string
	mu                       sync.Mutex
	listeners                map[string]net.Listener
	routeIssues              map[string]string
	renewMu                  sync.Mutex
	renewCancel              context.CancelFunc
	mintMu                   sync.Mutex
	grants                   map[uint64]chan string
	nextReq                  uint64
	tokenChanged             chan struct{}
	muxMu                    sync.Mutex
	muxes                    map[string]*muxEntry
	muxRetryAt               atomic.Int64
}
type command struct {
	Op, Token, ID, Name, Backend, Credential string
	Routes                                   map[string]int
	Req                                      uint64
}

var outputMu sync.Mutex

func emit(event any) {
	outputMu.Lock()
	defer outputMu.Unlock()
	json.NewEncoder(os.Stdout).Encode(event)
}
func (b *bridge) headers() http.Header {
	b.mu.Lock()
	defer b.mu.Unlock()
	h := http.Header{}
	h.Set("Authorization", "Bearer "+b.token)
	return h
}

var tokenWait, authRetryWait = 10 * time.Second, 6 * time.Second

func tokenFresh(token string) bool {
	if token == "" {
		return false
	}
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return true
	}
	var cl claims
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil || json.Unmarshal(payload, &cl) != nil || cl.Exp == 0 {
		return true
	}
	return time.Until(time.Unix(cl.Exp, 0)) > 5*time.Second
}

func (b *bridge) setToken(token string) {
	b.token = token
	if b.tokenChanged != nil {
		close(b.tokenChanged)
	}
	b.tokenChanged = make(chan struct{})
}

// 手机从后台回来或冷启动时 access token 往往刚过期，刷新只需一次 SSO 往返。
// 连接先等新凭据，避免直接失败后进入客户端的秒级退避。
func (b *bridge) awaitToken(ctx context.Context, stale string, limit time.Duration) string {
	b.mu.Lock()
	if b.tokenChanged == nil {
		b.tokenChanged = make(chan struct{})
	}
	current, changed := b.token, b.tokenChanged
	b.mu.Unlock()
	if current != stale {
		return current
	}
	timer := time.NewTimer(limit)
	defer timer.Stop()
	select {
	case <-changed:
	case <-timer.C:
	case <-ctx.Done():
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.token
}

func renewRelayToken(ctx context.Context, endpoint, token string, delay time.Duration) {
	const maxAttempts = 5
	for attempt := range maxAttempts {
		if ctx.Err() != nil {
			return
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, nil)
		if err != nil {
			return
		}
		req.Header.Set("Authorization", "Bearer "+token)
		if res, err := client.Do(req); err == nil {
			res.Body.Close()
			status := res.StatusCode
			if status != http.StatusRequestTimeout && status != http.StatusTooManyRequests &&
				(status < 500 || status >= 600) {
				return
			}
		}
		if attempt == maxAttempts-1 {
			return
		}

		select {
		case <-ctx.Done():
			return
		case <-time.After(delay):
			delay = min(8*time.Second, delay*2)
		}
	}
}

func (b *bridge) refresh(ctx context.Context, endpoint, token string) {
	b.mu.Lock()
	b.setToken(token)
	if b.renewCancel != nil {
		b.renewCancel()
	}
	renewCtx, cancel := context.WithCancel(ctx)
	b.renewCancel = cancel
	b.mu.Unlock()

	go func() {
		defer cancel()
		b.renewMu.Lock()
		defer b.renewMu.Unlock()
		renewRelayToken(renewCtx, endpoint, token, time.Second)
	}()
}

func (b *bridge) dial(ctx context.Context, route, id string) (net.Conn, error) {
	b.mu.Lock()
	token := b.token
	b.mu.Unlock()
	if !tokenFresh(token) {
		token = b.awaitToken(ctx, token, tokenWait)
	}
	conn, err := b.dialOnce(ctx, route, id)
	if err == relayIssue("relay-auth") && b.awaitToken(ctx, token, authRetryWait) != token {
		conn, err = b.dialOnce(ctx, route, id)
	}
	return conn, err
}

func (b *bridge) dialOnce(ctx context.Context, route, id string) (net.Conn, error) {
	u := "wss://relay.artai.top/connect/" + route + "?" + url.Values{"id": {id}, "name": {b.name}}.Encode()
	ws, res, err := websocket.Dial(ctx, u, &websocket.DialOptions{HTTPHeader: b.headers(), HTTPClient: client})
	if err != nil {
		if res != nil {
			if route == "mux" && res.StatusCode == http.StatusNotFound && res.Header.Get(muxHeader) == "" {
				return nil, relayIssue("relay-no-mux")
			}
			switch res.StatusCode {
			case http.StatusUnauthorized:
				return nil, relayIssue("relay-auth")
			case http.StatusForbidden:
				return nil, relayIssue("relay-denied")
			case http.StatusNotFound:
				return nil, relayIssue("device-offline")
			case http.StatusTooManyRequests:
				return nil, relayIssue("relay-busy")
			}
		}
		if errors.Is(err, context.DeadlineExceeded) {
			return nil, relayIssue("relay-timeout")
		}
		return nil, relayIssue("relay-unavailable")
	}
	return websocket.NetConn(ctx, ws, websocket.MessageBinary), nil
}
func (b *bridge) serve(stream net.Conn) {
	defer stream.Close()
	stream.SetReadDeadline(time.Now().Add(10 * time.Second))
	var kind [1]byte
	if _, err := io.ReadFull(stream, kind[:]); err != nil {
		return
	}
	stream.SetReadDeadline(time.Time{})
	switch kind[0] {
	case 'T':
		conn, err := net.DialTimeout("tcp", b.backend, 3*time.Second)
		if err == nil {
			pipe(stream, conn)
		}
	case 'P':
		b.mintMu.Lock()
		if len(b.grants) >= 16 {
			b.mintMu.Unlock()
			return
		}
		b.nextReq++
		req := b.nextReq
		reply := make(chan string, 1)
		b.grants[req] = reply
		b.mintMu.Unlock()
		defer func() { b.mintMu.Lock(); delete(b.grants, req); b.mintMu.Unlock() }()
		emit(map[string]any{"op": "mint", "req": req})
		select {
		case grant := <-reply:
			fmt.Fprintln(stream, grant)
		case <-time.After(12 * time.Second):
		}
	}
}
func (b *bridge) host(ctx context.Context) {
	delay := time.Second
	for ctx.Err() == nil {
		start := time.Now()
		conn, err := b.dial(ctx, "host", b.id)
		if err == nil {
			session, e := yamux.Server(conn, nil)
			if e == nil {
				for {
					stream, e := session.Accept()
					if e != nil {
						break
					}
					go b.serve(stream)
				}
				session.Close()
			}
			conn.Close()
		}
		if time.Since(start) > time.Minute {
			delay = time.Second
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(delay + rand.N(delay)):
			delay = min(30*time.Second, delay*2)
		}
	}
}
func (b *bridge) forget(id string) {
	b.closeMux(id)
	b.mu.Lock()
	defer b.mu.Unlock()
	if listener := b.listeners[id]; listener != nil {
		listener.Close()
		delete(b.listeners, id)
		delete(b.routeIssues, id)
	}
}

func (b *bridge) reportRoute(id string, l net.Listener, err error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.routeIssues == nil || b.listeners[id] != l {
		return
	}
	code := ""
	if err != nil {
		code = err.Error()
	}
	if b.routeIssues[id] != code {
		b.routeIssues[id] = code
		emit(map[string]any{"op": "route-status", "id": id, "code": code})
	}
}

func (b *bridge) forward(ctx context.Context, id string, l net.Listener) {
	for {
		c, e := l.Accept()
		if e != nil {
			return
		}
		go func() {
			defer c.Close()
			s, e := b.open(ctx, id)
			b.reportRoute(id, l, e)
			if e != nil {
				return
			}
			pipe(c, s)
		}()
	}
}
func (b *bridge) pair(ctx context.Context, id string, req uint64) error {
	c, e := b.dial(ctx, "connect", id)
	if e != nil {
		return e
	}
	defer c.Close()
	c.SetDeadline(time.Now().Add(15 * time.Second))
	if _, e = c.Write([]byte("P")); e != nil {
		return relayIssue("relay-unavailable")
	}
	line, e := bufio.NewReader(io.LimitReader(c, 8192)).ReadString('\n')
	if e != nil {
		return relayIssue("pair-unavailable")
	}
	cred := strings.TrimSpace(line)
	if cred == "" {
		return relayIssue("pair-unavailable")
	}
	b.mu.Lock()
	l := b.listeners[id]
	if l == nil {
		l, e = net.Listen("tcp", "127.0.0.1:0")
		if e == nil {
			b.listeners[id] = l
			go b.forward(ctx, id, l)
		}
	}
	b.mu.Unlock()
	if e != nil {
		return relayIssue("listener-unavailable")
	}
	emit(map[string]any{"op": "paired", "req": req, "id": id, "url": "http://" + l.Addr().String() + "/#token=" + url.QueryEscape(cred)})
	return nil
}
func desktop(hosting bool) {
	sc := bufio.NewScanner(os.Stdin)
	if !sc.Scan() {
		return
	}
	var init command
	if json.Unmarshal(sc.Bytes(), &init) != nil {
		return
	}
	host, _, err := net.SplitHostPort(init.Backend)
	if hosting && (err != nil || host != "127.0.0.1") {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	b := bridge{id: init.ID, name: init.Name, token: init.Token, backend: init.Backend, listeners: map[string]net.Listener{}, grants: make(map[uint64]chan string)}
	if hosting {
		b.routeIssues = make(map[string]string)
	}
	for id, port := range init.Routes {
		if port < 1024 || port > 65535 {
			continue
		}
		l, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
		if err == nil {
			b.listeners[id] = l
			emit(map[string]any{"op": "listening", "id": id, "port": port})
			go b.forward(ctx, id, l)
		} else {
			emit(map[string]string{"op": "route-unavailable", "id": id})
		}
	}
	if hosting {
		go b.host(ctx)
	}
	for sc.Scan() {
		var c command
		if json.Unmarshal(sc.Bytes(), &c) != nil {
			continue
		}
		switch c.Op {
		case "refresh":
			b.refresh(ctx, relayOrigin+"/connect/renew", c.Token)
		case "forget":
			b.forget(c.ID)
		case "minted":
			b.mintMu.Lock()
			if reply := b.grants[c.Req]; reply != nil {
				delete(b.grants, c.Req)
				reply <- c.Credential
			}
			b.mintMu.Unlock()
		case "pair":
			go func(id string, req uint64) {
				if err := b.pair(ctx, id, req); err != nil {
					emit(map[string]any{"op": "error", "req": req, "id": id, "code": err.Error()})
				}
			}(c.ID, c.Req)
		}
	}
}

type muxEntry struct {
	mu       sync.Mutex
	session  *yamux.Session
	lastRead *atomic.Int64
}

type activityConn struct {
	net.Conn
	lastRead *atomic.Int64
}

func (c activityConn) Read(p []byte) (int, error) {
	n, err := c.Conn.Read(p)
	if n > 0 {
		c.lastRead.Store(time.Now().UnixNano())
	}
	return n, err
}

const (
	muxIdleProbe  = 5 * time.Second
	muxProbeLimit = 2 * time.Second
	muxIdleClose  = 2 * time.Minute
)

// open 为一条本地 TCP 连接取得到目标设备的数据流，并已写入类型字节。
// 中继不支持复用时回退为每条连接单独握手，十分钟后再尝试复用。
func (b *bridge) open(ctx context.Context, id string) (net.Conn, error) {
	if time.Now().UnixNano() >= b.muxRetryAt.Load() {
		stream, err := b.muxStream(ctx, id)
		if err != relayIssue("relay-no-mux") {
			return stream, err
		}
		b.muxRetryAt.Store(time.Now().Add(10 * time.Minute).UnixNano())
	}
	s, err := b.dial(ctx, "connect", id)
	if err != nil {
		return nil, err
	}
	if _, err = s.Write([]byte("T")); err != nil {
		s.Close()
		return nil, relayIssue("relay-unavailable")
	}
	return s, nil
}

func (b *bridge) muxStream(ctx context.Context, id string) (net.Conn, error) {
	b.muxMu.Lock()
	if b.muxes == nil {
		b.muxes = map[string]*muxEntry{}
	}
	entry := b.muxes[id]
	if entry == nil {
		entry = &muxEntry{}
		b.muxes[id] = entry
	}
	b.muxMu.Unlock()

	entry.mu.Lock()
	defer entry.mu.Unlock()
	for attempt := 0; attempt < 2; attempt++ {
		if entry.session == nil || entry.session.IsClosed() || (attempt == 0 && !entry.alive()) {
			if entry.session != nil {
				entry.session.Close()
			}
			entry.session = nil
			conn, err := b.dial(ctx, "mux", id)
			if err != nil {
				return nil, err
			}
			lastRead := &atomic.Int64{}
			lastRead.Store(time.Now().UnixNano())
			session, err := yamux.Client(activityConn{conn, lastRead}, nil)
			if err != nil {
				conn.Close()
				return nil, relayIssue("relay-unavailable")
			}
			entry.session, entry.lastRead = session, lastRead
			go b.reapMux(id, entry, session)
		}
		stream, err := entry.session.Open()
		if err == nil {
			if _, err = stream.Write([]byte("T")); err == nil {
				return stream, nil
			}
			stream.Close()
		}
		entry.session.Close()
	}
	return nil, relayIssue("relay-unavailable")
}

// 切换网络后旧 WebSocket 可能不报错却已不通。闲置过的复用连接先用一次往返确认存活，
// 失败就立即重建，而不是等 yamux 保活超时。
func (e *muxEntry) alive() bool {
	if time.Since(time.Unix(0, e.lastRead.Load())) < muxIdleProbe {
		return true
	}
	done := make(chan error, 1)
	go func() { _, err := e.session.Ping(); done <- err }()
	select {
	case err := <-done:
		return err == nil
	case <-time.After(muxProbeLimit):
		return false
	}
}

func (b *bridge) reapMux(id string, entry *muxEntry, session *yamux.Session) {
	tick := time.NewTicker(muxIdleClose / 4)
	defer tick.Stop()
	idleSince := time.Now()
	for {
		select {
		case <-session.CloseChan():
			return
		case <-tick.C:
		}
		if session.NumStreams() > 0 {
			idleSince = time.Now()
			continue
		}
		if time.Since(idleSince) >= muxIdleClose {
			entry.mu.Lock()
			if session.NumStreams() == 0 {
				session.Close()
			}
			entry.mu.Unlock()
		}
	}
}

func (b *bridge) closeMux(id string) {
	b.muxMu.Lock()
	entry := b.muxes[id]
	delete(b.muxes, id)
	b.muxMu.Unlock()
	if entry != nil {
		entry.mu.Lock()
		if entry.session != nil {
			entry.session.Close()
		}
		entry.mu.Unlock()
	}
}
