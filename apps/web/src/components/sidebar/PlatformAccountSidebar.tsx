import type { DesktopBridge } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { LogInIcon, LogOutIcon, MonitorIcon } from "lucide-react";
import { useEffect, useState } from "react";

type Account = NonNullable<DesktopBridge["platformAccount"]>;

export function PlatformAccountSidebar() {
  const account = window.desktopBridge?.platformAccount;
  return account ? <AccountDevices account={account} /> : null;
}

function AccountDevices({ account }: { account: Account }) {
  const [status, setStatus] = useState<Awaited<ReturnType<Account["status"]>>>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"status" | "action" | null>(null);
  const gt = useGT();
  const [updates] = useState(() => new EventTarget());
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

  return (
    <section aria-label={gt("艺用智能账号")} className="mb-2 space-y-1 px-1">
      {status?.signedIn ? (
        <>
          <div className="flex items-center justify-between text-xs font-semibold">
            <T>我的设备</T>
            <button
              type="button"
              aria-label={gt("退出艺用智能账号")}
              disabled={busy}
              onClick={() => void act(account.logout)}
            >
              <LogOutIcon className="size-4" />
            </button>
          </div>
          {status.devices.length === 0 && (
            <p className="text-xs text-muted-foreground">
              <T>暂无其他设备</T>
            </p>
          )}
          {status.devices.map((device) => (
            <button
              type="button"
              key={device.id}
              disabled={!device.online || busy}
              className="flex w-full items-center gap-2 rounded px-2 py-1 text-sm hover:bg-sidebar-row-hover disabled:opacity-60"
              onClick={() => void act(() => account.connect(device.id))}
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
          {busy ? gt("正在登录…") : gt("登录艺用智能")}
        </button>
      )}
      {error && (
        <p role="status" className="text-xs text-muted-foreground">
          {error === "status" ? gt("设备状态暂时不可用") : gt("操作未完成，请重试")}
        </p>
      )}
    </section>
  );
}
