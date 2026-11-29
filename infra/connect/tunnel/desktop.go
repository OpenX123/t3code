package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/hashicorp/yamux"
)

const relayOrigin = "https://relay.artai.top"

type bridge struct {
	token, id, name, backend string
	mu                       sync.Mutex
	listeners                map[string]net.Listener
	mintMu                   sync.Mutex
	grants                   chan string
}
type command struct {
	Op, Token, ID, Name, Backend, Credential string
	Routes                                   map[string]int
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
func (b *bridge) dial(ctx context.Context, route, id string) (net.Conn, error) {
	u := "wss://relay.artai.top/connect/" + route + "?" + url.Values{"id": {id}, "name": {b.name}}.Encode()
	ws, _, err := websocket.Dial(ctx, u, &websocket.DialOptions{HTTPHeader: b.headers()})
	if err != nil {
		return nil, err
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
		defer b.mintMu.Unlock()
		emit(map[string]string{"op": "mint"})
		select {
		case grant := <-b.grants:
			fmt.Fprintln(stream, grant)
		case <-time.After(12 * time.Second):
		}
	}
}
func (b *bridge) host(ctx context.Context) {
	for ctx.Err() == nil {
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
		select {
		case <-ctx.Done():
			return
		case <-time.After(2 * time.Second):
		}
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
			s, e := b.dial(ctx, "connect", id)
			if e != nil {
				return
			}
			defer s.Close()
			if _, e = s.Write([]byte("T")); e == nil {
				pipe(c, s)
			}
		}()
	}
}
func (b *bridge) pair(ctx context.Context, id string) error {
	c, e := b.dial(ctx, "connect", id)
	if e != nil {
		return e
	}
	defer c.Close()
	c.SetDeadline(time.Now().Add(15 * time.Second))
	if _, e = c.Write([]byte("P")); e != nil {
		return e
	}
	line, e := bufio.NewReader(io.LimitReader(c, 8192)).ReadString('\n')
	if e != nil {
		return e
	}
	cred := strings.TrimSpace(line)
	if cred == "" {
		return fmt.Errorf("pair denied")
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
		return e
	}
	emit(map[string]string{"op": "paired", "id": id, "url": "http://" + l.Addr().String() + "/#token=" + url.QueryEscape(cred)})
	return nil
}
func desktop() {
	sc := bufio.NewScanner(os.Stdin)
	if !sc.Scan() {
		return
	}
	var init command
	if json.Unmarshal(sc.Bytes(), &init) != nil {
		return
	}
	host, _, err := net.SplitHostPort(init.Backend)
	if err != nil || host != "127.0.0.1" {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	b := bridge{id: init.ID, name: init.Name, token: init.Token, backend: init.Backend, listeners: map[string]net.Listener{}, grants: make(chan string, 1)}
	for id, port := range init.Routes {
		if port < 1024 || port > 65535 {
			continue
		}
		l, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
		if err == nil {
			b.listeners[id] = l
			go b.forward(ctx, id, l)
		}
	}
	go b.host(ctx)
	for sc.Scan() {
		var c command
		if json.Unmarshal(sc.Bytes(), &c) != nil {
			continue
		}
		switch c.Op {
		case "refresh":
			b.mu.Lock()
			b.token = c.Token
			b.mu.Unlock()
			go func() {
				req, _ := http.NewRequestWithContext(ctx, "POST", relayOrigin+"/connect/renew", nil)
				req.Header = b.headers()
				if res, e := client.Do(req); e == nil {
					res.Body.Close()
				}
			}()
		case "minted":
			select {
			case b.grants <- c.Credential:
			default:
			}
		case "pair":
			go func(id string) {
				if err := b.pair(ctx, id); err != nil {
					emit(map[string]string{"op": "error", "message": "设备配对失败，请重新连接。"})
				}
			}(c.ID)
		}
	}
}
