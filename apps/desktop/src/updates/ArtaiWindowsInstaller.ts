// oxlint-disable effecttsgo/node-builtin-import -- NSIS 更新进程须独立于正在退出的 Electron。
import * as NodeChildProcess from "node:child_process";

export async function startWindowsUpdate(file: string, installDirectory: string) {
  // NSIS 的 /D 参数必须放在末尾；/S 和 --force-run 分别用于静默安装和重启。
  await new Promise<void>((resolve, reject) => {
    const child = NodeChildProcess.spawn(
      file,
      ["--updated", "/S", "--force-run", `/D=${installDirectory}`],
      { detached: true, stdio: "ignore", windowsHide: true },
    );
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}
