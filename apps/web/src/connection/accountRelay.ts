import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, type DesktopBridge } from "@t3tools/contracts";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { connectAccountRelay } from "./onboarding";

type Account = NonNullable<DesktopBridge["platformAccount"]>;
const pending = new Map<string, Promise<EnvironmentId>>();

export function relayBindingKey(accountId: string, deviceId: string) {
  return "t3.artai.environment." + JSON.stringify([accountId, deviceId]);
}

export function connectAccountDevice(account: Account, accountId: string, deviceId: string) {
  const key = relayBindingKey(accountId, deviceId);
  const current = pending.get(key);
  if (current) return current;
  const operation = (async () => {
    if (!account.pair) throw new Error("当前客户端不支持自动配对。");
    const pairingUrl = await account.pair(deviceId);
    const status = await account.status();
    const port = status.devices.find((device) => device.id === deviceId)?.localPort;
    if (
      !status.signedIn ||
      status.accountId !== accountId ||
      !port ||
      new URL(pairingUrl).origin !== "http://127.0.0.1:" + port
    ) {
      throw new Error("账号或中继线路已变化，请重试。");
    }
    const previous = localStorage.getItem(key);
    const result = await runAtomCommand(
      appAtomRegistry,
      connectAccountRelay,
      {
        pairingUrl,
        ...(previous ? { expectedEnvironmentId: EnvironmentId.make(previous) } : {}),
      },
      { reportFailure: false },
    );
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    localStorage.setItem(key, result.value);
    return result.value;
  })().finally(() => pending.delete(key));
  pending.set(key, operation);
  return operation;
}
