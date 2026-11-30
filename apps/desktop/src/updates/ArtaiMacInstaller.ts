// @effect-diagnostics nodeBuiltinImport:off -- macOS 安装需要调用系统磁盘映像与签名工具。
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs";
import { mkdtemp, readdir, realpath, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const prefix = ".t3code-update-";
const currentBundle = () => resolve(process.execPath, "../../..");
const bundleId = "top.artai.t3code";

async function plist(bundle: string, key: string) {
  const { stdout } = await exec("/usr/bin/plutil", [
    "-extract",
    key,
    "raw",
    "-o",
    "-",
    join(bundle, "Contents/Info.plist"),
  ]);
  return stdout.trim();
}

async function signature(bundle: string) {
  await exec("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle]);
  const { stderr } = await exec("/usr/bin/codesign", ["--display", "--verbose=4", bundle]);
  const team = /^TeamIdentifier=([A-Z0-9]{10})$/m.exec(stderr)?.[1];
  if (team) {
    await exec("/usr/bin/codesign", [
      "--verify",
      '-R=anchor apple generic and certificate leaf[subject.OU] = "' + team + '"',
      bundle,
    ]);
    return team;
  }
  // 早期 fork 使用临时签名。发布资产的来源与 GitHub SHA-256 已在安装入口验证。
  if (/^Signature=adhoc$/m.test(stderr)) return "adhoc";
  throw new Error("无法确认安装包签名。");
}

export async function verifyMacUpdateArchitecture(executable: string) {
  // 系统自带的 file 可识别普通和通用 Mach-O，用户无需安装 Xcode 命令行工具。
  const { stdout } = await exec("/usr/bin/file", ["-bL", executable], {
    env: { ...process.env, LC_ALL: "C" },
  });
  if (!/Mach-O 64-bit executable arm64\b/.test(stdout))
    throw new Error("安装包缺少 Apple 芯片程序。");
}

export async function installArtaiMacUpdate(dmgPath: string, version: string) {
  const destination = await realpath(currentBundle());
  if (
    process.arch !== "arm64" ||
    !destination.endsWith(".app") ||
    (await plist(destination, "CFBundleIdentifier")) !== bundleId
  )
    throw new Error("当前应用不支持此安装包。");
  const stage = await mkdtemp(join(dirname(destination), prefix));
  let handedOff = false;
  try {
    const candidate = join(stage, "candidate.app");
    const mount = await mkdtemp(join(tmpdir(), "artai-mount-"));
    try {
      await exec("/usr/bin/hdiutil", [
        "attach",
        "-readonly",
        "-nobrowse",
        "-noautoopen",
        "-mountpoint",
        mount,
        dmgPath,
      ]);
      try {
        const bundles = (await readdir(mount, { withFileTypes: true })).filter(
          (entry) => entry.isDirectory() && entry.name.endsWith(".app"),
        );
        if (bundles.length !== 1) throw new Error("安装包必须包含一个应用。");
        const bundle = join(mount, bundles[0]!.name);
        await exec("/usr/bin/ditto", [bundle, candidate]);
      } finally {
        await exec("/usr/bin/hdiutil", ["detach", mount]);
      }
    } finally {
      await rmdir(mount).catch(() => {});
    }
    const [id, targetVersion, binary, oldSigner, newSigner] = await Promise.all([
      plist(candidate, "CFBundleIdentifier"),
      plist(candidate, "CFBundleShortVersionString"),
      plist(candidate, "CFBundleExecutable"),
      signature(destination),
      signature(candidate),
    ]);
    if (
      id !== bundleId ||
      targetVersion !== version ||
      !binary ||
      binary === "." ||
      binary === ".." ||
      basename(binary) !== binary ||
      oldSigner !== newSigner
    )
      throw new Error("应用标识、版本或签名不匹配，当前版本已保留。");
    await verifyMacUpdateArchitecture(join(candidate, "Contents/MacOS", binary));
    const helper = join(destination, "Contents/Resources/platform-connect");
    const flags = process.argv
      .slice(1)
      .filter(
        (arg) =>
          arg.startsWith("--user-data-dir=") ||
          arg.startsWith("--remote-debugging-port=") ||
          arg === "--use-mock-keychain",
      );
    const proc = spawn(
      helper,
      ["install-macos-update", String(process.pid), destination, stage, ...flags],
      { detached: true, stdio: "ignore" },
    );
    await once(proc, "spawn");
    proc.unref();
    handedOff = true;
  } finally {
    // Electron 将 .asar 当作目录，交给系统工具删除我们刚刚创建的临时目录。
    if (!handedOff) await exec("/bin/rm", ["-rf", stage]).catch(() => {});
  }
}

// 新版主窗口首次显示后交回确认，安装器才清理上一版。
export function acknowledgeArtaiMacUpdate() {
  const stage = process.env.T3_ARTAI_UPDATE_STAGE;
  if (!stage) return;
  delete process.env.T3_ARTAI_UPDATE_STAGE;
  if (dirname(stage) !== dirname(currentBundle()) || !basename(stage).startsWith(prefix)) return;
  writeFile(join(stage, "ready"), String(process.pid), { flag: "wx", mode: 0o600 }, () => {});
}
