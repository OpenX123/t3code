// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalTimers:off -- Electron 主进程的原生适配层负责回调端口、钥匙串和子进程生命周期。
import { app, BrowserWindow, dialog, shell, safeStorage } from "electron";
import * as NodeChildProcess from "node:child_process";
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
type Tokens = { access_token: string; refresh_token: string; expires_in: number };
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
        } finally {
          if (child === proc) send({ op: "minted", req: msg.req, credential });
        }
      } else if (msg.op === "paired") {
        if (forgottenDevices.has(msg.id)) {
          send({ op: "forget", id: msg.id });
          return;
        }
        routes[msg.id] = Number(new URL(msg.url).port);
        saveRoutes();
        await current.open(buildPairingAppLink(msg.url));
      } else if (msg.op === "route-unavailable") {
        await notify("原设备的本机端口不可用，请在在线设备中重新选择该电脑。");
      } else if (msg.op === "error") {
        await notify("设备配对失败，请重新连接。");
      }
    } catch {
      if (child === proc) await notify("设备连接请求未完成，请重试。");
    }
  });
}

function saveRoutes() {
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

function activate(tokens: Tokens, id: string) {
  if (!safeStorage.isEncryptionAvailable()) throw new Error("系统钥匙串不可用");
  const file = credentials();
  NodeFS.writeFileSync(
    file + ".tmp",
    safeStorage.encryptString(JSON.stringify({ id, refresh: tokens.refresh_token, routes })),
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
      activate(tokens, session.id);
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

export async function platformStatus() {
  const current = generation;
  const empty = { signedIn: false, devices: [] };
  if (!config || !NodeFS.existsSync(credentials())) return empty;
  if (!access || performance.now() >= accessExpiresAt) await restore();
  if (!access || generation !== current) return empty;
  const res = await fetch(origin + "/connect/devices?includeOffline=1", {
    headers: { Authorization: "Bearer " + access },
    signal: AbortSignal.timeout(10000),
  });
  if (generation !== current) return empty;
  if (res.status === 403) {
    invalidate();
    routes = {};
    NodeFS.rmSync(credentials(), { force: true });
    return empty;
  }
  if (!res.ok) throw new Error("暂时无法获取设备列表");
  const devices = (await res.json()) as { id: string; name: string; online?: boolean }[];
  if (generation !== current) return empty;
  return {
    signedIn: true,
    devices: devices
      .filter((item) => item.id !== deviceId)
      .map((item) => ({
        ...item,
        online: item.online ?? true,
        ...(routes[item.id] ? { localPort: routes[item.id] } : {}),
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}

export function connectDevice(id: string) {
  if (!access || !send({ op: "pair", id })) throw new Error("设备连接组件正在重连，请稍后再试。");
  forgottenDevices.delete(id);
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
  delete routes[id];
  saveRoutes();
}
