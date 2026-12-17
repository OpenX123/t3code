// oxlint-disable effecttsgo/node-builtin-import -- 测试使用真实临时文件和 Node 管道模拟原生凭据及子进程。
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({ home: "", dialog: vi.fn(), spawn: vi.fn() }));
vi.mock("electron", () => ({
  app: { once: vi.fn(), getPath: () => mocks.home },
  dialog: { showMessageBox: mocks.dialog },
  shell: { openExternal: vi.fn() },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString(),
  },
}));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn: mocks.spawn,
}));

const resources = Object.getOwnPropertyDescriptor(process, "resourcesPath");
const mockHelper = () =>
  Object.assign(new NodeEvents.EventEmitter(), {
    stdin: new NodeStream.PassThrough(),
    stdout: new NodeStream.PassThrough(),
    stderr: new NodeStream.PassThrough(),
  });
const tokenResponse = () =>
  Response.json({ refresh_token: "renewed", access_token: "access", expires_in: 600 });
const config = {
  platform: "linux" as const,
  backend: new URL("http://127.0.0.1:1234"),
  open: vi.fn(),
  bearer: vi.fn(),
};
const file = () => NodePath.join(mocks.home, "platform-connect.bin");

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  mocks.home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-platform-test-"));
  Object.defineProperty(process, "resourcesPath", { configurable: true, value: mocks.home });
  NodeFS.writeFileSync(NodePath.join(mocks.home, "platform-connect"), "");
  NodeFS.writeFileSync(file(), JSON.stringify({ id: "stable-id", refresh: "initial", routes: {} }));
  mocks.spawn.mockReset().mockImplementation(mockHelper);
  mocks.dialog.mockReset().mockResolvedValue({ response: 1 });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  NodeFS.rmSync(mocks.home, { recursive: true, force: true });
  if (resources) Object.defineProperty(process, "resourcesPath", resources);
  else Reflect.deleteProperty(process, "resourcesPath");
});

it("退出时立即清除本地凭据，迟到的续期不能恢复旧会话", async () => {
  let finish!: (response: Response) => void;
  const fetcher = vi
    .fn()
    .mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
    )
    .mockRejectedValueOnce(new Error("offline"));
  vi.stubGlobal("fetch", fetcher);
  const platform = await import("./PlatformConnect.ts");
  platform.setupPlatformConnect(config);
  await platform.logoutPlatformAccount();
  finish(tokenResponse());
  await vi.advanceTimersByTimeAsync(60_000);
  expect(NodeFS.existsSync(file())).toBe(false);
  expect(NodeFS.readFileSync(NodePath.join(mocks.home, "platform-device-id"), "utf8")).toBe(
    "stable-id",
  );
  expect(mocks.spawn).not.toHaveBeenCalled();
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(mocks.dialog.mock.calls[0]?.[0].message).toContain("未确认撤销");
});

it("组件退出后不等待令牌刷新即可重启，注销会取消重启", async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(tokenResponse())
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetcher);
  const platform = await import("./PlatformConnect.ts");
  platform.setupPlatformConnect(config);
  await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
  mocks.spawn.mock.results[0]!.value.emit("exit", 1);
  await vi.advanceTimersByTimeAsync(1000);
  expect(mocks.spawn).toHaveBeenCalledTimes(2);
  mocks.spawn.mock.results[1]!.value.emit("exit", 1);
  await platform.logoutPlatformAccount();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(mocks.spawn).toHaveBeenCalledTimes(2);
});

