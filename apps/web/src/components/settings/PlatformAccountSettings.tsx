import { EnvironmentId, type DesktopBridge } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";
import { Button } from "../ui/button";
import { SettingsRow } from "./settingsLayout";
import { requestConfirmDialog } from "~/confirmDialog";

type Account = NonNullable<DesktopBridge["platformAccount"]>;

type Device = Awaited<ReturnType<Account["status"]>>["devices"][number];

export const platformEnvironmentId = (device: Device) => EnvironmentId.make("artai:" + device.id);

export function usePlatformAccount(account: Account | undefined) {
  const [status, setStatus] = useState<Awaited<ReturnType<Account["status"]>>>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"status" | "action" | null>(null);
  const gt = useGT();
  const [updates] = useState(() => new EventTarget());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 挂载时订阅主进程设备状态并定时检查上下线。
  useEffect(() => {
    if (!account) return;
    const platform = account;
    let active = true;
    let timer: number;
    let request = 0;
    async function refresh() {
      request = request + 1;
      const current = request;
      window.clearTimeout(timer);
      try {
        const result = await platform.status();
        if (active && current === request) {
          setStatus(result);
          setError(null);
        }
      } catch {
        if (active && current === request) setError("status");
      }
      if (active && current === request) timer = window.setTimeout(refresh, 15000);
    }
    updates.addEventListener("refresh", refresh);
    void refresh();
    return () => {
      active = false;
      updates.removeEventListener("refresh", refresh);
      window.clearTimeout(timer);
    };
  }, [account, updates]);
  async function act(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await action();
      updates.dispatchEvent(new Event("refresh"));
    } catch {
      setError("action");
    }
    setBusy(false);
  }

  async function remove(device: Device, afterRemove?: () => Promise<void>) {
    if (!account) return;
    const confirmed = await requestConfirmDialog(
      gt("从艺用智能账号移除 {name}（{id}）？此设备需要重新登录才能连接。", device),
      { variant: "destructive" },
    );
    if (confirmed !== true) return;
    await act(async () => {
      await account.remove(device.id);
      if (afterRemove) await afterRemove();
    });
  }
  return { account, status, busy, error, act, remove };
}

type PlatformState = ReturnType<typeof usePlatformAccount>;

export function PlatformAccountSettings({ platform }: { platform: PlatformState }) {
  const gt = useGT();
  const { account, status, busy, error, act } = platform;
  if (!account) return null;
  return (
    <SettingsRow
      title={gt("艺用智能账号")}
      description={
        error ? (
          <span role="status">
            {error === "status" ? gt("设备状态暂时不可用") : gt("操作未完成，请重试")}
          </span>
        ) : undefined
      }
      control={
        <Button
          size="sm"
          variant={status?.signedIn ? "outline" : "default"}
          disabled={busy || (!status && !error)}
          onClick={() => void act(status?.signedIn ? account.logout : account.login)}
        >
          {status?.signedIn ? gt("退出账号") : gt("登录艺用智能")}
        </Button>
      }
    />
  );
}

export function PlatformDeviceRow({
  device,
  platform,
}: {
  device: Device;
  platform: PlatformState;
}) {
  const gt = useGT();
  if (!platform.account) return null;
  const account = platform.account;
  return (
    <SettingsRow
      title={device.name}
      description={device.id}
      status={device.online ? gt("在线") : gt("离线")}
      control={
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={platform.busy || !device.online}
            onClick={() => void platform.act(() => account.connect(device.id))}
          >
            {gt("连接")}
          </Button>
          <Button
            size="sm"
            variant="ghost-destructive"
            disabled={platform.busy}
            onClick={() => void platform.remove(device)}
          >
            {gt("移除")}
          </Button>
        </div>
      }
    />
  );
}
