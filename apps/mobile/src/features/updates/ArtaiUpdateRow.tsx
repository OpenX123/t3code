import { requireOptionalNativeModule } from "expo";
import { nativeApplicationVersion } from "expo-application";
import { useRef, useState } from "react";
import { Alert } from "react-native";
import { checkArtaiUpdate, type ArtaiUpdate } from "@t3tools/shared/artaiUpdates";
import { SettingsRow } from "../settings/components/SettingsRow";

const updater = requireOptionalNativeModule<{
  install(version: string, sha256: string, size: number): Promise<boolean>;
}>("ArtaiUpdate");

export function ArtaiUpdateRow() {
  const [status, setStatus] = useState("");
  const busy = useRef(false);
  const [pending, setPending] = useState(false);
  if (!updater || !nativeApplicationVersion) return null;

  async function install(update: ArtaiUpdate) {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setStatus("正在下载并校验安装包…");
    try {
      const opened = await updater!.install(update.version, update.sha256, update.size);
      setStatus(opened ? "请在系统安装器中确认更新" : "允许安装应用后，再点一次检查更新");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "更新失败，请重试");
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  async function check() {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setStatus("正在检查…");
    try {
      const update = await checkArtaiUpdate(nativeApplicationVersion!, "android-arm64.apk");
      setStatus(update ? `发现 ${update.version}` : "已是当前版本");
      if (update)
        Alert.alert(
          `更新到 ${update.version}`,
          `安装包大小 ${(update.size / 1024 / 1024).toFixed(1)} MiB`,
          [
            { text: "取消", style: "cancel" },
            { text: "下载并安装", onPress: () => void install(update) },
          ],
        );
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "检查失败，请重试");
    } finally {
      busy.current = false;
      setPending(false);
    }
  }
  return (
    <SettingsRow
      icon="arrow.down.circle"
      label="检查应用更新"
      value={status || undefined}
      disabled={pending}
      onPress={() => void check()}
    />
  );
}