it("启动时打开菜单会复用在途刷新请求", async () => {
  let finish!: (res: Response) => void;
  const fetcher = vi
    .fn()
    .mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
    )
    .mockResolvedValueOnce(Response.json([]));
  vi.stubGlobal("fetch", fetcher);
  const platform = await import("./PlatformConnect.ts");
  platform.setupPlatformConnect(config);
  const show = platform.platformStatus();
  expect(fetcher).toHaveBeenCalledTimes(1);
  finish(tokenResponse());
  await show;
  expect(mocks.spawn).toHaveBeenCalledTimes(1);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("暂时无法刷新时在令牌有效期内维持已有隧道", async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(tokenResponse())
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(tokenResponse());
  vi.stubGlobal("fetch", fetcher);
  const platform = await import("./PlatformConnect.ts");
  platform.setupPlatformConnect(config);
  await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
  const proc = mocks.spawn.mock.results[0]!.value;
  await vi.advanceTimersByTimeAsync(555_000);
  expect(proc.stdin.writableEnded).toBe(false);
  expect(NodeFS.existsSync(file())).toBe(true);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(mocks.spawn).toHaveBeenCalledTimes(1);
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it("续期未返回新刷新令牌时保留并继续使用原令牌", async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(tokenResponse())
    .mockResolvedValueOnce(Response.json({ access_token: "new-access", expires_in: 600 }))
    .mockResolvedValueOnce(tokenResponse());
  vi.stubGlobal("fetch", fetcher);
  const platform = await import("./PlatformConnect.ts");
  platform.setupPlatformConnect(config);
  await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
  await vi.advanceTimersByTimeAsync(555_000);
  expect(JSON.parse(NodeFS.readFileSync(file(), "utf8")).refresh).toBe("renewed");
  await vi.advanceTimersByTimeAsync(555_000);
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(fetcher.mock.calls[2]?.[1].body.get("refresh_token")).toBe("renewed");
});

it("配对凭据按请求编号回传，失败也能准确结束对应请求", async () => {
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(Response.json({ credential: "first-grant" }))
      .mockResolvedValueOnce(new Response(null, { status: 503 })),
  );
  const platform = await import("./PlatformConnect.ts");
  platform.setupPlatformConnect(config);
  await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
  const proc = mocks.spawn.mock.results[0]!.value;
  const replies: unknown[] = [];
  proc.stdin.on("data", (chunk: Buffer) => replies.push(JSON.parse(chunk.toString())));
  proc.stdout.write('{"op":"mint","req":17}\n');
  proc.stdout.write('{"op":"mint","req":19}\n');
  await vi.waitFor(() => {
    expect(replies).toContainEqual({ op: "minted", req: 17, credential: "first-grant" });
    expect(replies).toContainEqual({ op: "minted", req: 19, credential: "" });
  });
});

it("设置自动发现其他设备并保留离线状态，兼容只返回在线设备的中继", async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(tokenResponse())
    .mockResolvedValueOnce(
      Response.json([
        { id: "stable-id", name: "本机" },
        { id: "a", name: "A" },
        { id: "b", name: "B", online: false },
      ]),
    );
  vi.stubGlobal("fetch", fetcher);
  const platform = await import("./PlatformConnect.ts");
  platform.setupPlatformConnect(config);
  expect(await platform.platformStatus()).toEqual({
    signedIn: true,
    devices: [
      { id: "a", name: "A", online: true },
      { id: "b", name: "B", online: false },
    ],
  });
});

it("设备会话被撤销后停止隧道、清除刷新凭据并允许重新登录", async () => {
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(Response.json({ code: "session_revoked" }, { status: 403 })),
  );
  const platform = await import("./PlatformConnect.ts");
  platform.setupPlatformConnect(config);
  expect(await platform.platformStatus()).toEqual({ signedIn: false, devices: [] });
  expect(NodeFS.existsSync(file())).toBe(false);
  expect(mocks.spawn.mock.results[0]!.value.stdin.writableEnded).toBe(true);
});

it.each([
  ["代理禁止访问", () => new Response("<html>Forbidden</html>", { status: 403 })],
  ["旧版中继拒绝", () => new Response("revoked session\n", { status: 403 })],
  ["其他中继错误", () => Response.json({ code: "invalid_client" }, { status: 403 })],
])("%s时保留刷新凭据和隧道，设备列表可以恢复", async (_reason, forbidden) => {
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(forbidden())
      .mockResolvedValueOnce(Response.json([])),
  );
  const platform = await import("./PlatformConnect.ts");
  platform.setupPlatformConnect(config);
  await expect(platform.platformStatus()).rejects.toThrow("暂时无法获取设备列表");
  expect(JSON.parse(NodeFS.readFileSync(file(), "utf8")).refresh).toBe("renewed");
  expect(mocks.spawn.mock.results[0]!.value.stdin.writableEnded).toBe(false);
  expect(await platform.platformStatus()).toEqual({ signedIn: true, devices: [] });
});

