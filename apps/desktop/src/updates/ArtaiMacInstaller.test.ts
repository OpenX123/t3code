// @effect-diagnostics nodeBuiltinImport:off -- 在 Apple 芯片上实际判断本进程的 Mach-O 架构。
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "vite-plus/test";
import { verifyMacUpdateArchitecture } from "./ArtaiMacInstaller.ts";

it.skipIf(
  HostProcess.Platform.defaultValue() !== "darwin" ||
    HostProcess.Architecture.defaultValue() !== "arm64",
)("系统能识别真实 Apple 芯片程序并拒绝文本文件", async () => {
  await expect(verifyMacUpdateArchitecture(process.execPath)).resolves.toBeUndefined();
  const text = new URL("./ArtaiMacInstaller.test.ts", import.meta.url);
  await expect(verifyMacUpdateArchitecture(decodeURIComponent(text.pathname))).rejects.toThrow(
    "Apple 芯片",
  );
});
