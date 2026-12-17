// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch, effecttsgo/global-timers -- Electron 主进程的原生适配层负责回调端口、钥匙串和子进程生命周期。
import { app, BrowserWindow, dialog, shell, safeStorage } from "electron";
import * as NodeChildProcess from "node:child_process";
import { artaiRelayIssue } from "@t3tools/shared/artaiRelay";
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import { buildConnectClerkAuthorizeUrl } from "@t3tools/shared/connectAuth";
import { buildPairingAppLink } from "@t3tools/shared/remote";

const origin = "https://relay.artai.top";
const issuer = "https://sso.artai.top/realms/t3/protocol/openid-connect";
const callback = "http://127.0.0.1:34338/callback";
const clientId = "t3-desktop";
type Tokens = { access_token: string; refresh_token?: string; expires_in: number };
type Config = {
  platform: NodeJS.Platform;
  backend: URL;
  bearer: () => Promise<string>;
  open: (url: string) => Promise<void>;
};
let config: Config | undefined;
let child: NodeChildProcess.ChildProcessWithoutNullStreams | undefined;
let retry: NodeJS.Timeout | undefined;
let access = "";
let routes: Record<string, number> = {};
let accountId: string | undefined;
const listening = new Map<string, number>();
const relayIssues = new Map<string, string>();
let nextPair = 0;
const pendingPairs = new Map<
  number,
  {
    id: string;
    resolve: (url: string) => void;
    reject: (error: Error) => void;
    timeout: NodeJS.Timeout;
  }
>();
function cancelPairs() {
  for (const pending of pendingPairs.values()) {
    clearTimeout(pending.timeout);
    pending.reject(new Error("设备连接组件已断开"));
  }
  pendingPairs.clear();
  listening.clear();
  relayIssues.clear();
}
const forgottenDevices = new Set<string>();
let busy = false;
let loginAttempt: AbortController | undefined;
let generation = 0;
let restoring: Promise<void> | undefined;
let restart: NodeJS.Timeout | undefined;
let restartDelay = 1000;
let deviceId = "";
let accessExpiresAt = 0;
const expiredSession = new Error("登录已失效，请重新登录。");
const helper = (platform: NodeJS.Platform) =>
  NodePath.join(
    app.isPackaged === false ? __dirname : process.resourcesPath,
    platform === "win32" ? "platform-connect.exe" : "platform-connect",
  );
const credentials = () => NodePath.join(app.getPath("userData"), "platform-connect.bin");
const notify = (message: string) =>
  dialog.showMessageBox({ type: "info", title: "设备互联", message });
