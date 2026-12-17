// oxlint-disable effecttsgo/node-builtin-import -- 验证磁盘实际下载件的字节和清理结果。
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, expect, it, vi } from "vite-plus/test";

const fetchAsset = vi.hoisted(() => vi.fn());
vi.mock("electron", () => ({ net: { fetch: fetchAsset }, app: {}, shell: {} }));
vi.mock("electron-updater", () => ({ AppImageUpdater: vi.fn(), autoUpdater: {} }));
import { downloadInstaller } from "./ArtaiInstaller.ts";

const bytes = Buffer.from("测试安装包");
const update = {
  version: "0.1.1",
  filename: "T3-Code-0.1.1-x64.exe",
  url: "https://example.test/installer",
  size: bytes.length,
  sha256: NodeCrypto.createHash("sha256").update(bytes).digest("hex"),
};
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await NodeFSP.rm(dir, { recursive: true, force: true });
});
it("完整校验后才保存并提供安装文件", async () => {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "artai-update-"));
  dirs.push(dir);
  fetchAsset.mockResolvedValue(new Response(bytes));
  const progress = vi.fn();
  expect(await NodeFSP.readFile(await downloadInstaller(update, dir, progress))).toEqual(bytes);
  expect(progress).toHaveBeenCalledWith(100);
});
it("拒绝篡改与超长内容，移除未通过校验的下载", async () => {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "artai-update-"));
  dirs.push(dir);
  fetchAsset.mockResolvedValueOnce(new Response(Buffer.alloc(bytes.length)));
  await expect(downloadInstaller(update, dir, () => {})).rejects.toThrow("SHA-256");
  fetchAsset.mockResolvedValueOnce(new Response(Buffer.alloc(bytes.length + 1)));
  await expect(downloadInstaller(update, dir, () => {})).rejects.toThrow("超过预计大小");
  expect(await NodeFSP.readdir(dir)).toEqual([]);
});
