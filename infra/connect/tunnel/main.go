package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/hashicorp/yamux"
)

type device struct {
	Name    string `json:"name"`
	ID      string `json:"id"`
	session *yamux.Session
}
type identity struct {
	Sub string `json:"sub"`
}
type lease struct {
	bearer string
	active int
}
type relay struct {
	leases   map[string]*lease
	mu       sync.Mutex
	devices  map[string]map[string]*device
	userinfo string
}

var client = &http.Client{Timeout: 8 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

func (r *relay) subject(ctx context.Context, bearer string) string {
	if !strings.HasPrefix(bearer, "Bearer ") || len(bearer) > 16384 {
		return ""
	}
	req, err := http.NewRequestWithContext(ctx, "GET", r.userinfo, nil)
	if err != nil {
		return ""
	}
	req.Header.Set("Authorization", bearer)
	res, err := client.Do(req)
	if err != nil {
		return ""
	}
	defer res.Body.Close()
	var id identity
	if res.StatusCode != 200 || json.NewDecoder(io.LimitReader(res.Body, 65536)).Decode(&id) != nil {
		return ""
	}
	return id.Sub
}
func pipe(a, b net.Conn) {
	defer a.Close()
	defer b.Close()
	done := make(chan struct{}, 2)
	copyOne := func(dst, src net.Conn) { io.Copy(dst, src); done <- struct{}{} }
	go copyOne(a, b)
	go copyOne(b, a)
	<-done
}
func (r *relay) ServeHTTP(w http.ResponseWriter, q *http.Request) {
	bearer := q.Header.Get("Authorization")
	sub := r.subject(q.Context(), bearer)
	if sub == "" {
		http.Error(w, "unauthorized", 401)
		return
	}
	// UserInfo 已向本机身份服务验证完整令牌，按已验证的登录会话隔离续期。
	parts := strings.Split(strings.TrimPrefix(bearer, "Bearer "), ".")
	var claims struct {
		SID    string `json:"sid"`
		Client string `json:"azp"`
	}
	if len(parts) != 3 {
		http.Error(w, "invalid session", 401)
		return
	}
	payload, e := base64.RawURLEncoding.DecodeString(parts[1])
	if e != nil || json.Unmarshal(payload, &claims) != nil || claims.SID == "" || claims.Client != "t3-desktop" {
		http.Error(w, "invalid session", 401)
		return
	}
	key := sub + "/" + claims.SID
	if q.URL.Path == "/connect/renew" && q.Method == "POST" {
		r.mu.Lock()
		if l := r.leases[key]; l != nil {
			l.bearer = bearer
		}
		r.mu.Unlock()
		w.WriteHeader(204)
		return
	}
	id := q.URL.Query().Get("id")
	name := q.URL.Query().Get("name")
	if q.URL.Path == "/connect/devices" && q.Method == "GET" {
		r.mu.Lock()
		list := []device{}
		for _, d := range r.devices[sub] {
			list = append(list, device{ID: d.ID, Name: d.Name})
		}
		r.mu.Unlock()
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(list)
		return
	}
	if q.Method != "GET" || (q.URL.Path != "/connect/host" && q.URL.Path != "/connect/connect") {
		http.NotFound(w, q)
		return
	}
	if len(id) != 36 || len(name) > 128 {
		http.Error(w, "invalid device", 400)
		return
	}
	var stream net.Conn
	if q.URL.Path == "/connect/connect" {
		r.mu.Lock()
		target := r.devices[sub][id]
		r.mu.Unlock()
		if target == nil {
			http.NotFound(w, q)
			return
		}
		var err error
		stream, err = target.session.Open()
		if err != nil {
			http.Error(w, "offline", 503)
			return
		}
		defer stream.Close()
	}
	ws, err := websocket.Accept(w, q, nil)
	if err != nil {
		return
	}
	ctx, cancel := context.WithCancel(q.Context())
	defer cancel()
	conn := websocket.NetConn(ctx, ws, websocket.MessageBinary)
	defer conn.Close()
	r.mu.Lock()
	l := r.leases[key]
	if l == nil {
		l = &lease{bearer: bearer}
		r.leases[key] = l
	}
	l.active++
	r.mu.Unlock()
	defer func() {
		r.mu.Lock()
		defer r.mu.Unlock()
		l.active--
		if l.active == 0 {
			delete(r.leases, key)
		}
	}()
	go func() {
		timer := time.NewTicker(20 * time.Second)
		defer timer.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-timer.C:
				r.mu.Lock()
				current := l.bearer
				r.mu.Unlock()
				if r.subject(ctx, current) != sub {
					cancel()
					return
				}
			}
		}
	}()
	if stream != nil {
		pipe(stream, conn)
		return
	}
	session, err := yamux.Client(conn, nil)
	if err != nil {
		return
	}
	defer session.Close()
	d := &device{ID: id, Name: name, session: session}
	r.mu.Lock()
	if r.devices[sub] == nil {
		r.devices[sub] = map[string]*device{}
	}
	old := r.devices[sub][id]
	r.devices[sub][id] = d
	r.mu.Unlock()
	if old != nil {
		old.session.Close()
	}
	<-session.CloseChan()
	r.mu.Lock()
	if r.devices[sub][id] == d {
		delete(r.devices[sub], id)
	}
	if len(r.devices[sub]) == 0 {
		delete(r.devices, sub)
	}
	r.mu.Unlock()
}
func main() {
	if len(os.Args) == 2 && os.Args[1] == "desktop" {
		desktop()
		return
	}
	endpoint := os.Getenv("USERINFO_URL")
	if endpoint == "" {
		log.Fatal("USERINFO_URL required")
	}
	s := http.Server{Addr: "127.0.0.1:18789", Handler: &relay{leases: map[string]*lease{}, devices: map[string]map[string]*device{}, userinfo: endpoint}, ReadHeaderTimeout: 5 * time.Second}
	log.Fatal(s.ListenAndServe())
}
