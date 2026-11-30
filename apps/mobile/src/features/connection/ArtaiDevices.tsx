import { native, getSigned, subscribeSigned, login, logout, token } from "./artai-session";
import { useEffect, useState, useSyncExternalStore } from "react";
import { View } from "react-native";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AppText } from "../../components/ui/AppText";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import * as Dialog from "../../components/ui/Dialog";
import { AccountDeviceMap, type AccountDevice } from "./AccountDeviceMap";
import { removeAccountDevice } from "./artai-device-removal";
import { appAtomRegistry } from "../../state/atom-registry";
import { removeArtaiRoutes } from "../../connection/catalog";
import { useConnectionController } from "./useConnectionController";

async function fetchDevices(auth: string): Promise<AccountDevice[]> {
  if (!auth) return [];
  const response = await fetch("https://relay.artai.top/connect/devices?includeOffline=1", {
    headers: { Authorization: "Bearer " + auth },
  });
  if (!response.ok) throw new Error("获取设备列表失败");
  return response.json();
}

export function ArtaiDevices() {
  return native ? <AccountDevices /> : null;
}
function AccountDevices() {
  const { connectPairingUrl } = useConnectionController();
  const signed = useSyncExternalStore(subscribeSigned, getSigned);
  const [devices, setDevices] = useState<AccountDevice[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    let timeout: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const auth = await token();
        const list = await fetchDevices(auth);
        if (active) {
          setError("");
          setDevices(list);
        }
      } catch {
        if (active) {
          setError("无法刷新设备，请重试");
        }
      }
      if (active) timeout = setTimeout(load, 15000);
    }
    void load();
    return () => {
      active = false;
      clearTimeout(timeout);
    };
  }, [revision, signed]);
  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await action();
      setRevision((previous) => previous + 1);
    } catch {
      setError("操作未完成，请重试");
    }
    setBusy(false);
  }
  function confirmRemoval(device: AccountDevice) {
    Dialog.confirm({
      title: "移除设备？",
      message: device.name + "\n设备 ID：" + device.id,
      cancelText: "取消",
      confirmText: "移除",
      destructive: true,
      onConfirm: () =>
        void run(async () => {
          const auth = await token();
          await removeAccountDevice(device.id, auth, {
            routePort: (token, id) => native!.routePort(token, id),
            forgetRoute: (token, id) => native!.forgetRoute(token, id),
            removePort: async (port) => {
              const result = await runAtomCommand(appAtomRegistry, removeArtaiRoutes, [port]);
              if (result._tag !== "Success") throw new Error("未能清除设备连接");
            },
            request: fetch,
          });
          setDevices((current) => current.filter((item) => item.id !== device.id));
        }),
    });
  }
  return (
    <View className="mb-5 gap-4">
      <ListSection title="艺用智能账号">
        <ListRow
          icon="person.crop.circle"
          label={signed === null ? "正在检查账号…" : signed ? "退出艺用智能账号" : "登录艺用智能"}
          disabled={busy || signed === null}
          onPress={() => void run(signed ? logout : login)}
        />
      </ListSection>
      {signed ? (
        <AccountDeviceMap
          devices={devices}
          busy={busy}
          onRemove={confirmRemoval}
          onConnect={(device) =>
            void run(async () => {
              const result = await connectPairingUrl(await native!.pair(await token(), device.id));
              if (result._tag !== "Success") throw new Error("设备连接失败");
            })
          }
        />
      ) : null}
      {error ? (
        <AppText accessibilityRole="alert" className="text-danger-foreground">
          {error}
        </AppText>
      ) : null}
    </View>
  );
}
