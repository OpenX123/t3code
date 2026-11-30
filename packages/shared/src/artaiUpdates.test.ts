import { describe, expect, it } from "vite-plus/test";
import { selectArtaiUpdate } from "./artaiUpdates.ts";

const digest = "b".repeat(64);
function release(version: string) {
  const tag_name = "artai-v" + version;
  const name = `T3-Code-${version}-android-arm64.apk`;
  return {
    tag_name,
    draft: false,
    assets: [
      { name: "artai-update-v1.json", state: "uploaded" },
      {
        name,
        state: "uploaded",
        digest: "sha256:" + digest,
        size: 1024,
        browser_download_url: `https://github.com/OpenX123/t3code/releases/download/${tag_name}/${name}`,
      },
    ],
  };
}

describe("艺用客户端更新源", () => {
  it("过滤旧编号、草稿、当前平台以外的包以及降级", () => {
    const legacy = release("0.1.17");
    legacy.assets.shift();
    const list = [
      legacy,
      release("0.1.1"),
      { ...release("0.2.0"), draft: true },
      release("0.1.10"),
    ];
    expect(selectArtaiUpdate(list, "0.1.1", "android-arm64.apk")?.version).toBe("0.1.10");
    expect(selectArtaiUpdate(list, "0.1.10", "android-arm64.apk")).toBeNull();
    expect(selectArtaiUpdate(list, "0.1.1", "x64.exe")).toBeNull();
  });
  it("只接受本仓库精确安装包地址和完整 GitHub 摘要", () => {
    const candidate = release("0.1.1");
    candidate.assets[1]!.digest = digest;
    expect(selectArtaiUpdate([candidate], "0.1.0", "android-arm64.apk")).toBeNull();
    candidate.assets[1]!.digest = "sha256:" + digest;
    candidate.assets[1]!.browser_download_url = "https://example.com/installer";
    expect(selectArtaiUpdate([candidate], "0.1.0", "android-arm64.apk")).toBeNull();
  });
});
