package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func testToken(client, sid string) string {
	b, _ := json.Marshal(claims{SID: sid, Client: client, Exp: time.Now().Add(time.Hour).Unix()})
	return "Bearer test." + base64.RawURLEncoding.EncodeToString(b) + ".test"
}
func testRelay(t *testing.T, endpoint string) *relay {
	t.Helper()
	reg, err := loadRegistry(filepath.Join(t.TempDir(), "devices.json"))
	if err != nil {
		t.Fatal(err)
	}
	return &relay{leases: map[sessionKey]*lease{}, devices: map[string]map[string]*device{}, registry: reg, userinfo: endpoint, perUser: map[string]int{}, pending: make(chan struct{}, 4)}
}
func checkHTTP(t *testing.T, r *relay, method, path, token string, want int) string {
	t.Helper()
	req := httptest.NewRequest(method, path, nil)
	req.Header.Set("Authorization", token)
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	if w.Code != want {
		t.Fatalf("%s %s: got %d, want %d", method, path, w.Code, want)
	}
	return w.Body.String()
}
func TestDeviceManagement(t *testing.T) {
	desktop, owner, other := testToken("t3-desktop", "host-session"), testToken("account-console", "owner"), testToken("account-console", "other")
	auth := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
		switch q.Header.Get("Authorization") {
		case desktop, owner:
			fmt.Fprint(w, `{"sub":"account-a"}`)
		case other:
			fmt.Fprint(w, `{"sub":"account-b"}`)
		default:
			w.WriteHeader(401)
		}
	}))
	defer auth.Close()
	r := testRelay(t, auth.URL)
	srv := httptest.NewServer(r)
	defer srv.Close()
	id := "11111111-1111-4111-b111-111111111111"
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	ws, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http")+"/connect/host?id="+id+"&name=test-host", &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": {desktop}}})
	if err != nil {
		t.Fatal(err)
	}
	defer ws.CloseNow()
	root := "/connect/manage/devices"
	for !strings.Contains(checkHTTP(t, r, "GET", root, owner, 200), id) {
		if ctx.Err() != nil {
			t.Fatal("device registration timed out")
		}
		time.Sleep(time.Millisecond)
	}
	if strings.Contains(checkHTTP(t, r, "GET", root, other, 200), id) {
		t.Fatal("unexpected device")
	}
	checkHTTP(t, r, "GET", root, desktop, 403)
	checkHTTP(t, r, "DELETE", root+"/"+id, other, 404)
	checkHTTP(t, r, "DELETE", root+"/"+id, desktop, 204)
	checkHTTP(t, r, "DELETE", root+"/"+id, desktop, 403)
	if _, _, err = ws.Read(ctx); err == nil || ctx.Err() != nil {
		t.Fatal("host connection should close on revocation")
	}
	for _, path := range []string{"/connect/devices", "/connect/devices?includeOffline=1"} {
		var response struct{ Code string }
		body := checkHTTP(t, r, "GET", path, desktop, http.StatusForbidden)
		if err := json.Unmarshal([]byte(body), &response); err != nil || response.Code != "session_revoked" {
			t.Fatalf("revoked device list response = %q, want session_revoked JSON", body)
		}
	}
	body := checkHTTP(t, r, "GET", "/connect/devices", owner, http.StatusForbidden)
	if strings.Contains(body, "session_revoked") {
		t.Fatal("ordinary forbidden response must not imply revocation")
	}
	if strings.Contains(checkHTTP(t, r, "GET", root, owner, 200), id) {
		t.Fatal("revoked device still visible")
	}
	disk, err := loadRegistry(r.registry.path)
	if err != nil || !disk.users["account-a"].Revoked["host-session"] {
		t.Fatal("revocation not durable", err)
	}
}
func TestLeaseValidation(t *testing.T) {
	var status atomic.Int32
	auth := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(int(status.Load()))
		fmt.Fprint(w, `{"sub":"a"}`)
	}))
	defer auth.Close()
	r := testRelay(t, auth.URL)
	key := sessionKey{"a", "sid"}
	now := time.Now()
	for _, tc := range []struct {
		name     string
		status   int32
		validFor time.Duration
		keep     bool
	}{{"正常", 200, time.Minute, true}, {"瞬时故障", 503, time.Minute, true}, {"已过期", 503, -time.Second, false}, {"已撤销", 401, time.Minute, false}} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			l := &lease{token: "Bearer example", expires: now.Add(tc.validFor), connections: map[*connection]struct{}{{cancel: cancel}: {}}}
			r.leases[key] = l
			status.Store(tc.status)
			if r.checkLease(key, l, now) != tc.keep || (ctx.Err() == nil) != tc.keep {
				t.Fatal("unexpected lease state")
			}
		})
	}
}
func TestRegistrationQuotaAndRollback(t *testing.T) {
	r := testRelay(t, "").registry
	for i := 0; i < 64; i++ {
		if err := r.register("a", "session", fmt.Sprint(i), "name", time.Now()); err != nil {
			t.Fatal(err)
		}
	}
	if err := r.register("a", "session", "extra", "name", time.Now()); err != errRegistryFull {
		t.Fatalf("quota: %v", err)
	}
	if err := r.register("b", "session", "extra", "name", time.Now()); err != nil {
		t.Fatal(err)
	}
	if err := r.register("a", "second", "0", "name", time.Now()); err != nil {
		t.Fatal(err)
	}
	path := r.path
	r.path = filepath.Join(t.TempDir(), "missing", "devices.json")
	if _, err := r.revoke("a", "0"); err == nil || r.users["a"].Revoked["session"] {
		t.Fatal("failed write must roll back")
	}
	r.path = path
	if _, err := r.revoke("a", "0"); err != nil || !r.users["a"].Revoked["second"] || !r.users["a"].Revoked["session"] {
		t.Fatal("every device session must be revoked")
	}
}