function saved(): { id: string; refresh: string; routes?: Record<string, number> } {
  return JSON.parse(safeStorage.decryptString(NodeFS.readFileSync(credentials())));
}
async function exchange(params: Record<string, string>): Promise<Tokens> {
  const res = await fetch(issuer + "/token", {
    method: "POST",
    body: new URLSearchParams({ ...params, client_id: clientId }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    if (res.status === 400 && body?.error === "invalid_grant") {
      throw expiredSession;
    }
    throw new Error("暂时无法连接账号服务，请稍后重试。");
  }
  return (await res.json()) as Tokens;
}
async function login(): Promise<Tokens> {
  const state = NodeCrypto.randomBytes(32).toString("base64url");
  const verifier = NodeCrypto.randomBytes(48).toString("base64url");
  const authUrl = new URL(
    buildConnectClerkAuthorizeUrl({
      authorizationEndpoint: issuer + "/auth",
      clientId,
      redirectUri: callback,
      scopes: ["openid", "profile", "offline_access"],
      state,
      challenge: NodeCrypto.createHash("sha256").update(verifier).digest("base64url"),
    }),
  );
  authUrl.searchParams.set("prompt", "login");
  const server = NodeHttp.createServer();
  const attempt = new AbortController();
  loginAttempt = attempt;
  try {
    const code = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("登录超时")), 180000);
      server.on("close", () => clearTimeout(timer));
      attempt.signal.addEventListener("abort", () => reject(new Error("本次登录已取消。")), {
        once: true,
      });
      server.once("error", reject);
      server.on("request", (req, res) => {
        const url = new URL(req.url ?? "/", callback);
        if (
          req.method !== "GET" ||
          req.headers.host !== "127.0.0.1:34338" ||
          url.pathname !== "/callback" ||
          url.searchParams.get("state") !== state ||
          !url.searchParams.get("code")
        ) {
          res.writeHead(400).end();
          return;
        }
        res
          .writeHead(200, {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "no-store",
          })
          .end("登录成功，可以返回桌面应用。");
        resolve(url.searchParams.get("code")!);
      });
      server.listen(
        34338,
        "127.0.0.1",
        () => void shell.openExternal(authUrl.toString()).catch(reject),
      );
    });
    return await exchange({
      grant_type: "authorization_code",
      code,
      redirect_uri: callback,
      code_verifier: verifier,
    });
  } finally {
    if (loginAttempt === attempt) loginAttempt = undefined;
    server.close();
  }
}
function stop() {
  clearTimeout(retry);
  retry = undefined;
  clearTimeout(restart);
  restart = undefined;
  restartDelay = 1000;
  cancelPairs();
  accountId = undefined;
  forgottenDevices.clear();
  child?.stdin.end();
  child = undefined;
  access = "";
  accessExpiresAt = 0;
  deviceId = "";
}
function send(data: object) {
  if (!child?.stdin.writable) return false;
  child.stdin.write(JSON.stringify(data) + "\n");
  return true;
}
function startHelper() {
  if (!config || !deviceId || !access || child || restart) return;
  const current = config;
  const proc = NodeChildProcess.spawn(helper(config.platform), ["desktop"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  child = proc;
  proc.stdin.on("error", () => {});
  proc.stderr.resume();
  const disconnected = () => {
    if (child !== proc) return;
    cancelPairs();
    child = undefined;
    restart = setTimeout(() => {
      restart = undefined;
      startHelper();
    }, restartDelay);
    restartDelay = Math.min(restartDelay * 2, 30000);
  };
  proc.once("error", disconnected);
  proc.once("exit", disconnected);
  send({
    id: deviceId,
    routes,
    name: NodeOS.hostname(),
    token: access,
    backend: "127.0.0.1:" + current.backend.port,
  });
  NodeReadline.createInterface({ input: proc.stdout }).on("line", async (line) => {
    try {
      if (child !== proc) return;
      const msg = JSON.parse(line);
      if (msg.op === "mint") {
        let credential = "";
        try {
          const res = await fetch(new URL("/api/auth/pairing-token", current.backend), {
            method: "POST",
            headers: {
              Authorization: "Bearer " + (await current.bearer()),
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ label: "设备互联" }),
            signal: AbortSignal.timeout(8000),
          });
          if (!res.ok) throw new Error("配对凭证申请失败");
          credential = (await res.json()).credential;
        } catch {
          // 对端会从空凭据收到明确失败，自动发现稍后重试。
        } finally {
          if (child === proc) send({ op: "minted", req: msg.req, credential });
        }
      } else if (msg.op === "listening") {
        if (routes[msg.id] === msg.port && !forgottenDevices.has(msg.id))
          listening.set(msg.id, msg.port);
      } else if (msg.op === "paired" || msg.op === "error") {
        const pending = pendingPairs.get(msg.req);
        if (forgottenDevices.has(msg.id)) send({ op: "forget", id: msg.id });
        if (!pending || pending.id !== msg.id) return;
        pendingPairs.delete(msg.req);
        clearTimeout(pending.timeout);
        try {
          if (forgottenDevices.has(msg.id)) throw new Error("设备已移除");
          if (msg.op === "error") {
            const detail = artaiRelayIssue(msg.code);
            relayIssues.set(msg.id, detail);
            throw msg.code === "relay-auth" ? expiredSession : new Error(detail);
          }
          const url = new URL(msg.url);
          if (
            url.protocol !== "http:" ||
            url.hostname !== "127.0.0.1" ||
            Number(url.port) < 1024 ||
            !new URLSearchParams(url.hash.slice(1)).get("token")
          )
            throw new Error("中继返回的配对地址无效");
          routes[msg.id] = Number(url.port);
          listening.set(msg.id, Number(url.port));
          saveRoutes();
          relayIssues.delete(msg.id);
          pending.resolve(url.href);
        } catch (err) {
          pending.reject(err instanceof Error ? err : new Error("未能保存设备配对"));
        }
      } else if (msg.op === "route-unavailable") {
        listening.delete(msg.id);
        relayIssues.set(msg.id, artaiRelayIssue("listener-unavailable"));
      } else if (msg.op === "route-status" && listening.has(msg.id)) {
        if (msg.code) relayIssues.set(msg.id, artaiRelayIssue(msg.code));
        else relayIssues.delete(msg.id);
      }
    } catch {
      if (child === proc) await notify("设备连接请求未完成，请重试。");
    }
  });
}

// 端口不是凭据。按签发方返回的账号标识分开保存，以便同账号重新登录时重建历史线路。
function routeFile(subject: string) {
  const digest = NodeCrypto.createHash("sha256").update(subject).digest("hex");
  return NodePath.join(app.getPath("userData"), "platform-routes-" + digest + ".json");
}
function subjectOf(token: string): string | undefined {
  try {
    const { sub } = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString());
    return typeof sub === "string" && sub.length ? sub : undefined;
  } catch {
    return undefined;
  }
}
function writeRouteCache() {
  if (!accountId) return;
  const path = routeFile(accountId);
  NodeFS.writeFileSync(path + ".tmp", JSON.stringify(routes), { mode: 0o600 });
  NodeFS.renameSync(path + ".tmp", path);
}
function saveRoutes() {
  writeRouteCache();
  const store = credentials();
  NodeFS.writeFileSync(
    store + ".tmp",
    safeStorage.encryptString(JSON.stringify({ ...saved(), routes })),
    { mode: 0o600 },
  );
  NodeFS.renameSync(store + ".tmp", store);
}

