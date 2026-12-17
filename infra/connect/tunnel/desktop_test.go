package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/hashicorp/yamux"
)

type handshakeTransport func(*http.Request) (*http.Response, error)

func (f handshakeTransport) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func TestRelayHandshakeReportsStageAndHasDeadline(t *testing.T) {
	original := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = original })
	authRetryWait = 0
	t.Cleanup(func() { authRetryWait = 6 * time.Second })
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
			b := bridge{name: "private-host", token: strings.TrimPrefix(testToken("t3-desktop", "s"), "Bearer ")}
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

func TestRenewRelayTokenRetriesTransientFailures(t *testing.T) {
	statuses := []int{0, http.StatusServiceUnavailable, http.StatusTooManyRequests, http.StatusRequestTimeout, http.StatusNoContent}
	var attempts atomic.Int32
	relay := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.Header.Get("Authorization") != "Bearer refreshed" {
			t.Error("renewal must use the refreshed token in a POST request")
		}
		attempt := int(attempts.Add(1)) - 1
		if attempt >= len(statuses) {
			t.Error("renewal retried after success")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		status := statuses[attempt]
		if status == 0 {
			// Close the connection before sending a response to simulate a transport failure.
			connection, _, err := http.NewResponseController(w).Hijack()
			if err != nil {
				t.Error(err)
				return
			}
			connection.Close()
			return
		}
		w.WriteHeader(status)
	}))
	defer relay.Close()

	renewRelayToken(t.Context(), relay.URL, "refreshed", time.Millisecond)
	if got := attempts.Load(); got != int32(len(statuses)) {
		t.Fatalf("renewal attempts = %d, want %d", got, len(statuses))
	}
}

func TestRenewRelayTokenStopsAtTerminalResponseOrRetryLimit(t *testing.T) {
	for _, test := range []struct {
		status int
		want   int32
	}{
		{http.StatusBadRequest, 1},
		{http.StatusUnauthorized, 1},
		{http.StatusForbidden, 1},
		{http.StatusBadGateway, 5},
	} {
		t.Run(strconv.Itoa(test.status), func(t *testing.T) {
			var attempts atomic.Int32
			relay := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				attempts.Add(1)
				w.WriteHeader(test.status)
			}))
			defer relay.Close()

			renewRelayToken(t.Context(), relay.URL, "refreshed", time.Millisecond)
			if got := attempts.Load(); got != test.want {
				t.Fatalf("renewal attempts = %d, want %d", got, test.want)
			}
		})
	}
}

func TestRefreshSupersedesPendingRenewal(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	requests := make(chan string, 4)
	relay := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		token := r.Header.Get("Authorization")
		requests <- token
		if token == "Bearer old" {
			select {
			case <-r.Context().Done():
			case <-ctx.Done():
			}
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer relay.Close()
	waitForRequest := func(want string) {
		t.Helper()
		select {
		case got := <-requests:
			if got != want {
				t.Fatalf("renewal token = %q, want %q", got, want)
			}
		case <-ctx.Done():
			t.Fatalf("no renewal received for %q", want)
		}
	}
	b := bridge{}
	b.refresh(ctx, relay.URL, "old")
	waitForRequest("Bearer old")
	b.refresh(ctx, relay.URL, "latest")
	if got := b.headers().Get("Authorization"); got != "Bearer latest" {
		t.Fatalf("connection token = %q, want latest token", got)
	}
	waitForRequest("Bearer latest")
}

func TestForwardReusesOneRelaySocketAndFallsBackOnOldRelay(t *testing.T) {
	const id = "33333333-3333-4333-b333-333333333333"
	for _, tc := range []struct {
		name       string
		oldRelay   bool
		wantDials  int64
		wantRoutes string
	}{{"mux", false, 1, "mux"}, {"old-relay", true, 4, "connect"}} {
		t.Run(tc.name, func(t *testing.T) {
			var identityChecks atomic.Int64
			auth := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				identityChecks.Add(1)
				fmt.Fprint(w, `{"sub":"account"}`)
			}))
			defer auth.Close()
			r := testRelay(t, auth.URL)
			var routes atomic.Value
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
				if tc.oldRelay && q.URL.Path == "/connect/mux" {
					http.NotFound(w, q)
					return
				}
				routes.Store(q.URL.Path)
				r.ServeHTTP(w, q)
			}))
			defer srv.Close()
			redirectRelay(t, srv.URL)
			backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
				fmt.Fprint(w, q.URL.Path)
			}))
			defer backend.Close()
			attachHost(t, r, id, backend.Listener.Addr().String())
			l, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			defer l.Close()
			b := bridge{token: strings.TrimPrefix(testToken("t3-desktop", "local"), "Bearer ")}
			ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
			defer cancel()
			go b.forward(ctx, id, l)
			for i := range 4 {
				path := "/req-" + strconv.Itoa(i)
				if got, err := fetchClosed(ctx, l, path); err != nil || got != path {
					t.Fatalf("第 %d 次转发失败：%q %v", i, got, err)
				}
			}
			if got := identityChecks.Load(); got != tc.wantDials {
				t.Fatalf("中继身份校验 %d 次，期望 %d 次", got, tc.wantDials)
			}
			if got := routes.Load(); got != "/connect/"+tc.wantRoutes {
				t.Fatalf("最后一次中继路由为 %v", got)
			}
		})
	}
}

