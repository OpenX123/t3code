import { requireOptionalNativeModule } from "expo";
import { nativeApplicationVersion } from "expo-application";
import { useRef, useState } from "react";
import { checkArtaiUpdate, type ArtaiUpdate } from "@t3tools/shared/artaiUpdates";
import { SettingsRow } from "../settings/components/SettingsRow";

const updater = requireOptionalNativeModule<{
  install(version: string, sha256: string, size: number): Promise<boolean>;
}>("ArtaiUpdate");

export function ArtaiUpdateRow() {
  const [status, setStatus] = useState("");
  const [offer, setOffer] = useState<ArtaiUpdate | null>(null);
  const busy = useRef(false);
  const [pending, setPending] = useState(false);
  if (!updater || !nativeApplicationVersion) return null;

  async function act() {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    if (offer) {
      setStatus("正在下载并校验安装包…");
      await updater!.install(offer.version, offer.sha256, offer.size).then(
        (opened) =>
          setStatus(opened ? "请在系统安装器中确认更新" : "允许安装应用后，再点一次下载并安装"),
        (error: unknown) => setStatus(error instanceof Error ? error.message : "更新失败，请重试"),
      );
    } else {
      setStatus("正在检查…");
      await checkArtaiUpdate(nativeApplicationVersion!, "android-arm64.apk").then(
        (update) => {
          setOffer(update);
          setStatus(update ? `${(update.size / 1024 / 1024).toFixed(1)} MiB` : "已是当前版本");
        },
        (error: unknown) => setStatus(error instanceof Error ? error.message : "检查失败，请重试"),
      );
    }
    busy.current = false;
    setPending(false);
  }

  return (
    <SettingsRow
      icon="arrow.down.circle"
      label={offer ? `下载并安装 ${offer.version}` : "检查应用更新"}
      value={status || undefined}
      disabled={pending}
      onPress={() => void act()}
    />
  );
}