function installationId(previous?: string) {
  const file = NodePath.join(app.getPath("userData"), "platform-device-id");
  if (NodeFS.existsSync(file)) return NodeFS.readFileSync(file, "utf8");
  const id = previous ?? NodeCrypto.randomUUID();
  NodeFS.writeFileSync(file, id, { mode: 0o600, flag: "wx" });
  return id;
}

function activate(tokens: Tokens, id: string, previousRefresh?: string) {
  const refresh = tokens.refresh_token || previousRefresh;
  if (!refresh) throw new Error("账号服务未返回刷新凭据。");
  if (!safeStorage.isEncryptionAvailable()) throw new Error("系统钥匙串不可用");
  const subject = subjectOf(tokens.access_token);
  if (subject && subject !== accountId) {
    const path = routeFile(subject);
    if (NodeFS.existsSync(path)) {
      try {
        const cached = JSON.parse(NodeFS.readFileSync(path, "utf8"));
        routes = Object.fromEntries(
          Object.entries(cached).filter(
            ([id, port]) =>
              /^[0-9a-f-]{36}$/i.test(id) &&
              typeof port === "number" &&
              Number.isInteger(port) &&
              port >= 1024 &&
              port <= 65535,
          ),
        ) as Record<string, number>;
      } catch {
        // 缓存损坏时保留凭据中的线路，由自动发现恢复。
      }
    }
    accountId = subject;
    writeRouteCache();
  }
  const file = credentials();
  NodeFS.writeFileSync(
    file + ".tmp",
    safeStorage.encryptString(JSON.stringify({ id, refresh, routes })),
    { mode: 0o600 },
  );
  NodeFS.renameSync(file + ".tmp", file);
  deviceId = id;
  access = tokens.access_token;
  accessExpiresAt = performance.now() + tokens.expires_in * 1000;
  if (child) {
    restartDelay = 1000;
    send({ op: "refresh", token: access });
  } else {
    startHelper();
  }
  clearTimeout(retry);
  retry = setTimeout(restoreInBackground, Math.max(5, tokens.expires_in - 45) * 1000);
}

function restoreInBackground() {
  void restore().catch(() => {});
}

function restore(): Promise<void> {
  if (restoring) return restoring;
  if (!NodeFS.existsSync(credentials())) return Promise.resolve();
  const current = generation;
  const pending = (async () => {
    try {
      const session = saved();
      installationId(session.id);
      const tokens = await exchange({
        grant_type: "refresh_token",
        refresh_token: session.refresh,
      });
      if (generation !== current) return;
      if (!child) routes = session.routes ?? {};
      activate(tokens, session.id, session.refresh);
    } catch (err) {
      if (generation !== current) return;
      if (err === expiredSession) {
        stop();
        NodeFS.rmSync(credentials(), { force: true });
        return;
      }
      if (performance.now() >= accessExpiresAt) stop();
      clearTimeout(retry);
      retry = setTimeout(restoreInBackground, 30000);
      throw err;
    }
  })();
  restoring = pending.finally(() => {
    if (generation === current) restoring = undefined;
  });
  return restoring;
}

function invalidate() {
  generation++;
  loginAttempt?.abort();
  restoring = undefined;
  stop();
}

export async function logoutPlatformAccount() {
  try {
    let refresh: string | undefined;
    try {
      if (NodeFS.existsSync(credentials())) refresh = saved().refresh;
    } finally {
      invalidate();
      routes = {};
      NodeFS.rmSync(credentials(), { force: true });
    }
    if (refresh) {
      const res = await fetch(issuer + "/logout", {
        method: "POST",
        body: new URLSearchParams({ client_id: clientId, refresh_token: refresh }),
        signal: AbortSignal.timeout(10000),
      }).catch(() => undefined);
      if (!res?.ok) {
        await notify("本机已退出，账号服务未确认撤销远端会话。");
        return;
      }
    }
    await notify("本机已退出设备互联。");
  } catch {
    await notify("退出时遇到错误，请检查本机凭据文件和系统钥匙串。");
  }
}
export function hasPlatformHelper(platform: NodeJS.Platform) {
  return Boolean(process.resourcesPath && NodeFS.existsSync(helper(platform)));
}
export function setupPlatformConnect(input: Config) {
  if (!hasPlatformHelper(input.platform)) return;
  config = input;
  app.once("before-quit", invalidate);
  restoreInBackground();
}
export async function loginPlatformAccount() {
  if (busy) return;
  const current = generation;
  busy = true;
  try {
    if (!config) throw new Error("请先启动本机环境。");
    if (!access || performance.now() >= accessExpiresAt) await restore();
    if (generation !== current || access) return;
    const tokens = await login();
    if (generation !== current) return;
    routes = {};
    activate(tokens, installationId());
    const window = BrowserWindow.getAllWindows().find((item) => item.isVisible());
    window?.focus();
  } finally {
    busy = false;
  }
}