func TestConnectionAdmission(t *testing.T) {
	auth := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, `{"sub":"user"}`) }))
	defer auth.Close()
	r := testRelay(t, auth.URL)
	token := testToken("t3-desktop", "session")
	path := "/connect/connect?id=11111111-1111-4111-b111-111111111111"
	r.perUser["user"] = 128
	checkHTTP(t, r, "GET", path, token, 429)
	r.perUser["user"] = 0
	r.active = 2048
	checkHTTP(t, r, "GET", path, token, 429)
	r.active = 0
	checkHTTP(t, r, "GET", path, token, 404)
}

func TestLeaseSharingAndRevocationAcrossConnections(t *testing.T) {
	token := testToken("t3-desktop", "same")
	auth := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, `{"sub":"user"}`) }))
	defer auth.Close()
	r := testRelay(t, auth.URL)
	srv := httptest.NewServer(r)
	defer srv.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	ids := []string{"11111111-1111-4111-b111-111111111111", "22222222-2222-4222-b222-222222222222"}
	for _, id := range ids {
		ws, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http")+"/connect/host?id="+id, &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": {token}}})
		if err != nil {
			t.Fatal(err)
		}
		defer ws.CloseNow()
	}
	for {
		r.mu.Lock()
		complete := len(r.leases) == 1 && r.active == 2 && len(r.devices["user"]) == 2
		r.mu.Unlock()
		if complete {
			break
		}
		if ctx.Err() != nil {
			t.Fatal("host enrollment timed out")
		}
		time.Sleep(time.Millisecond)
	}
	checkHTTP(t, r, "DELETE", "/connect/manage/devices/"+ids[0], testToken("account-console", "admin"), 204)
	for {
		r.mu.Lock()
		complete := r.active == 0 && len(r.leases) == 0 && len(r.bandwidth) == 0
		r.mu.Unlock()
		if complete {
			break
		}
		if ctx.Err() != nil {
			t.Fatal("connections did not release their leases and limits")
		}
		time.Sleep(time.Millisecond)
	}
}
