import { AuthRequest, exchangeCodeAsync, refreshAsync } from "expo-auth-session";
import { requireOptionalNativeModule } from "expo";
import * as SecureStore from "expo-secure-store";
import { useEffect, useState } from "react";
import { useGT } from "gt-react-native";
import { AppState, Button, Text, View } from "react-native";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { removeArtaiRoutes } from "../../connection/catalog";
import { useConnectionController } from "./useConnectionController";

const native = requireOptionalNativeModule<{
  pair(token: string, id: string): Promise<string>;
  refresh(token: string): Promise<void>;
  stopRoutes(): Promise<number[]>;
  disconnect(): Promise<void>;
}>("ArtaiConnect");
const base = "https://sso.artai.top/realms/t3/protocol/openid-connect";
const discovery = { authorizationEndpoint: base + "/auth", tokenEndpoint: base + "/token" };
const clientId = "t3-desktop";
const redirectUri = "artai-t3code://oauth";
const key = "artai.refresh";
let access = "";
let expiry = 0;
let refreshing: Promise<string> | undefined;
let generation = 0;
let clearing = false;
async function save(
  tokens: { accessToken: string; refreshToken?: string; expiresIn?: number },
  current: number,
) {
  if (current !== generation) throw new Error("登录已取消");
  if (tokens.refreshToken) await SecureStore.setItemAsync(key, tokens.refreshToken);
  if (current !== generation) throw new Error("登录已取消");
  await native?.refresh(tokens.accessToken);
  if (current !== generation) throw new Error("登录已取消");
  access = tokens.accessToken;
  expiry = Date.now() + (tokens.expiresIn ?? 60) * 1000;
  return access;
}
async function token() {
  if (clearing) return "";
  if (access && Date.now() < expiry - 30000) {
    await native?.refresh(access);
    return access;
  }
  if (!refreshing) {
    const current = generation;
    refreshing = (async () => {
      const refreshToken = await SecureStore.getItemAsync(key);
      if (!refreshToken) return "";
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
async function login() {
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
  const ports = await native?.stopRoutes();
  if (ports?.length) {
    const result = await runAtomCommand(appAtomRegistry, removeArtaiRoutes, ports);
    if (result._tag !== "Success") throw new Error("未能清除设备连接");
  }
  await native?.disconnect();
  await SecureStore.deleteItemAsync(key);
}

async function logout() {
  generation++;
  clearing = true;
  try {
    await refreshing?.catch(() => {});
    const refreshToken = await SecureStore.getItemAsync(key);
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
export function useArtaiSessionRestore() {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- renew native routes while the app is foregrounded and resubscribe when it resumes.
  useEffect(() => {
    if (!native) return;
    const restore = () => {
      void token().catch(() => {});
    };
    restore();
    const timer = setInterval(() => {
      if (AppState.currentState === "active") restore();
    }, 15000);
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") restore();
    });
    return () => {
      clearInterval(timer);
      subscription.remove();
    };
  }, []);
}
const deviceRefreshListeners = new Set<() => void>();

type Device = { id: string; name: string; online: boolean };
async function fetchDevices(auth: string): Promise<Device[]> {
  if (!auth) return [];
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch("https://relay.artai.top/connect/devices?includeOffline=1", {
      headers: { Authorization: "Bearer " + auth },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error("获取设备列表失败");
    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}

export function ArtaiDevices({ onlineOnly = false }: { onlineOnly?: boolean }) {
  return native ? <AccountDevices onlineOnly={onlineOnly} /> : null;
}
function AccountDevices({ onlineOnly }: { onlineOnly: boolean }) {
  const gt = useGT();
  const { connectPairingUrl } = useConnectionController();
  const [signed, setSigned] = useState(false);
  const [devices, setDevices] = useState<Device[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"status" | "action" | null>(null);
  const [failedDevices, setFailedDevices] = useState<ReadonlySet<string>>(() => new Set());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribe to account changes and poll relay presence only while this list is mounted.
  useEffect(() => {
    let refreshGeneration = 0;
    let timeout: ReturnType<typeof setTimeout>;
    async function load() {
      const current = ++refreshGeneration;
      clearTimeout(timeout);
      try {
        const auth = await token();
        if (current === refreshGeneration) setSigned(Boolean(auth));
        const list = await fetchDevices(auth);
        if (current === refreshGeneration) {
          setError(null);
          setDevices(list);
          setFailedDevices((old) =>
            old.size
              ? new Set(list.filter((d) => d.online && old.has(d.id)).map((d) => d.id))
              : old,
          );
        }
      } catch {
        if (current === refreshGeneration) {
          setError("status");
          setDevices([]);
        }
      }
      if (current === refreshGeneration) timeout = setTimeout(load, 15000);
    }
    const refresh = () => void load();
    deviceRefreshListeners.add(refresh);
    void load();
    return () => {
      refreshGeneration++;
      deviceRefreshListeners.delete(refresh);
      clearTimeout(timeout);
    };
  }, []);
  async function run(action: () => Promise<unknown>, deviceId?: string) {
    setBusy(true);
    setError(null);
    try {
      await action();
      for (const refresh of deviceRefreshListeners) refresh();
    } catch {
      if (deviceId) setFailedDevices((old) => new Set([...old, deviceId]));
      setError("action");
    }
    setBusy(false);
  }
  const visible = onlineOnly
    ? devices.filter((device) => device.online === true && !failedDevices.has(device.id))
    : devices;
  if (onlineOnly && (!signed || !visible.length)) return null;
  return (
    <View>
      {!onlineOnly && (
        <Button
          disabled={busy}
          title={signed ? gt("退出登录") : gt("登录")}
          onPress={() => void run(signed ? logout : login)}
        />
      )}
      {visible.map((d) => (
        <Button
          key={d.id}
          disabled={!d.online || busy}
          title={
            d.online ? gt("{name} · 在线", { name: d.name }) : gt("{name} · 离线", { name: d.name })
          }
          onPress={() =>
            void run(async () => {
              const result = await connectPairingUrl(await native!.pair(await token(), d.id));
              if (result._tag !== "Success") throw new Error("设备连接失败");
            }, d.id)
          }
        />
      ))}
      {!onlineOnly && error ? (
        <Text>
          {error === "status" ? gt("无法刷新设备，可重试或重新登录") : gt("操作未完成，请重试")}
        </Text>
      ) : null}
    </View>
  );
}
