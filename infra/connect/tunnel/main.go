package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/hashicorp/yamux"
	"golang.org/x/time/rate"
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
	token       string
	expires     time.Time
	connections map[*connection]struct{}
	stop        chan struct{}
}
type connection struct {
	cancel context.CancelFunc
	target string
}
type sessionKey struct{ sub, sid string }
type relay struct {
	leases    map[sessionKey]*lease
	mu        sync.Mutex
	devices   map[string]map[string]*device
	userinfo  string
	registry  *registry
	pending   chan struct{}
	perUser   map[string]int
	bandwidth map[string]*rate.Limiter
	active    int
}
type claims struct {
	SID    string `json:"sid"`
	Client string `json:"azp"`
	Exp    int64  `json:"exp"`
}

var client = &http.Client{Timeout: 8 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
var errDenied = errors.New("unauthorized")

func (r *relay) subject(ctx context.Context, bearer string) (string, error) {
	if !strings.HasPrefix(bearer, "Bearer ") || len(bearer) > 16384 {
		return "", errDenied
	}
	req, err := http.NewRequestWithContext(ctx, "GET", r.userinfo, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("Authorization", bearer)
	res, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	if res.StatusCode == 401 || res.StatusCode == 403 {
		return "", errDenied
	}
	if res.StatusCode != 200 {
		return "", errors.New("userinfo unavailable")
	}
	var id identity
	if json.NewDecoder(io.LimitReader(res.Body, 65536)).Decode(&id) != nil || id.Sub == "" {
		return "", errDenied
	}
	return id.Sub, nil
}

func (r *relay) recheck(key sessionKey, l *lease) {
	t := time.NewTicker(20 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-l.stop:
			return
		case <-t.C:
		}
		r.checkLease(key, l, time.Now())
	}
}
func (r *relay) checkLease(key sessionKey, l *lease, now time.Time) bool {
	r.mu.Lock()
	token := l.token
	r.mu.Unlock()
	sub, err := r.subject(context.Background(), token)
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.leases[key] != l {
		return false
	}
	if token != l.token {
		return true
	}
	if (err == nil && sub == key.sub) || (err != nil && !errors.Is(err, errDenied) && now.Before(l.expires)) {
		return true
	}
	for c := range l.connections {
		c.cancel()
	}
	return false
}

type registeredDevice struct {
	ID       string    `json:"id"`
	Name     string    `json:"name"`
	LastSeen time.Time `json:"lastSeen"`
	Online   bool      `json:"online"`
}

func (r *relay) registeredDevices(sub string) []registeredDevice {
	r.mu.Lock()
	list := []registeredDevice{}
	for _, v := range r.registry.users[sub].Devices {
		list = append(list, registeredDevice{v.ID, v.Name, v.LastSeen, r.devices[sub][v.ID] != nil})
	}
	r.mu.Unlock()
	sort.Slice(list, func(i, j int) bool { return list[i].ID < list[j].ID })
	return list
}

func (r *relay) manage(w http.ResponseWriter, q *http.Request, sub string, cl claims) {
	w.Header().Set("Cache-Control", "no-store")
	const root = "/connect/manage/devices"
	if q.URL.Path == root && q.Method == "GET" {
		list := r.registeredDevices(sub)
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(list)
		return
	}
	id, ok := strings.CutPrefix(q.URL.Path, root+"/")
	if !ok || len(id) != 36 || q.Method != "DELETE" {
		http.NotFound(w, q)
		return
	}
	r.mu.Lock()
	if cl.Client == "t3-desktop" && r.registry.users[sub].Revoked[cl.SID] {
		r.mu.Unlock()
		http.Error(w, "revoked session", 403)
		return
	}
	_, err := r.registry.revoke(sub, id)
	if errors.Is(err, os.ErrNotExist) {
		r.mu.Unlock()
		http.NotFound(w, q)
		return
	}
	if err != nil {
		r.mu.Unlock()
		http.Error(w, "registry unavailable", 503)
		return
	}
	delete(r.devices[sub], id)
	for k, l := range r.leases {
		if k.sub == sub {
			for c := range l.connections {
				if r.registry.users[sub].Revoked[k.sid] || c.target == id {
					c.cancel()
				}
			}
		}
	}
	r.mu.Unlock()
	w.WriteHeader(204)
}

// 同账号的全部数据流共享上下行预算，避免一个账号独占中继带宽。
type limitedConn struct {
	net.Conn
	ctx     context.Context
	limiter *rate.Limiter
}

func (c *limitedConn) Read(b []byte) (int, error) {
	n, err := c.Conn.Read(b)
	if n > 0 {
		if e := c.limiter.WaitN(c.ctx, n); e != nil {
			return 0, e
		}
	}
	return n, err
}
func (c *limitedConn) Write(b []byte) (int, error) {
	if err := c.limiter.WaitN(c.ctx, len(b)); err != nil {
		return 0, err
	}
	return c.Conn.Write(b)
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
	select {
	case r.pending <- struct{}{}:
	default:
		http.Error(w, "too many requests", 429)
		return
	}
	sub, err := r.subject(q.Context(), bearer)
	<-r.pending
	if err != nil {
		if errors.Is(err, errDenied) {
			http.Error(w, "unauthorized", 401)
		} else {
			http.Error(w, "identity unavailable", 503)
		}
		return
	}
	parts := strings.Split(strings.TrimPrefix(bearer, "Bearer "), ".")
	var cl claims
	if len(parts) != 3 {
		http.Error(w, "invalid token", 401)
		return
	}
	payload, e := base64.RawURLEncoding.DecodeString(parts[1])
	if e != nil || json.Unmarshal(payload, &cl) != nil || cl.SID == "" || cl.Exp <= time.Now().Unix() {
		http.Error(w, "invalid session", 401)
		return
	}
	if strings.HasPrefix(q.URL.Path, "/connect/manage/") {
		if cl.Client != "account-console" && !(cl.Client == "t3-desktop" && q.Method == http.MethodDelete) {
			http.Error(w, "invalid client", 403)
			return
		}
		r.manage(w, q, sub, cl)
		return
	}
	if cl.Client != "t3-desktop" {
		http.Error(w, "invalid client", 403)
		return
	}
	key := sessionKey{sub, cl.SID}
	r.mu.Lock()
	if r.registry.users[sub].Revoked[cl.SID] {
		r.mu.Unlock()
		if q.URL.Path == "/connect/devices" && q.Method == http.MethodGet {
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusForbidden)
			json.NewEncoder(w).Encode(map[string]string{"code": "session_revoked"})
			return
		}
		http.Error(w, "revoked session", 403)
		return
	}
	if q.URL.Path == "/connect/renew" && q.Method == "POST" {
		if l := r.leases[key]; l != nil && !time.Unix(cl.Exp, 0).Before(l.expires) {
			l.token = bearer
			l.expires = time.Unix(cl.Exp, 0)
		}
		r.mu.Unlock()
		w.WriteHeader(204)
		return
	}
	r.mu.Unlock()
	id := q.URL.Query().Get("id")
	name := q.URL.Query().Get("name")
	if q.URL.Path == "/connect/devices" && q.Method == "GET" {
		if q.URL.Query().Get("includeOffline") == "1" {
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(r.registeredDevices(sub))
			return
		}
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
	mux := q.URL.Path == "/connect/mux"
	if mux {
		w.Header().Set(muxHeader, "1")
	}
	if q.Method != "GET" || (q.URL.Path != "/connect/host" && q.URL.Path != "/connect/connect" && !mux) {
		http.NotFound(w, q)
		return
	}
	if len(id) != 36 || len(name) > 128 {
		http.Error(w, "invalid device", 400)
		return
	}
	ctx, cancel := context.WithCancel(q.Context())
	defer cancel()
	c := &connection{cancel: cancel}
	r.mu.Lock()
	if r.registry.users[sub].Revoked[cl.SID] {
		r.mu.Unlock()
		http.Error(w, "revoked session", 403)
		return
	}
	if r.perUser[sub] >= 128 || r.active >= 2048 {
		r.mu.Unlock()
		http.Error(w, "connection limit", 429)
		return
	}
	if q.URL.Path == "/connect/host" {
		known := r.registry.users[sub].Devices
		if _, ok := known[id]; !ok && len(known) >= 64 {
			r.mu.Unlock()
			http.Error(w, "device limit", 429)
			return
		}
	}
	var target *device
	if q.URL.Path != "/connect/host" {
		c.target = id
		target = r.devices[sub][id]
		if target == nil {
			r.mu.Unlock()
			http.NotFound(w, q)
			return
		}
	}
	l := r.leases[key]
	if l == nil {
		l = &lease{token: bearer, expires: time.Unix(cl.Exp, 0), connections: map[*connection]struct{}{}, stop: make(chan struct{})}
		r.leases[key] = l
		go r.recheck(key, l)
	} else if time.Unix(cl.Exp, 0).After(l.expires) {
		l.token = bearer
		l.expires = time.Unix(cl.Exp, 0)
	}
	l.connections[c] = struct{}{}
	if r.bandwidth == nil {
		r.bandwidth = make(map[string]*rate.Limiter)
	}
	traffic := r.bandwidth[sub]
	if traffic == nil {
		traffic = rate.NewLimiter(16<<20, 256<<10)
		r.bandwidth[sub] = traffic
	}
	r.perUser[sub]++
	r.active++
	r.mu.Unlock()
	defer func() {
		r.mu.Lock()
		defer r.mu.Unlock()
		delete(l.connections, c)
		r.perUser[sub]--
		r.active--
		if r.perUser[sub] == 0 {
			delete(r.perUser, sub)
			delete(r.bandwidth, sub)
		}
		if len(l.connections) == 0 {
			delete(r.leases, key)
			close(l.stop)
		}
	}()
	var stream net.Conn
	if target != nil && !mux {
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
	conn := websocket.NetConn(ctx, ws, websocket.MessageBinary)
	defer conn.Close()
	if stream != nil {
		pipe(stream, &limitedConn{Conn: conn, ctx: ctx, limiter: traffic})
		return
	}
	if mux {
		r.mux(sub, cl.SID, id, &limitedConn{Conn: conn, ctx: ctx, limiter: traffic})
		return
	}
	session, err := yamux.Client(conn, nil)
	if err != nil {
		return
	}
	defer session.Close()
	d := &device{ID: id, Name: name, session: session}
	r.mu.Lock()
	if ctx.Err() != nil || r.registry.users[sub].Revoked[cl.SID] {
		r.mu.Unlock()
		return
	}
	if err := r.registry.register(sub, cl.SID, id, name, time.Now()); err != nil {
		r.mu.Unlock()
		log.Printf("register device: %v", err)
		return
	}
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

// 一条 WebSocket 承载同一目标的多条数据流，客户端新开连接时无需重复 TLS、握手和身份校验。
// 每条流打开时重新查找目标，目标重连后旧 WebSocket 仍可继续使用。
const muxHeader = "X-Artai-Mux"

func (r *relay) mux(sub, sid, id string, conn net.Conn) {
	session, err := yamux.Server(conn, nil)
	if err != nil {
		return
	}
	defer session.Close()
	for {
		stream, err := session.Accept()
		if err != nil {
			return
		}
		r.mu.Lock()
		target := r.devices[sub][id]
		revoked := r.registry.users[sub].Revoked[sid]
		r.mu.Unlock()
		if target == nil || revoked {
			stream.Close()
			continue
		}
		go func() {
			upstream, err := target.session.Open()
			if err != nil {
				stream.Close()
				return
			}
			pipe(stream, upstream)
		}()
	}
}

func main() {
	if len(os.Args) == 2 && (os.Args[1] == "desktop" || os.Args[1] == "mobile") {
		desktop(os.Args[1] == "desktop")
		return
	}
	endpoint := os.Getenv("USERINFO_URL")
	if endpoint == "" {
		log.Fatal("USERINFO_URL required")
	}
	dir := os.Getenv("STATE_DIRECTORY")
	if dir == "" {
		log.Fatal("STATE_DIRECTORY required")
	}
	reg, err := loadRegistry(filepath.Join(dir, "devices.json"))
	if err != nil {
		log.Fatal(err)
	}
	r := &relay{leases: map[sessionKey]*lease{}, devices: map[string]map[string]*device{}, userinfo: endpoint, registry: reg, pending: make(chan struct{}, 64), perUser: map[string]int{}}
	s := http.Server{Addr: "127.0.0.1:18789", Handler: r, ReadHeaderTimeout: 5 * time.Second}
	log.Fatal(s.ListenAndServe())
}
