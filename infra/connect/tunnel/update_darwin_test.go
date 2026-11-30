package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

func TestMacInstall(t *testing.T) {
	for _, accepted := range []bool{false, true} {
		t.Run(strconv.FormatBool(accepted), func(t *testing.T) {
			root := t.TempDir()
			target := filepath.Join(root, "T3 Code.app")
			stage, err := os.MkdirTemp(root, ".t3code-update-")
			if err != nil {
				t.Fatal(err)
			}
			writeApp := func(bundle, script string) {
				dir := filepath.Join(bundle, "Contents", "MacOS")
				if err := os.MkdirAll(dir, 0700); err != nil {
					t.Fatal(err)
				}
				name := "T3Code(Dev)"
				if bundle == target {
					name = "T3 Code"
				}
				plist := "<plist version='1.0'><dict><key>CFBundleExecutable</key><string>" + name + "</string></dict></plist>"
				if err := os.WriteFile(filepath.Join(bundle, "Contents/Info.plist"), []byte(plist), 0600); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(dir, name), []byte("#!/bin/sh\n"+script), 0700); err != nil {
					t.Fatal(err)
				}
			}
			old := "touch \"$ARTAI_TEST_OLD_STARTED\"\n"
			t.Setenv("ARTAI_TEST_OLD_STARTED", filepath.Join(root, "old-started"))
			writeApp(target, old)
			script := "exit 1\n"
			if accepted {
				script = "printf %s $$ > \"$T3_ARTAI_UPDATE_STAGE/ready\"\nsleep 1\n"
			}
			writeApp(filepath.Join(stage, "candidate.app"), script)
			proc := exec.Command("/usr/bin/true")
			if err := proc.Run(); err != nil {
				t.Fatal(err)
			}
			err = installMacUpdate([]string{strconv.Itoa(proc.Process.Pid), target, stage})
			if accepted {
				if err != nil {
					t.Fatal(err)
				}
				if _, err := os.Stat(stage); !os.IsNotExist(err) {
					t.Fatal("旧包未清理")
				}
				return
			}
			if err == nil {
				t.Fatal("未报告回滚")
			}
			data, err := os.ReadFile(filepath.Join(target, "Contents/MacOS/T3 Code"))
			if err != nil || string(data) != "#!/bin/sh\n"+old {
				t.Fatal("未还原原程序")
			}
			for range 100 {
				if _, err := os.Stat(filepath.Join(root, "old-started")); err == nil {
					return
				}
				time.Sleep(10 * time.Millisecond)
			}
			t.Fatal("旧版未重新启动")
		})
	}
}
