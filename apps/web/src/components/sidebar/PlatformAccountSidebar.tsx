import type { DesktopBridge } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { LogInIcon, LogOutIcon, MonitorIcon } from "lucide-react";
import { useEffect, useState } from "react";

type Account = NonNullable<DesktopBridge["platformAccount"]>;

export function PlatformAccountSidebar({ settings = false }: { settings?: boolean } = {}) {
  const account = window.desktopBridge?.platformAccount;
  return account ? <AccountDevices account={account} settings={settings} /> : null;
}

function AccountDevices({ account, settings }: { account: Account; settings: boolean }) {
  const [status, setStatus] = useState<Awaited<ReturnType<Account["status"]>>>();
  const [failedDevice, setFailedDevice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"status" | "action" | null>(null);
  const gt = useGT();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 挂载时订阅主进程设备状态并定时检查上下线。
  useEffect(() => {
    let active = true;
    let timer: number;
    let request = 0;
    async function refresh() {
      request = request + 1;
      const current = request;
      window.clearTimeout(timer);
      try {
        const result = await account.status();
        if (active && current === request) {
          setStatus(result);
          setFailedDevice((id) =>
            result.devices.some((device) => device.id === id && device.online) ? id : null,
          );
          setError(null);
        }
      } catch {
        if (active && current === request) setError("status");
      }
      if (active && current === request) timer = window.setTimeout(refresh, 15000);
    }
    window.addEventListener("platform-account-refresh", refresh);
    void refresh();
    return () => {
      active = false;
      window.removeEventListener("platform-account-refresh", refresh);
      window.clearTimeout(timer);
    };
  }, [account]);
  async function act(action: () => Promise<void>, deviceId?: string) {
    setBusy(true);
    setError(null);
    try {
      await action();
      if (deviceId) setFailedDevice(null);
      window.dispatchEvent(new Event("platform-account-refresh"));
    } catch {
      if (deviceId) setFailedDevice(deviceId);
      setError("action");
    }
    setBusy(false);
  }

  const devices = (status?.devices ?? []).filter(
    (device) => settings || (device.online === true && device.id !== failedDevice),
  );
  if (!settings && (!status?.signedIn || error === "status" || devices.length === 0)) return null;

  return (
    <section aria-label={gt("设备互联")} className="mb-2 space-y-1 px-1">
      {status?.signedIn ? (
        <>
          {settings && (
            <div className="flex items-center justify-between text-xs font-semibold">
              <T>我的设备</T>
              <button
                type="button"
                aria-label={gt("退出登录")}
                disabled={busy}
                onClick={() => void act(account.logout)}
              >
                <LogOutIcon className="size-4" />
              </button>
            </div>
          )}
          {settings && devices.length === 0 && (
            <p className="text-xs text-muted-foreground">
              <T>暂无其他设备</T>
            </p>
          )}
          {devices.map((device) => (
            <button
              type="button"
              key={device.id}
              disabled={!device.online || busy}
              className="flex w-full items-center gap-2 rounded px-2 py-1 text-sm hover:bg-sidebar-row-hover disabled:opacity-60"
              onClick={() => void act(() => account.connect(device.id), device.id)}
            >
              <MonitorIcon className="size-4 shrink-0" />
              <span className="truncate">{device.name}</span>
              <span className="ml-auto text-xs">{device.online ? gt("在线") : gt("离线")}</span>
            </button>
          ))}
        </>
      ) : (
        <button
          type="button"
          disabled={busy}
          onClick={() => void act(account.login)}
          className="flex w-full items-center justify-center gap-2 rounded-md bg-primary px-3 py-2 text-sm font-semibold text-primary-foreground hover:opacity-90"
        >
          <LogInIcon className="size-4" />
          {busy ? gt("正在登录…") : gt("登录")}
        </button>
      )}
      {settings && error && (
        <p role="status" className="text-xs text-muted-foreground">
          {error === "status" ? gt("设备状态暂时不可用") : gt("操作未完成，请重试")}
        </p>
      )}
    </section>
  );
}
