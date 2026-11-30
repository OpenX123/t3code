// @effect-diagnostics nodeBuiltinImport:off -- Electron 主进程使用流式文件与校验接口处理安装包。
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { EventEmitter } from "node:events";
import { app, net } from "electron";
import * as Effect from "effect/Effect";
import {
  checkArtaiUpdate,
  type ArtaiUpdate,
  type ArtaiInstaller,
} from "@t3tools/shared/artaiUpdates";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { startWindowsUpdate } from "./ArtaiWindowsInstaller.ts";
import { installArtaiMacUpdate } from "./ArtaiMacInstaller.ts";
import * as Updater from "../electron/ElectronUpdater.ts";

async function verify(file: string, release: ArtaiUpdate) {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(file)) {
    size += chunk.length;
    hash.update(chunk);
  }
  if (size !== release.size || hash.digest("hex") !== release.sha256)
    throw new Error("安装包大小或 SHA-256 校验失败");
}

export async function downloadInstaller(
  update: ArtaiUpdate,
  cache: string,
  progress: (percent: number) => void,
) {
  await mkdir(cache, { recursive: true });
  const path = join(cache, update.filename);
  const staging = await mkdtemp(join(dirname(path), "partial-"));
  const partial = join(staging, "download");
  try {
    const response = await net.fetch(update.url, { signal: AbortSignal.timeout(15 * 60 * 1000) });
    if (!response.ok || !response.body) throw new Error(`下载安装包失败 (HTTP ${response.status})`);
    let transferred = 0;
    let previous = -1;
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        transferred += chunk.length;
        if (transferred > update.size) return done(new Error("安装包超过预计大小"));
        const percent = Math.floor((100 * transferred) / update.size);
        if (previous !== percent) progress(percent);
        previous = percent;
        done(null, chunk);
      },
    });
    await pipeline(
      Readable.from(response.body as AsyncIterable<Uint8Array>),
      meter,
      createWriteStream(partial, { mode: 0o600 }),
    );
    await verify(partial, update);
    await rename(partial, path);
    return path;
  } finally {
    await rm(staging, { force: true, recursive: true });
  }
}

export function makeArtaiUpdater(
  base: typeof Updater.ElectronUpdater.Service,
  version: string,
  installer: ArtaiInstaller,
) {
  const events = new EventEmitter();
  const cache = join(app.getPath("userData"), "artai-updates");
  async function pruneCache(keep?: string) {
    const entries = await readdir(cache).catch(() => [] as string[]);
    for (const name of entries) {
      const found = /^T3-Code-(\d+\.\d+\.\d+)-(?:arm64\.dmg|x64\.exe)$/.exec(name);
      if (found?.[1] && (keep ? name !== keep : compareSemverVersions(found[1], version) <= 0)) {
        await rm(join(cache, name), { force: true }).catch(() => {});
      }
    }
  }
  let offer: ArtaiUpdate | null = null;
  let downloaded: { release: ArtaiUpdate; path: string } | null = null;
  return Updater.ElectronUpdater.of({
    ...base,
    checkForUpdates: Effect.tryPromise({
      try: async () => {
        await pruneCache();
        events.emit("checking-for-update");
        offer = await checkArtaiUpdate(version, installer, (url, init) => net.fetch(url, init));
        events.emit(offer ? "update-available" : "update-not-available", offer);
      },
      catch: (cause) =>
        new Updater.ElectronUpdaterCheckForUpdatesError({ cause, channel: "latest" }),
    }),
    downloadUpdate: Effect.tryPromise({
      try: async () => {
        if (!offer) throw new Error("请先检查更新");
        const release = offer;
        const path = await downloadInstaller(release, cache, (percent) =>
          events.emit("download-progress", { percent }),
        );
        await pruneCache(release.filename);
        downloaded = { release, path };
        events.emit("update-downloaded", { version: release.version, downloadedFile: path });
      },
      catch: (cause) =>
        new Updater.ElectronUpdaterDownloadUpdateError({ cause, channel: "latest" }),
    }),
    quitAndInstall: Effect.fn("ArtaiUpdater.install")((options) =>
      Effect.tryPromise({
        try: async () => {
          if (!downloaded) throw new Error("没有已验证的安装包");
          await verify(downloaded.path, downloaded.release);
          if (installer === "x64.exe") {
            await startWindowsUpdate(downloaded.path, dirname(process.execPath));
          } else {
            await installArtaiMacUpdate(downloaded.path, downloaded.release.version);
          }
          app.quit();
        },
        catch: (cause) =>
          new Updater.ElectronUpdaterQuitAndInstallError({ ...options, cause, channel: "latest" }),
      }),
    ),
    on: Effect.fn("ArtaiUpdater.on")((event, listener) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          events.on(event, listener);
        }),
        () =>
          Effect.sync(() => {
            events.off(event, listener);
          }),
      ),
    ),
  });
}
