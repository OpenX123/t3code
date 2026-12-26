import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopBridge } from "@t3tools/contracts/ipc";
import { artaiPairingError, artaiRegistrationError } from "@t3tools/shared/artaiRelay";
import * as Schema from "effect/Schema";
import { useSyncExternalStore } from "react";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { connectAccountRelay } from "./onboarding";

type Account = NonNullable<DesktopBridge["platformAccount"]>;
const pending = new Map<string, Promise<EnvironmentId>>();
const removing = new Map<string, Promise<void>>();
const failures = new Map<string, string>();
const listeners = new Set<() => void>();
class RelayOperationError extends Schema.TaggedError<RelayOperationError>()("RelayOperationError", {
  message: Schema.String,
}) {}
const isRelayOperationError = Schema.is(RelayOperationError);
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
function setFailure(key: string, message?: string) {
  if (failures.get(key) === message) return;
  if (message) failures.set(key, message);
  else failures.delete(key);
  for (const listener of listeners) listener();
}

export function useAccountRelayError(accountId?: string, deviceId?: string) {
  return useSyncExternalStore(subscribe, () =>
    accountId && deviceId ? failures.get(relayBindingKey(accountId, deviceId)) : undefined,
  );
}

export function withAccountDeviceRemoval(
  accountId: string,
  deviceId: string,
  remove: () => Promise<void>,
) {
  const key = relayBindingKey(accountId, deviceId);
  const current = removing.get(key);
  if (current) return current;
  const operation = (async () => {
    await pending.get(key)?.catch(() => {});
    await remove();
    setFailure(key);
  })().finally(() => removing.delete(key));
  removing.set(key, operation);
  return operation;
}

export function relayBindingKey(accountId: string, deviceId: string) {
  return "t3.artai.environment." + JSON.stringify([accountId, deviceId]);
}

export function connectAccountDevice(
  account: Account,
  accountId: string,
  deviceId: string,
  previousPort?: number,
) {
  const key = relayBindingKey(accountId, deviceId);
  if (removing.has(key)) return Promise.reject(new Error("设备正在移除。"));
  const current = pending.get(key);
  if (current) return current;
  const operation = (async () => {
    if (!account.pair) throw new RelayOperationError({ message: "当前客户端不支持自动配对。" });
    const pairingUrl = await account.pair(deviceId).catch((cause: unknown) => {
      throw new RelayOperationError({ message: artaiPairingError(cause) });
    });
    const status = await account.status().catch(() => {
      throw new RelayOperationError({ message: "无法确认账号设备列表，请检查中继连接。" });
    });
    const port = status.devices.find((device) => device.id === deviceId)?.localPort;
    if (
      !status.signedIn ||
      status.accountId !== accountId ||
      !port ||
      new URL(pairingUrl).origin !== "http://127.0.0.1:" + port
    ) {
      throw new RelayOperationError({ message: "账号或中继线路已变化，请重试。" });
    }
    const previous = localStorage.getItem(key);
    const result = await runAtomCommand(
      appAtomRegistry,
      connectAccountRelay,
      {
        pairingUrl,
        deviceId,
        ...(previousPort ? { previousPort } : {}),
        ...(previous ? { expectedEnvironmentId: EnvironmentId.make(previous) } : {}),
      },
      { reportFailure: false },
    );
    if (result._tag === "Failure")
      throw new RelayOperationError({
        message: artaiRegistrationError(squashAtomCommandFailure(result)),
      });
    localStorage.setItem(key, result.value);
    setFailure(key);
    return result.value;
  })()
    .catch((cause: unknown) => {
      const detail = isRelayOperationError(cause) ? cause.message : "未能保存中继线路，请重试。";
      setFailure(key, detail);
      throw new Error(detail);
    })
    .finally(() => pending.delete(key));
  pending.set(key, operation);
  return operation;
}
