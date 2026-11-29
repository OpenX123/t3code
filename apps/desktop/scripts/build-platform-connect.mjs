import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { desktopDir } from "./electron-launcher.mjs";

export function buildPlatformConnect() {
  const dir = NodePath.join(desktopDir, "dist-electron");
  NodeFS.mkdirSync(dir, { recursive: true });
  // oxlint-disable-next-line t3code/no-global-process-runtime -- 本机开发脚本为当前系统构建互联程序。
  const windows = NodeOS.platform() === "win32";
  const binary = NodePath.join(dir, windows ? "platform-connect.exe" : "platform-connect");
  NodeChildProcess.execFileSync("go", ["build", "-trimpath", "-o", binary, "."], {
    cwd: NodePath.join(desktopDir, "../../infra/connect/tunnel"),
    stdio: "inherit",
  });
}
