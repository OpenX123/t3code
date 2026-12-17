import { compareSemverVersions } from "./semver.ts";

const releases = "https://api.github.com/repos/OpenX123/t3code/releases?per_page=100";
const downloadBase = "https://github.com/OpenX123/t3code/releases/download";
export type ArtaiInstaller = "arm64.dmg" | "x64.exe" | "android-arm64.apk";
export interface ArtaiUpdate {
  version: string;
  filename: string;
  url: string;
  size: number;
  sha256: string;
}

type GithubAsset = {
  name?: string;
  state?: string;
  digest?: string;
  size?: number;
  browser_download_url?: string;
};
type GithubRelease = { tag_name?: string; draft?: boolean; assets?: GithubAsset[] };

export function selectArtaiUpdate(
  releases: GithubRelease[],
  installed: string,
  installer: ArtaiInstaller,
): ArtaiUpdate | null {
  let latest: ArtaiUpdate | null = null;
  for (const release of releases) {
    const version = /^artai-v(\d+\.\d+\.\d+)$/.exec(release?.tag_name ?? "")?.[1];
    if (!version || release.draft !== false || !Array.isArray(release.assets)) continue;
    if (compareSemverVersions(version, latest?.version ?? installed) <= 0) continue;
    // 旧测试版使用较大的版本号。只有新发布线的附件带此标记。
    if (
      !release.assets.some(
        (asset) => asset.name === "artai-update-v1.json" && asset.state === "uploaded",
      )
    )
      continue;
    const filename = `T3-Code-${version}-${installer}`;
    const url = `${downloadBase}/artai-v${version}/${filename}`;
    const asset = release.assets.find(
      (a) => a.name === filename && a.state === "uploaded" && a.browser_download_url === url,
    );
    const sha256 = /^sha256:([0-9a-f]{64})$/.exec(asset?.digest ?? "")?.[1];
    if (
      !sha256 ||
      typeof asset?.size !== "number" ||
      !Number.isSafeInteger(asset.size) ||
      asset.size <= 0
    )
      continue;
    latest = { version, filename, url, size: asset.size, sha256 };
  }
  return latest;
}

export async function checkArtaiUpdate(
  installed: string,
  installer: ArtaiInstaller,
  fetcher: (url: string, options: RequestInit) => Promise<Response> = fetch,
) {
  const controller = new AbortController();
  // oxlint-disable-next-line effecttsgo/global-timers -- React Native 与桌面共用 fetch 超时，需覆盖响应正文。
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await fetcher(releases, {
      signal: controller.signal,
      headers: { Accept: "application/vnd.github+json" },
    });
    if (!res.ok) throw new Error(`无法读取更新列表 (HTTP ${res.status})`);
    const list: unknown = await res.json();
    if (!Array.isArray(list)) throw new Error("更新列表格式有误");
    return selectArtaiUpdate(list, installed, installer);
  } finally {
    clearTimeout(timer);
  }
}
