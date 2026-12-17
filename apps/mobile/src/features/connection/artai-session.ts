import { AuthRequest, exchangeCodeAsync, refreshAsync } from "expo-auth-session";
import { requireOptionalNativeModule } from "expo";
import * as SecureStore from "expo-secure-store";
import { useEffect } from "react";
import { AppState } from "react-native";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { removeArtaiRoutes } from "../../connection/catalog";

export const native = requireOptionalNativeModule<{
  pair(token: string, id: string): Promise<string>;
  routingState(token: string): Promise<{ generation: number; ids: string[] }>;
  environmentId(token: string, id: string): Promise<string | null>;
  bindEnvironment(token: string, id: string, environment: string): Promise<void>;
  refresh(token: string): Promise<void>;
  prestart?(): Promise<void>;
  routePort(token: string, id: string): Promise<number>;
  forgetRoute(token: string, id: string): Promise<void>;
  stopRoutes(): Promise<number[]>;
  disconnect(): Promise<void>;
}>("ArtaiConnect");
const base = "https://sso.artai.top/realms/t3/protocol/openid-connect";
const discovery = { authorizationEndpoint: base + "/auth", tokenEndpoint: base + "/token" };
const clientId = "t3-desktop";
const redirectUri = "artai-t3code://oauth";
const key = "artai.refresh";
let signed: boolean | null = null;
const listeners = new Set<() => void>();
export const getSigned = () => signed;
export function subscribeSigned(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function setSigned(value: boolean) {
  if (value === signed) return;
  signed = value;
  for (const listener of listeners) listener();
}

let access = "";
let expiry = 0;
let verifiedAt = 0;
let refreshing: Promise<string> | undefined;
let generation = 0;
let clearing = false;
const pendingRouteTasks = new Set<Promise<unknown>>();
export async function withAccountRoutes<T>(
  action: (auth: string, active: () => boolean) => Promise<T>,
) {
  const current = generation;
  const auth = await token();
  const active = () => current === generation && !clearing && signed === true;
  if (!auth || !active()) throw new Error("账号当前未登录");
  const task = action(auth, active);
  pendingRouteTasks.add(task);
  try {
    return await task;
  } finally {
    pendingRouteTasks.delete(task);
  }
}
let storingCredential: Promise<void> = Promise.resolve();
async function save(
  tokens: { accessToken: string; refreshToken?: string; expiresIn?: number },
  current: number,
) {
  if (current !== generation) throw new Error("登录已取消");
  const next = tokens.refreshToken;
  if (next) {
    storingCredential = storingCredential
      .catch(() => {})
      .then(async () => {
        if (current === generation) await SecureStore.setItemAsync(key, next);
      });
    await storingCredential;
  }
  if (current !== generation) throw new Error("登录已取消");
  access = tokens.accessToken;
  verifiedAt = Date.now();
  expiry = verifiedAt + (tokens.expiresIn ?? 60) * 1000;
  setSigned(true);
  await native?.refresh(access);
  return current === generation ? access : "";
}
export async function token(validate = false) {
  if (clearing) return "";
  if (!validate && !refreshing && access && Date.now() < expiry - 30000) {
    await native?.refresh(access);
    return access;
  }
  if (!refreshing) {
    const current = generation;
    refreshing = (async () => {
      const refreshToken = await SecureStore.getItemAsync(key);
      if (current !== generation) return "";
      if (!refreshToken) {
        setSigned(false);
        return "";
      }
      try {
        return await save(await refreshAsync({ clientId, refreshToken }, discovery), current);
      } catch (error) {
        if (
          current === generation &&
          error instanceof Error &&
          "code" in error &&
          error.code === "invalid_grant"
        ) {
          generation++;
          setSigned(false);
          access = "";
          await clearLocalSession();
          return "";
        }
        throw error;
      }
    })().finally(() => {
      refreshing = undefined;
    });
  }
  return refreshing;
}
export async function login() {
  const current = generation;
  const req = new AuthRequest({
    clientId,
    redirectUri,
    scopes: ["openid", "profile", "offline_access"],
    usePKCE: true,
  });
  const result = await req.promptAsync(discovery);
  if (result.type !== "success" || !result.params.code || !req.codeVerifier) return;
  await save(
    await exchangeCodeAsync(
      {
        clientId,
        redirectUri,
        code: result.params.code,
        extraParams: { code_verifier: req.codeVerifier },
      },
      discovery,
    ),
    current,
  );
}
async function clearLocalSession() {
  access = "";
  expiry = 0;
  await storingCredential.catch(() => {});
  await SecureStore.deleteItemAsync(key);
  await Promise.allSettled(pendingRouteTasks);
  const ports = await native?.stopRoutes();
  if (ports?.length) {
    const result = await runAtomCommand(appAtomRegistry, removeArtaiRoutes, ports);
    if (result._tag !== "Success") throw new Error("未能清除设备连接");
  }
  await native?.disconnect();
}

export async function logout() {
  generation++;
  clearing = true;
  setSigned(false);
  try {
    await refreshing?.catch(() => {});
    const refreshToken = await SecureStore.getItemAsync(key).catch(() => null);
    await clearLocalSession();
    if (refreshToken)
      await fetch(base + "/logout", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: clientId, refresh_token: refreshToken }).toString(),
      }).catch(() => {});
  } finally {
    clearing = false;
  }
}
export function startArtaiSessionRestore() {
  if (!native) return;
  const restore = (validate = false) => {
    void token(validate).catch(() => {});
  };
  void native.prestart?.().catch(() => {});
  restore();
  const timer = setInterval(() => restore(Date.now() - verifiedAt >= 60000), 15000);
  const subscription = AppState.addEventListener("change", (state) => {
    if (state === "active") restore(true);
  });
  return () => {
    clearInterval(timer);
    subscription.remove();
  };
}

export function useArtaiSessionRestore() {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Owns the native account refresh timer and AppState foreground subscription while mounted.
  useEffect(startArtaiSessionRestore, []);
}
