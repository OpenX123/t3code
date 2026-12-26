import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { artaiPairingError, artaiRegistrationError } from "@t3tools/shared/artaiRelay";
import { useEffect } from "react";
import { AppState } from "react-native";
import { removeArtaiRoutes } from "../../connection/catalog";
import { accountRelayStatus, connectAccountRelay } from "../../connection/onboarding";
import { appAtomRegistry } from "../../state/atom-registry";
import type { AccountDevice } from "./AccountDeviceMap";
import { native, getSigned, subscribeSigned, withAccountRoutes } from "./artai-session";

const empty: readonly AccountDevice[] = [];
let devices: readonly AccountDevice[] = empty;
const listeners = new Set<() => void>();
const ready = new Set<string>();
let routeGeneration = -1;
const pairing = new Map<string, Promise<void>>();
const removing = new Map<string, Promise<void>>();
let syncing: Promise<void> | undefined;
export const getDevices = () => devices;
export const subscribeDevices = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

function publish(next: readonly AccountDevice[]) {
  devices = next;
  for (const listener of listeners) listener();
}

function markReady(id: string) {
  ready.add(id);
  const device = devices.find((item) => item.id === id);
  if (device?.relayIssue) {
    const { relayIssue: _issue, ...recovered } = device;
    publish(devices.map((item) => (item.id === id ? recovered : item)));
  }
}

export function connectDevice(id: string) {
  if (removing.has(id)) return Promise.reject(new Error("设备正在移除。"));
  const previous = pairing.get(id);
  if (previous) return previous;
  const task = withAccountRoutes(async (auth, active) => {
    const expected = await native!.environmentId(auth, id);
    const previousPort = expected ? await native!.routePort(auth, id) : undefined;
    if (!active()) return;
    const pairingUrl = await native!.pair(auth, id).catch((cause: unknown) => {
      const detail = artaiPairingError(cause);
      if (active())
        publish(
          devices.map((device) => (device.id === id ? { ...device, relayIssue: detail } : device)),
        );
      throw new Error(detail);
    });
    if (!active()) return;
    const result = await runAtomCommand(appAtomRegistry, connectAccountRelay, {
      pairingUrl,
      deviceId: id,
      ...(previousPort ? { previousPort } : {}),
      ...(expected ? { expectedEnvironmentId: EnvironmentId.make(expected) } : {}),
    });
    if (result._tag !== "Success") {
      const detail = artaiRegistrationError(squashAtomCommandFailure(result));
      if (active())
        publish(
          devices.map((device) => (device.id === id ? { ...device, relayIssue: detail } : device)),
        );
      throw new Error(detail);
    }
    if (!active()) return;
    await native!.bindEnvironment(auth, id, result.value);
    const state = await native!.routingState(auth);
    if (!active()) return;
    if (state.generation !== routeGeneration) ready.clear();
    routeGeneration = state.generation;
    markReady(id);
  }).finally(() => pairing.delete(id));
  pairing.set(id, task);
  return task;
}

export function withDeviceRemoval(id: string, remove: () => Promise<void>) {
  const existing = removing.get(id);
  if (existing) return existing;
  const task = (async () => {
    await pairing.get(id)?.catch(() => {});
    await remove();
    publish(devices.filter((device) => device.id !== id));
  })().finally(() => removing.delete(id));
  removing.set(id, task);
  return task;
}

export async function forgetLocalRoute(auth: string, id: string) {
  const port = await native!.routePort(auth, id);
  const bound = await native!.environmentId(auth, id);
  const result = await runAtomCommand(appAtomRegistry, removeArtaiRoutes, {
    deviceId: id,
    port,
    ...(bound ? { environmentId: EnvironmentId.make(bound) } : {}),
  });
  if (result._tag !== "Success") throw new Error("未能清除设备连接");
  await native!.forgetRoute(auth, id);
  ready.delete(id);
}

async function restoredRelayStatus(auth: string, id: string) {
  const environment = await native!.environmentId(auth, id);
  if (!environment) return null;
  const port = await native!.routePort(auth, id);
  if (!port) return null;
  const result = await runAtomCommand(appAtomRegistry, accountRelayStatus, {
    environmentId: EnvironmentId.make(environment),
    deviceId: id,
    port,
  });
  return result._tag === "Success" ? result.value : null;
}

export function refreshDevices() {
  if (!native || getSigned() !== true) return Promise.resolve();
  if (syncing) return syncing;
  syncing = withAccountRoutes(async (auth, active) => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    let next: AccountDevice[];
    try {
      const response = await fetch("https://relay.artai.top/connect/devices?includeOffline=1", {
        headers: { Authorization: "Bearer " + auth },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error("无法刷新设备");
      next = await response.json();
    } finally {
      clearTimeout(timeout);
    }
    if (!active()) return;
    publish(
      next.map((device) => {
        const issue =
          device.online && devices.find((previous) => previous.id === device.id)?.relayIssue;
        return issue ? { ...device, relayIssue: issue } : device;
      }),
    );
    const state = await native!.routingState(auth);
    if (state.generation !== routeGeneration) {
      ready.clear();
      routeGeneration = state.generation;
    }
    for (const id of state.ids) {
      if (!active()) return;
      if (!next.some((device) => device.id === id)) {
        await withDeviceRemoval(id, () => forgetLocalRoute(auth, id));
      }
    }
    for (const id of ready) {
      if (!next.some((device) => device.id === id && device.online)) ready.delete(id);
    }
    // Native startup already restores saved ports. Let the existing connection finish
    // before deciding to replace its credentials. A failed restore is retried next refresh.
    const pending: AccountDevice[] = [];
    for (const device of next) {
      if (!active()) return;
      if (!device.online || ready.has(device.id)) continue;
      const status = state.ids.includes(device.id)
        ? await restoredRelayStatus(auth, device.id).catch(() => null)
        : null;
      if (!active()) return;
      if (!devices.some((current) => current.id === device.id)) continue;
      if (status === "connected") markReady(device.id);
      else if (status !== "connecting") pending.push(device);
    }
    return { next: pending, active };
  })
    .then(async (batch) => {
      if (!batch) return;
      const { next, active } = batch;
      for (const device of next) {
        if (!active()) return;
        // 单台电脑暂时无法配对时，继续连接同账号的其他电脑，下次轮询再试。
        if (!ready.has(device.id) && devices.some((current) => current.id === device.id)) {
          await connectDevice(device.id).catch(() => {});
        }
      }
    })
    .finally(() => {
      syncing = undefined;
    });
  return syncing;
}

export function useArtaiDiscovery() {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 挂载期间订阅系统前后台事件并轮询中继目录，卸载时停止。
  useEffect(() => {
    if (!native) return;
    function check() {
      if (!getSigned()) {
        ready.clear();
        publish(empty);
        return;
      }
      void refreshDevices().catch(() => {});
    }
    const unsubscribe = subscribeSigned(check);
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") check();
    });
    const interval = setInterval(check, 15000);
    check();
    return () => {
      unsubscribe();
      subscription.remove();
      clearInterval(interval);
    };
  }, []);
}