it("仅在远端移除成功后清理对应设备的监听配置", async () => {
  const id = "6789680d-4513-479d-8507-c7639e891f08";
  NodeFS.writeFileSync(
    file(),
    JSON.stringify({ id: "self", refresh: "initial", routes: { [id]: 1001, b: 1002 } }),
  );
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(tokenResponse())
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetcher);
  const platform = await import("./PlatformConnect.ts");
  platform.setupPlatformConnect(config);
  await expect(platform.removePlatformDevice(id)).rejects.toThrow("无法移除");
  expect(JSON.parse(NodeFS.readFileSync(file(), "utf8")).routes).toEqual({ [id]: 1001, b: 1002 });
  await platform.removePlatformDevice(id);
  expect(fetcher).toHaveBeenLastCalledWith(
    "https://relay.artai.top/connect/manage/devices/" + id,
    expect.objectContaining({ method: "DELETE", headers: { Authorization: "Bearer access" } }),
  );
  expect(JSON.parse(NodeFS.readFileSync(file(), "utf8")).routes).toEqual({ b: 1002 });
});

it("受信配对按请求返回到调用者；端口留给同一账号，组件重启时以监听成功为准", async () => {
  const id = "98653242-1263-4040-8618-643959f8588e";
  const subject = "account-a";
  const token =
    "header." + Buffer.from(JSON.stringify({ sub: subject })).toString("base64url") + ".sig";
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      url.endsWith("/token")
        ? Response.json({ access_token: token, refresh_token: "next", expires_in: 600 })
        : Response.json([{ id, name: "Windows", online: true }]),
    ),
  );
  const platform = await import("./PlatformConnect.ts");
  platform.setupPlatformConnect(config);
  await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
  const proc = mocks.spawn.mock.results[0]!.value;
  const pending = platform.pairDevice(id);
  const url = "http://127.0.0.1:63872/#token=grant";
  proc.stdout.write(JSON.stringify({ op: "paired", req: 1, id, url }) + "\n");
  expect(await pending).toBe(url);
  expect(config.open).not.toHaveBeenCalled();
  const status = await platform.platformStatus();
  expect(status.accountId).toBe(subject);
  expect(status.devices[0]?.localPort).toBe(63872);
  const cache = NodeFS.readdirSync(mocks.home).find((name) => name.startsWith("platform-routes-"));
  expect(JSON.parse(NodeFS.readFileSync(NodePath.join(mocks.home, cache!), "utf8"))).toEqual({
    [id]: 63872,
  });
  proc.emit("exit", 1);
  await vi.advanceTimersByTimeAsync(1000);
  expect((await platform.platformStatus()).devices[0]).toMatchObject({ savedPort: 63872 });
  expect((await platform.platformStatus()).devices[0]?.localPort).toBeUndefined();
  const replacement = mocks.spawn.mock.results[1]!.value;
  replacement.stdout.write(JSON.stringify({ op: "listening", id, port: 63872 }) + "\n");
  await vi.waitFor(async () =>
    expect((await platform.platformStatus()).devices[0]?.localPort).toBe(63872),
  );
});

it("配对时刷新过期中继令牌并且只重试一次，保留脱敏失败阶段", async () => {
  const id = "98653242-1263-4040-8618-643959f8588e";
  const fetcher = vi.fn(async (url: string) =>
    url.endsWith("/token")
      ? tokenResponse()
      : Response.json([{ id, name: "Office", online: true }]),
  );
  vi.stubGlobal("fetch", fetcher);
  const platform = await import("./PlatformConnect.ts");
  platform.setupPlatformConnect(config);
  await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
  const proc = mocks.spawn.mock.results[0]!.value;
  const requests: number[] = [];
  proc.stdin.on("data", (chunk: Buffer) => {
    const command = JSON.parse(chunk.toString());
    if (command.op === "pair") requests.push(command.req);
  });
  const result = platform.pairDevice(id).catch((error: Error) => error);
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  proc.stdout.write(
    JSON.stringify({ op: "error", id, req: requests[0], code: "relay-auth" }) + "\n",
  );
  await vi.waitFor(() => expect(requests).toHaveLength(2));
  proc.stdout.write(
    JSON.stringify({ op: "error", id, req: requests[1], code: "device-offline" }) + "\n",
  );
  expect(await result).toBeInstanceOf(Error);
  expect((await platform.platformStatus()).devices[0]?.relayIssue).toContain("离线");
  const retry = platform.pairDevice(id);
  await vi.waitFor(() => expect(requests).toHaveLength(3));
  proc.stdout.write(
    JSON.stringify({
      op: "paired",
      req: requests[2],
      id,
      url: "http://127.0.0.1:31003/#token=test",
    }) + "\n",
  );
  await retry;
  expect((await platform.platformStatus()).devices[0]?.relayIssue).toBeUndefined();
});
