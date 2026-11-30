import { EnvironmentId, type DesktopBridge } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState, useSyncExternalStore } from "react";
import { Button } from "../ui/button";
import { SettingsRow } from "./settingsLayout";
import { connectAccountDevice } from "../../connection/accountRelay";
import { requestConfirmDialog } from "~/confirmDialog";

type Account = NonNullable<DesktopBridge["platformAccount"]>;

type Device = Awaited<ReturnType<Account["status"]>>["devices"][number];

export const platformEnvironmentId = (device: Device) => EnvironmentId.make("artai:" + device.id);

type Snapshot = { status?: Awaited<ReturnType<Account["status"]>>; failed?: boolean };
const unknown: Snapshot = {};
const emptySnapshot = () => unknown;
const noop = () => () => {};

function createAccountStore(account: Account) {
  let value = unknown;
  let checked = -Infinity;
  let sequence = 0;
  let timer: number | undefined;
  const listeners = new Set<() => void>();
  const interval = 15000;
  async function refresh() {
    const current = ++sequence;
    checked = performance.now();
    try {
      const status = await account.status();
      if (sequence !== current) return;
      value = { status };
    } catch {
      if (sequence !== current) return;
      value = { ...value, failed: true };
    }
    for (const listener of listeners) listener();
  }
  function check() {
    if (performance.now() - checked >= interval) void refresh();
  }
  return {
    snapshot: () => value,
    refresh,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) {
        check();
        timer = window.setInterval(check, interval);
        window.addEventListener("focus", check);
      }
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          window.clearInterval(timer);
          window.removeEventListener("focus", check);
        }
      };
    },
  };
}

const stores = new WeakMap<Account, ReturnType<typeof createAccountStore>>();
export function usePlatformAccount(account: Account | undefined) {
  if (account && !stores.has(account)) stores.set(account, createAccountStore(account));
  const store = account && stores.get(account);
  const { status, failed } = useSyncExternalStore(
    store?.subscribe ?? noop,
    store?.snapshot ?? emptySnapshot,
    emptySnapshot,
  );
  const [busy, setBusy] = useState(false);
  const [actionFailed, setActionFailed] = useState(false);
  const error = actionFailed ? "action" : failed ? "status" : null;
  const gt = useGT();
  async function act(action: () => Promise<void>) {
    setBusy(true);
    setActionFailed(false);
    try {
      await action();
      await store?.refresh();
    } catch {
      setActionFailed(true);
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
          disabled={busy || !status}
          onClick={() => void act(status?.signedIn ? account.logout : account.login)}
        >
          {!status ? gt("正在确认账号状态") : status.signedIn ? gt("退出账号") : gt("登录艺用智能")}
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
            onClick={() =>
              void platform.act(async () => {
                if (account.pair && platform.status?.accountId) {
                  await connectAccountDevice(account, platform.status.accountId, device.id);
                } else {
                  await account.connect(device.id);
                }
              })
            }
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
