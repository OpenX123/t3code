package main

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"sync/atomic"
	"testing"
	"time"
)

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
