package main

import (
	"net"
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
