package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"time"
)

type registration struct {
	ID       string    `json:"id"`
	Name     string    `json:"name"`
	LastSeen time.Time `json:"lastSeen"`
	SIDs     []string  `json:"sessions"`
}
type accountRegistry struct {
	Devices map[string]registration `json:"devices"`
	Revoked map[string]bool         `json:"revoked"`
}
type registry struct {
	path  string
	users map[string]accountRegistry
}

var errRegistryFull = errors.New("device registry limit reached")

func loadRegistry(path string) (*registry, error) {
	data := &registry{path: path, users: make(map[string]accountRegistry)}
	b, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return data, nil
	}
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(b, &data.users); err != nil {
		return nil, err
	}
	if data.users == nil {
		return nil, errors.New("invalid device registry")
	}
	for _, row := range data.users {
		if row.Devices == nil || row.Revoked == nil {
			return nil, errors.New("invalid account registry")
		}
	}
	return data, nil
}

func (r *registry) save() error {
	f, err := os.CreateTemp(filepath.Dir(r.path), ".devices-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	defer f.Close()
	if err := json.NewEncoder(f).Encode(r.users); err != nil {
		return err
	}
	if err := f.Sync(); err != nil {
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return os.Rename(f.Name(), r.path)
}

func (r *registry) register(sub, sid, id, name string, now time.Time) error {
	row, exists := r.users[sub]
	if !exists {
		row = accountRegistry{make(map[string]registration), make(map[string]bool)}
	}
	prev, known := row.Devices[id]
	if !known && len(row.Devices) >= 64 {
		return errRegistryFull
	}
	if known && slices.Contains(prev.SIDs, sid) && prev.Name == name && now.Sub(prev.LastSeen) < 10*time.Minute {
		return nil
	}
	sessions := prev.SIDs
	if !slices.Contains(sessions, sid) {
		sessions = append(sessions, sid)
	}
	row.Devices[id] = registration{id, name, now.UTC(), sessions}
	r.users[sub] = row
	if err := r.save(); err != nil {
		if known {
			row.Devices[id] = prev
		} else {
			delete(row.Devices, id)
		}
		if !exists {
			delete(r.users, sub)
		}
		return fmt.Errorf("save registration: %w", err)
	}
	return nil
}

func (r *registry) revoke(sub, id string) ([]string, error) {
	row := r.users[sub]
	info, ok := row.Devices[id]
	if !ok {
		return nil, os.ErrNotExist
	}
	newly := []string{}
	for _, sid := range info.SIDs {
		if !row.Revoked[sid] {
			row.Revoked[sid] = true
			newly = append(newly, sid)
		}
	}
	delete(row.Devices, id)
	if err := r.save(); err != nil {
		for _, sid := range newly {
			delete(row.Revoked, sid)
		}
		row.Devices[id] = info
		return nil, err
	}
	return info.SIDs, nil
}
