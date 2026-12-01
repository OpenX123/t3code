package main

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/hashicorp/yamux"
)

type handshakeTransport func(*http.Request) (*http.Response, error)

func (f handshakeTransport) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func TestRelayHandshakeReportsStageAndHasDeadline(t *testing.T) {
	original := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = original })
	for _, tc := range []struct {
		status int
		code   string
	}{{401, "relay-auth"}, {403, "relay-denied"}, {404, "device-offline"}, {429, "relay-busy"}, {503, "relay-unavailable"}} {
		t.Run(tc.code, func(t *testing.T) {
			http.DefaultTransport = handshakeTransport(func(req *http.Request) (*http.Response, error) {
				if _, bounded := req.Context().Deadline(); !bounded {
					t.Error("中继握手没有超时，网络停滞会一直占用配对请求")
				}
				return &http.Response{StatusCode: tc.status, Status: fmt.Sprint(tc.status), Header: http.Header{}, Body: io.NopCloser(strings.NewReader("private response"))}, nil
			})
			b := bridge{name: "private-host"}
			_, err := b.dial(context.Background(), "connect", "private-device")
			if err == nil || err.Error() != tc.code {
				t.Fatalf("中继应返回脱敏阶段 %s", tc.code)
			}
		})
	}
}

func TestForwardRestoresSameListenerAfterHostReconnects(t *testing.T) {
	const id = "11111111-1111-4111-b111-111111111111"
	auth := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		fmt.Fprint(w, `{"sub":"account"}`)
	}))
	defer auth.Close()
	r := testRelay(t, auth.URL)
	srv := httptest.NewServer(r)
	defer srv.Close()
	dst, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	original := http.DefaultTransport
	defer func() { http.DefaultTransport = original }()
	http.DefaultTransport = handshakeTransport(func(req *http.Request) (*http.Response, error) {
		if req.URL.Host == "relay.artai.top" {
			req = req.Clone(req.Context())
			req.URL.Scheme, req.URL.Host, req.Host = dst.Scheme, dst.Host, dst.Host
		}
		return original.RoundTrip(req)
	})
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
		fmt.Fprint(w, q.URL.Path)
	}))
	defer backend.Close()
	host := bridge{backend: backend.Listener.Addr().String()}
	register := func() *yamux.Session {
		a, b := net.Pipe()
		server, err := yamux.Server(a, nil)
		if err != nil {
			t.Fatal(err)
		}
		session, err := yamux.Client(b, nil)
		if err != nil {
			t.Fatal(err)
		}
		go func() {
			defer server.Close()
			for {
				stream, err := server.Accept()
				if err != nil {
					return
				}
				go host.serve(stream)
			}
		}()
		r.mu.Lock()
		r.devices["account"] = map[string]*device{id: {ID: id, session: session}}
		r.mu.Unlock()
		return session
	}
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	b := bridge{token: strings.TrimPrefix(testToken("t3-desktop", "local"), "Bearer ")}
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	go b.forward(ctx, id, l)
	read := func(path string) (string, error) {
		req, err := http.NewRequestWithContext(ctx, "GET", "http://"+l.Addr().String()+path, nil)
		if err != nil {
			return "", err
		}
		req.Close = true
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			return "", err
		}
		defer res.Body.Close()
		body, err := io.ReadAll(res.Body)
		return string(body), err
	}
	first := register()
	if got, err := read("/first"); err != nil || got != "/first" {
		t.Fatalf("首次转发失败：%v", err)
	}
	r.mu.Lock()
	delete(r.devices["account"], id)
	r.mu.Unlock()
	first.Close()
	if _, err := read("/offline"); err == nil {
		t.Fatal("离线时仍可转发")
	}
	second := register()
	defer second.Close()
	if got, err := read("/after-reconnect"); err != nil || got != "/after-reconnect" {
		t.Fatalf("同一监听端口未恢复：%v", err)
	}
}

func TestForgetClosesOnlySelectedDeviceListener(t *testing.T) {
	b := bridge{listeners: make(map[string]net.Listener)}
	for _, id := range []string{"first", "second"} {
		l, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { l.Close() })
		b.listeners[id] = l
	}
	old := b.listeners["first"].Addr().String()
	b.forget("first")
	b.forget("first")
	if len(b.listeners) != 1 || b.listeners["second"] == nil {
		t.Fatal("应保留另一台设备")
	}
	if c, err := net.DialTimeout("tcp", old, time.Second); err == nil {
		c.Close()
		t.Fatal("旧路由仍然接受连接")
	}
	c, err := net.DialTimeout("tcp", b.listeners["second"].Addr().String(), time.Second)
	if err != nil {
		t.Fatal(err)
	}
	c.Close()
}
