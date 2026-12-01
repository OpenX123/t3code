import { EnvironmentId, type DesktopBridge } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState, useSyncExternalStore } from "react";
import { Button } from "../ui/button";
import { SettingsRow } from "./settingsLayout";
import {
  connectAccountDevice,
  useAccountRelayError,
  withAccountDeviceRemoval,
} from "../../connection/accountRelay";
import { requestConfirmDialog } from "~/confirmDialog";

type Account = NonNullable<DesktopBridge["platformAccount"]>;

export type PlatformDevice = Awaited<ReturnType<Account["status"]>>["devices"][number];

export const platformEnvironmentId = (device: PlatformDevice) =>
  EnvironmentId.make("artai:" + device.id);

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

  async function remove(
    device: PlatformDevice,
    afterRemove?: (device: PlatformDevice) => Promise<void>,
  ) {
    if (!account) return;
    const confirmed = await requestConfirmDialog(
      gt(
        "Remove {name} ({id}) from your account? It will need to sign in again. Its projects and conversations stay on the host.",
        { name: device.name, id: device.id },
      ),
      { variant: "destructive" },
    );
    if (confirmed !== true) return;
    const removeSelected = async () => {
      const fresh = await account.status();
      if (!fresh.signedIn || fresh.accountId !== status?.accountId) throw new Error("账号已变化");
      const selected = fresh.devices.find((item) => item.id === device.id) ?? device;
      await account.remove(selected.id);
      await afterRemove?.(selected);
    };
    await act(() =>
      status?.accountId
        ? withAccountDeviceRemoval(status.accountId, device.id, removeSelected)
        : removeSelected(),
    );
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
      title={gt("Artai account")}
      description={
        error ? (
          <span role="status">
            {error === "status"
              ? gt("Device status is temporarily unavailable.")
              : gt("Could not finish the action. Try again.")}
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
          {!status ? gt("Checking account…") : status.signedIn ? gt("Sign out") : gt("Sign in")}
        </Button>
      }
    />
  );
}

export function PlatformDeviceRow({
  device,
  platform,
  connected = false,
  onRemove,
}: {
  device: PlatformDevice;
  platform: PlatformState;
  connected?: boolean;
  onRemove: (device: PlatformDevice) => void;
}) {
  const gt = useGT();
  const connectionError = useAccountRelayError(platform.status?.accountId, device.id);
  const relayIssue = device.relayIssue ?? connectionError;
  if (!platform.account) return null;
  const account = platform.account;
  return (
    <SettingsRow
      title={device.name}
      description={
        <>
          <span className="font-mono">{device.id.slice(-8)}</span>
          {relayIssue && (
            <span role="status" className="block text-error">
              {relayIssue}
            </span>
          )}
        </>
      }
      status={device.online ? (connected ? gt("Online · connected") : gt("Online")) : gt("Offline")}
      control={
        <div className="flex items-center gap-2">
          {device.online && (!connected || relayIssue) && (
            <Button
              size="sm"
              variant="outline"
              disabled={platform.busy}
              onClick={() =>
                void platform.act(async () => {
                  if (account.pair && platform.status?.accountId) {
                    await connectAccountDevice(
                      account,
                      platform.status.accountId,
                      device.id,
                      device.savedPort,
                    );
                  } else {
                    await account.connect(device.id);
                  }
                })
              }
            >
              {relayIssue ? gt("Retry") : gt("Connect")}
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost-destructive"
            disabled={platform.busy}
            aria-label={gt("Remove {name} ({id})", { name: device.name, id: device.id.slice(-8) })}
            onClick={() => onRemove(device)}
          >
            {gt("Remove")}
          </Button>
        </div>
      }
    />
  );
}
