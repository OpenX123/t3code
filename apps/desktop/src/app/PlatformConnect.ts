// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalTimers:off -- Electron 主进程的原生适配层负责回调端口、钥匙串和子进程生命周期。
import { app, dialog, shell, safeStorage } from "electron";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, readFileSync, renameSync, writeFileSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { buildConnectClerkAuthorizeUrl } from "@t3tools/shared/connectAuth";
import { buildPairingAppLink } from "@t3tools/shared/remote";

const origin = "https://relay.artai.top";
const issuer = "https://sso.artai.top/realms/t3/protocol/openid-connect";
const callback = "http://127.0.0.1:34338/callback";
const clientId = "t3-desktop";
type Tokens = { access_token: string; refresh_token: string; expires_in: number };
type Config = { backend: URL; bearer: () => Promise<string>; open: (url: string) => Promise<void> };
let config: Config | undefined;
let child: ChildProcessWithoutNullStreams | undefined;
let retry: NodeJS.Timeout | undefined;
let access = "";
let routes: Record<string, number> = {};
let busy = false;
const helper = () =>
  join(
    process.resourcesPath,
    process.platform === "win32" ? "platform-connect.exe" : "platform-connect",
  );
const credentials = () => join(app.getPath("userData"), "platform-connect.bin");
const notify = (message: string) =>
  dialog.showMessageBox({ type: "info", title: "设备互联", message });
function saved(): { id: string; refresh: string; routes?: Record<string, number> } {
  return JSON.parse(safeStorage.decryptString(readFileSync(credentials())));
}
async function exchange(params: Record<string, string>): Promise<Tokens> {
  const res = await fetch(issuer + "/token", {
    method: "POST",
    body: new URLSearchParams({ ...params, client_id: clientId }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error("登录已失效，请重新登录。");
  return (await res.json()) as Tokens;
}
async function login(): Promise<Tokens> {
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(48).toString("base64url");
  const authUrl = buildConnectClerkAuthorizeUrl({
    authorizationEndpoint: issuer + "/auth",
    clientId,
    redirectUri: callback,
    scopes: ["openid", "profile", "offline_access"],
    state,
    challenge: createHash("sha256").update(verifier).digest("base64url"),
  });
  const server = createServer();
  try {
    const code = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("登录超时")), 180000);
      server.on("close", () => clearTimeout(timer));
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
      server.listen(34338, "127.0.0.1", () => void shell.openExternal(authUrl).catch(reject));
    });
    return await exchange({
      grant_type: "authorization_code",
      code,
      redirect_uri: callback,
      code_verifier: verifier,
    });
  } finally {
    server.close();
  }
}
function stop() {
  clearTimeout(retry);
  retry = undefined;
  child?.stdin.end();
  child = undefined;
  access = "";
}
function send(data: object) {
  if (child?.stdin.writable) child.stdin.write(JSON.stringify(data) + "\n");
}
async function activate(tokens: Tokens, id: string) {
  if (!config) throw new Error("本机服务尚未启动");
  const current = config;
  if (!safeStorage.isEncryptionAvailable()) throw new Error("系统钥匙串不可用");
  const file = credentials();
  writeFileSync(
    file + ".tmp",
    safeStorage.encryptString(JSON.stringify({ id, refresh: tokens.refresh_token, routes })),
    { mode: 0o600 },
  );
  renameSync(file + ".tmp", file);
  access = tokens.access_token;
  if (child) {
    send({ op: "refresh", token: access });
  } else {
    const proc = spawn(helper(), ["desktop"], { stdio: ["pipe", "pipe", "pipe"] });
    child = proc;
    proc.stdin.on("error", () => {});
    proc.stderr.resume();
    proc.on("error", () => void notify("设备连接组件启动失败"));
    proc.on("exit", () => {
      if (child === proc) child = undefined;
    });
    send({
      id,
      routes,
      name: hostname(),
      token: access,
      backend: "127.0.0.1:" + current.backend.port,
    });
    createInterface({ input: proc.stdout }).on("line", async (line) => {
      try {
        if (child !== proc) return;
        const msg = JSON.parse(line);
        if (msg.op === "mint") {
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
          send({ op: "minted", credential: (await res.json()).credential });
        } else if (msg.op === "paired") {
          routes[msg.id] = Number(new URL(msg.url).port);
          const store = credentials();
          writeFileSync(
            store + ".tmp",
            safeStorage.encryptString(JSON.stringify({ ...saved(), routes })),
            { mode: 0o600 },
          );
          renameSync(store + ".tmp", store);
          await current.open(buildPairingAppLink(msg.url));
        } else if (msg.op === "error") {
          await notify("设备配对失败，请重新连接。");
        }
      } catch {
        if (child === proc) send({ op: "minted", credential: "" });
      }
    });
  }
  clearTimeout(retry);
  retry = setTimeout(() => void restore(), Math.max(5, tokens.expires_in - 45) * 1000);
}
async function restore() {
  if (!existsSync(credentials())) return;
  try {
    const session = saved();
    routes = session.routes ?? {};
    await activate(
      await exchange({ grant_type: "refresh_token", refresh_token: session.refresh }),
      session.id,
    );
  } catch {
    stop();
    retry = setTimeout(() => void restore(), 30000);
  }
}
export function setupPlatformConnect(input: Config) {
  if (!process.resourcesPath || !existsSync(helper())) return;
  config = input;
  app.once("before-quit", stop);
  void restore();
}
export async function showPlatformDevices() {
  if (busy) return;
  busy = true;
  try {
    if (!config) throw new Error("请先启动本机环境。");
    if (!access) {
      routes = {};
      await activate(await login(), randomUUID());
    }
    const res = await fetch(origin + "/connect/devices", {
      headers: { Authorization: "Bearer " + access },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error("无法获取设备列表，请稍后重试。");
    const list = ((await res.json()) as { id: string; name: string }[]).filter(
      (d) => d.id !== saved().id,
    );
    const choice = await dialog.showMessageBox({
      title: "设备互联",
      message: list.length ? "选择要连接的电脑" : "当前账号没有其他在线电脑",
      buttons: [...list.map((d) => d.name), "退出账号", "关闭"],
      cancelId: list.length + 1,
      defaultId: list.length + 1,
    });
    if (choice.response < list.length) send({ op: "pair", id: list[choice.response]!.id });
    else if (choice.response === list.length) {
      const session = saved();
      await fetch(issuer + "/logout", {
        method: "POST",
        body: new URLSearchParams({ client_id: clientId, refresh_token: session.refresh }),
        signal: AbortSignal.timeout(10000),
      });
      rmSync(credentials(), { force: true });
      stop();
    }
  } catch (err) {
    await notify(err instanceof Error ? err.message : "连接失败");
  } finally {
    busy = false;
  }
}