func TestDialWaitsForFreshTokenInsteadOfFailing(t *testing.T) {
	const id = "44444444-4444-4444-b444-444444444444"
	fresh := strings.TrimPrefix(testToken("t3-desktop", "fresh"), "Bearer ")
	var denied atomic.Int64
	auth := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
		if q.Header.Get("Authorization") != "Bearer "+fresh {
			denied.Add(1)
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		fmt.Fprint(w, `{"sub":"account"}`)
	}))
	defer auth.Close()
	r := testRelay(t, auth.URL)
	srv := httptest.NewServer(r)
	defer srv.Close()
	redirectRelay(t, srv.URL)
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
		fmt.Fprint(w, q.URL.Path)
	}))
	defer backend.Close()
	attachHost(t, r, id, backend.Listener.Addr().String())
	renewed := make(chan struct{})
	renew := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))
	defer renew.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	for _, tc := range []struct{ name, start string }{
		{"expired", strings.TrimPrefix(expiredToken(), "Bearer ")},
		{"cold-start", ""},
		{"rejected", strings.TrimPrefix(testToken("t3-desktop", "revoked"), "Bearer ")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			denied.Store(0)
			b := bridge{token: tc.start}
			l, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			defer l.Close()
			go b.forward(ctx, id, l)
			go func() {
				<-renewed
				b.refresh(ctx, renew.URL, fresh)
			}()
			result := make(chan error, 1)
			go func() {
				got, err := fetchClosed(ctx, l, "/after-refresh")
				if err == nil && got != "/after-refresh" {
					err = fmt.Errorf("unexpected body %q", got)
				}
				result <- err
			}()
			time.Sleep(50 * time.Millisecond)
			renewed <- struct{}{}
			if err := <-result; err != nil {
				t.Fatalf("刷新凭据后连接应直接成功：%v", err)
			}
			want := int64(0)
			if tc.name == "rejected" {
				want = 1
			}
			if got := denied.Load(); got != want {
				t.Fatalf("中继拒绝了 %d 次旧凭据，期望 %d 次", got, want)
			}
		})
	}
}

func expiredToken() string {
	b, _ := json.Marshal(claims{SID: "old", Client: "t3-desktop", Exp: time.Now().Add(-time.Minute).Unix()})
	return "Bearer test." + base64.RawURLEncoding.EncodeToString(b) + ".test"
}

func redirectRelay(t *testing.T, target string) {
	t.Helper()
	dst, err := url.Parse(target)
	if err != nil {
		t.Fatal(err)
	}
	original := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = original })
	http.DefaultTransport = handshakeTransport(func(req *http.Request) (*http.Response, error) {
		if req.URL.Host == "relay.artai.top" {
			req = req.Clone(req.Context())
			req.URL.Scheme, req.URL.Host, req.Host = dst.Scheme, dst.Host, dst.Host
		}
		return original.RoundTrip(req)
	})
}

func attachHost(t *testing.T, r *relay, id, backend string) {
	t.Helper()
	host := bridge{backend: backend}
	a, b := net.Pipe()
	server, err := yamux.Server(a, nil)
	if err != nil {
		t.Fatal(err)
	}
	session, err := yamux.Client(b, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { server.Close(); session.Close() })
	go func() {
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
}

func fetchClosed(ctx context.Context, l net.Listener, path string) (string, error) {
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
