import { AuthRequest, exchangeCodeAsync, refreshAsync } from "expo-auth-session";
import { requireOptionalNativeModule } from "expo";
import * as SecureStore from "expo-secure-store";
import { useEffect, useState } from "react";
import { AppState, View } from "react-native";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AppText } from "../../components/ui/AppText";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import * as Dialog from "../../components/ui/Dialog";
import { AccountDeviceMap, type AccountDevice } from "./AccountDeviceMap";
import { removeAccountDevice } from "./artai-device-removal";
import { appAtomRegistry } from "../../state/atom-registry";
import { removeArtaiRoutes } from "../../connection/catalog";
import { useConnectionController } from "./useConnectionController";

const native = requireOptionalNativeModule<{
  pair(token: string, id: string): Promise<string>;
  refresh(token: string): Promise<void>;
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
async function fetchDevices(auth: string): Promise<AccountDevice[]> {
  if (!auth) return [];
  const response = await fetch("https://relay.artai.top/connect/devices?includeOffline=1", {
    headers: { Authorization: "Bearer " + auth },
  });
  if (!response.ok) throw new Error("获取设备列表失败");
  return response.json();
}

export function ArtaiDevices() {
  return native ? <AccountDevices /> : null;
}
function AccountDevices() {
  const { connectPairingUrl } = useConnectionController();
  const [signed, setSigned] = useState<boolean | null>(null);
  const [devices, setDevices] = useState<AccountDevice[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    let timeout: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const auth = await token();
        if (active) setSigned(Boolean(auth));
        const list = await fetchDevices(auth);
        if (active) {
          setError("");
          setDevices(list);
        }
      } catch {
        if (active) {
          setSigned((previous) => previous ?? false);
          setError("无法刷新设备，请重试");
        }
      }
      if (active) timeout = setTimeout(load, 15000);
    }
    void load();
    return () => {
      active = false;
      clearTimeout(timeout);
    };
  }, [revision]);
  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await action();
      setRevision((previous) => previous + 1);
    } catch {
      setError("操作未完成，请重试");
    }
    setBusy(false);
  }
  function confirmRemoval(device: AccountDevice) {
    Dialog.confirm({
      title: "移除设备？",
      message: device.name + "\n设备 ID：" + device.id,
      cancelText: "取消",
      confirmText: "移除",
      destructive: true,
      onConfirm: () =>
        void run(async () => {
          const auth = await token();
          await removeAccountDevice(device.id, auth, {
            routePort: (token, id) => native!.routePort(token, id),
            forgetRoute: (token, id) => native!.forgetRoute(token, id),
            removePort: async (port) => {
              const result = await runAtomCommand(appAtomRegistry, removeArtaiRoutes, [port]);
              if (result._tag !== "Success") throw new Error("未能清除设备连接");
            },
            request: fetch,
          });
          setDevices((current) => current.filter((item) => item.id !== device.id));
        }),
    });
  }
  return (
    <View className="mb-5 gap-4">
      <ListSection title="艺用智能账号">
        <ListRow
          icon="person.crop.circle"
          label={signed === null ? "正在检查账号…" : signed ? "退出艺用智能账号" : "登录艺用智能"}
          disabled={busy || signed === null}
          onPress={() => void run(signed ? logout : login)}
        />
      </ListSection>
      {signed ? (
        <AccountDeviceMap
          devices={devices}
          busy={busy}
          onRemove={confirmRemoval}
          onConnect={(device) =>
            void run(async () => {
              const result = await connectPairingUrl(await native!.pair(await token(), device.id));
              if (result._tag !== "Success") throw new Error("设备连接失败");
            })
          }
        />
      ) : null}
      {error ? (
        <AppText accessibilityRole="alert" className="text-danger-foreground">
          {error}
        </AppText>
      ) : null}
    </View>
  );
}
