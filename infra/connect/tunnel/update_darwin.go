package main

import (
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// 安装进程独立于 Electron，在旧进程退出后交换两个应用目录。
func init() {
	if len(os.Args) < 2 || os.Args[1] != "install-macos-update" {
		return
	}
	if err := installMacUpdate(os.Args[2:]); err != nil {
		log.Fatal(err)
	}
	os.Exit(0)
}

func installMacUpdate(args []string) error {
	if len(args) < 3 {
		return errors.New("安装参数不完整")
	}
	parent, err := strconv.Atoi(args[0])
	if err != nil || parent <= 1 {
		return errors.New("旧进程标识无效")
	}
	target, stage := args[1], args[2]
	if !filepath.IsAbs(target) || !strings.HasSuffix(target, ".app") || filepath.Dir(stage) != filepath.Dir(target) || !strings.HasPrefix(filepath.Base(stage), ".t3code-update-") {
		return errors.New("安装目录无效")
	}
	next := filepath.Join(stage, "candidate.app")
	for _, path := range []string{stage, target, next} {
		info, err := os.Lstat(path)
		if err != nil || !info.IsDir() {
			return fmt.Errorf("应用或暂存目录无效: %s", path)
		}
	}
	for _, arg := range args[3:] {
		if !strings.HasPrefix(arg, "--user-data-dir=") && !strings.HasPrefix(arg, "--remote-debugging-port=") && arg != "--use-mock-keychain" {
			return errors.New("启动参数无效")
		}
	}
	deadline := time.Now().Add(2 * time.Minute)
	for !errors.Is(syscall.Kill(parent, 0), syscall.ESRCH) {
		if time.Now().After(deadline) {
			return errors.New("旧进程仍在运行，安装已取消")
		}
		time.Sleep(200 * time.Millisecond)
	}
	swap := func() error {
		return unix.RenameatxNp(unix.AT_FDCWD, target, unix.AT_FDCWD, next, unix.RENAME_SWAP)
	}
	launch := func(candidate bool) (*exec.Cmd, error) {
		out, err := exec.Command("/usr/bin/plutil", "-extract", "CFBundleExecutable", "raw", "-o", "-", filepath.Join(target, "Contents/Info.plist")).Output()
		if err != nil {
			return nil, err
		}
		name := strings.TrimSpace(string(out))
		if name == "" || name == "." || name == ".." || filepath.Base(name) != name {
			return nil, errors.New("应用可执行文件名称无效")
		}
		cmd := exec.Command(filepath.Join(target, "Contents/MacOS", name), args[3:]...)
		if candidate {
			cmd.Env = append(os.Environ(), "T3_ARTAI_UPDATE_STAGE="+stage)
		}
		return cmd, cmd.Start()
	}
	if err := swap(); err != nil {
		_, _ = launch(false)
		return err
	}
	cmd, launchErr := launch(true)
	if launchErr == nil {
		exited := make(chan error, 1)
		go func() { exited <- cmd.Wait() }()
		ready := filepath.Join(stage, "ready")
		ticker := time.NewTicker(200 * time.Millisecond)
		defer ticker.Stop()
		timeout := time.NewTimer(2 * time.Minute)
		defer timeout.Stop()
	wait:
		for {
			select {
			case <-ticker.C:
				if data, _ := os.ReadFile(ready); string(data) == strconv.Itoa(cmd.Process.Pid) {
					return os.RemoveAll(stage)
				}
			case <-exited:
				launchErr = errors.New("新版未显示主窗口便退出")
				break wait
			case <-timeout.C:
				_ = cmd.Process.Signal(syscall.SIGTERM)
				select {
				case <-exited:
				case <-time.After(10 * time.Second):
					_ = cmd.Process.Kill()
					<-exited
				}
				launchErr = errors.New("新版主窗口启动超时")
				break wait
			}
		}
	}
	if err := swap(); err != nil {
		// 交换失败时保留两个目录，便于恢复。
		return fmt.Errorf("新版启动失败，旧版仍在 %s: %w", next, err)
	}
	if _, err := launch(false); err != nil {
		return err
	}
	return launchErr
}