export async function platformStatus(allowRefresh = true): Promise<{
  signedIn: boolean;
  accountId?: string;
  devices: {
    id: string;
    name: string;
    online: boolean;
    localPort?: number;
    savedPort?: number;
    relayIssue?: string;
  }[];
}> {
  const current = generation;
  const empty = { signedIn: false, devices: [] };
  if (!config || !NodeFS.existsSync(credentials())) return empty;
  if (!access || performance.now() >= accessExpiresAt) await restore();
  if (!access || generation !== current) return empty;
  const revokedBeforeRequest = new Set(forgottenDevices);
  const res = await fetch(origin + "/connect/devices?includeOffline=1", {
    headers: { Authorization: "Bearer " + access },
    signal: AbortSignal.timeout(10000),
  });
  if (generation !== current) return empty;
  if (res.status === 401 && allowRefresh) {
    await restore();
    return generation === current ? platformStatus(false) : empty;
  }
  if (
    res.status === 403 &&
    res.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() === "application/json"
  ) {
    const error = await res.json().catch(() => null);
    if (generation !== current) return empty;
    if (error?.code === "session_revoked") {
      invalidate();
      routes = {};
      NodeFS.rmSync(credentials(), { force: true });
      return empty;
    }
  }
  if (!res.ok) throw new Error("暂时无法获取设备列表");
  const devices = (await res.json()) as { id: string; name: string; online?: boolean }[];
  if (generation !== current) return empty;
  for (const peer of devices) {
    if (revokedBeforeRequest.has(peer.id)) forgottenDevices.delete(peer.id);
  }
  return {
    signedIn: true,
    ...(accountId ? { accountId } : {}),
    devices: devices
      .filter((item) => item.id !== deviceId && !forgottenDevices.has(item.id))
      .map((item) => ({
        ...item,
        online: item.online ?? true,
        ...(listening.has(item.id) ? { localPort: listening.get(item.id)! } : {}),
        ...(routes[item.id] ? { savedPort: routes[item.id] } : {}),
        ...(relayIssues.has(item.id) ? { relayIssue: relayIssues.get(item.id)! } : {}),
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}

function requestPair(id: string): Promise<string> {
  if (!access || !child || id === deviceId || !/^[0-9a-f-]{36}$/i.test(id))
    return Promise.reject(new Error("设备连接组件尚未就绪"));
  if (forgottenDevices.has(id)) return Promise.reject(new Error("设备已移除。"));
  const req = ++nextPair;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      pendingPairs.delete(req);
      const detail = artaiRelayIssue("relay-timeout");
      relayIssues.set(id, detail);
      reject(new Error(detail));
    }, 30000);
    pendingPairs.set(req, { id, resolve, reject, timeout });
    if (!send({ op: "pair", id, req })) {
      clearTimeout(timeout);
      pendingPairs.delete(req);
      reject(new Error("设备连接组件正在重连"));
    }
  });
}

export async function pairDevice(id: string): Promise<string> {
  const current = generation;
  try {
    return await requestPair(id);
  } catch (error) {
    if (error !== expiredSession || generation !== current) throw error;
    await restore();
    if (!access || generation !== current || forgottenDevices.has(id)) throw expiredSession;
    return requestPair(id);
  }
}

export async function connectDevice(id: string) {
  const url = await pairDevice(id);
  await config?.open(buildPairingAppLink(url));
}

export async function removePlatformDevice(id: string) {
  const current = generation;
  if (!access || performance.now() >= accessExpiresAt) await restore();
  if (!access || generation !== current) throw expiredSession;
  if (
    id === deviceId ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
  )
    throw new Error("设备标识无效。");
  const res = await fetch(origin + "/connect/manage/devices/" + encodeURIComponent(id), {
    method: "DELETE",
    headers: { Authorization: "Bearer " + access },
    signal: AbortSignal.timeout(10000),
  });
  if (generation !== current) throw expiredSession;
  if (!res.ok && res.status !== 404) throw new Error("无法移除设备，请重试。");
  forgottenDevices.add(id);
  send({ op: "forget", id });
  listening.delete(id);
  relayIssues.delete(id);
  delete routes[id];
  saveRoutes();
}
