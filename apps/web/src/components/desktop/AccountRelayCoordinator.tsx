import { useEffect, useEffectEvent, useRef } from "react";
import { connectAccountDevice, relayBindingKey } from "../../connection/accountRelay";
import { useEnvironments } from "../../state/environments";
import { usePlatformAccount } from "../settings/PlatformAccountSettings";

export function AccountRelayCoordinator() {
  const account = window.desktopBridge?.platformAccount;
  const { status } = usePlatformAccount(account);
  const { environments, isReady } = useEnvironments();
  const attempts = useRef(
    new Map<string, { at: number; port: number | undefined; pending: boolean }>(),
  );
  const sync = useEffectEvent(() => {
    if (!account?.pair || !status || !isReady) return;
    const active = new Set<string>();
    for (const device of status.devices) {
      if (!status.signedIn || !status.accountId || !device.online) continue;
      const key = relayBindingKey(status.accountId, device.id);
      active.add(key);
      const last = attempts.current.get(key);
      const id = localStorage.getItem(key);
      const environment = id ? environments.find((item) => item.environmentId === id) : undefined;
      if (last?.pending || (last && Date.now() - last.at < 30000)) continue;
      if (
        last?.port &&
        last.port === device.localPort &&
        environment &&
        (!environment.entry.enabled || environment.connection.phase === "connected")
      )
        continue;
      const attempt = { at: Date.now(), port: device.localPort, pending: true };
      attempts.current.set(key, attempt);
      void connectAccountDevice(account, status.accountId, device.id)
        .then(() => account.status())
        .then((fresh) => {
          attempt.port = fresh.devices.find((peer) => peer.id === device.id)?.localPort;
        })
        .catch(() => {})
        .finally(() => {
          attempt.pending = false;
        });
    }
    for (const key of attempts.current.keys()) {
      if (!active.has(key)) attempts.current.delete(key);
    }
  });
  useEffect(() => {
    sync();
  }, [status, isReady]);
  return null;
}
