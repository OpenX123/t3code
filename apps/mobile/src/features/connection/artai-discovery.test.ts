import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const a = vi.hoisted(() => ({
  pair: vi.fn(),
  environmentId: vi.fn(),
  bindEnvironment: vi.fn(),
  routingState: vi.fn(),
  routePort: vi.fn(),
  forgetRoute: vi.fn(),
  run: vi.fn(),
  request: vi.fn(),
  auth: { signed: true, active: true },
}));
vi.mock("./artai-session", () => ({
  native: a,
  getSigned: () => a.auth.signed,
  withAccountRoutes: (task: (token: string, active: () => boolean) => unknown) =>
    task("authorized", () => a.auth.active),
}));
vi.mock("../../connection/onboarding", () => ({ connectAccountRelay: "register" }));
vi.mock("../../connection/catalog", () => ({ removeArtaiRoutes: "remove" }));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: {} }));
vi.mock("@t3tools/client-runtime/state/runtime", () => ({ runAtomCommand: a.run }));
vi.mock("react-native", () => ({ AppState: {} }));

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  a.auth.signed = true;
  a.auth.active = true;
  a.routingState.mockResolvedValue({ generation: 1, ids: [] });
  a.pair.mockResolvedValue("http://127.0.0.1:12000/#token=test");
  a.environmentId.mockResolvedValue("existing-env");
  a.run.mockResolvedValue({ _tag: "Success", value: "existing-env" });
  vi.stubGlobal("fetch", a.request);
});
afterEach(() => vi.unstubAllGlobals());
const response = (online: boolean) => ({
  ok: true,
  json: async () => [{ id: "desktop", name: "Office", online }],
});

it("一台目标离线时显示该阶段并保持另一台连接，下次成功清除错误", async () => {
  a.request.mockResolvedValue({
    ok: true,
    json: async () => ["one", "two"].map((id) => ({ id, name: "Office", online: true })),
  });
  a.pair.mockRejectedValueOnce(new Error("artai:device-offline"));
  const discovery = await import("./artai-discovery");
  await discovery.refreshDevices();
  expect(discovery.getDevices()[0]?.relayIssue).toContain("离线");
  expect(discovery.getDevices()[1]?.relayIssue).toBeUndefined();
  expect(a.bindEnvironment.mock.calls.map((call) => call[1])).toEqual(["two"]);
  await discovery.refreshDevices();
  expect(discovery.getDevices()[0]?.relayIssue).toBeUndefined();
  expect(a.bindEnvironment.mock.calls.map((call) => call[1])).toEqual(["two", "one"]);
});

it("同账号登录后在后台连接在线电脑，已注册设备轮询期间不重复配对，重新上线时恢复", async () => {
  a.request.mockResolvedValue(response(true));
  const discovery = await import("./artai-discovery");
  await Promise.all([discovery.refreshDevices(), discovery.refreshDevices()]);
  await discovery.refreshDevices();
  expect(a.pair).toHaveBeenCalledTimes(1);
  expect(a.run).toHaveBeenCalledWith({}, "register", {
    pairingUrl: "http://127.0.0.1:12000/#token=test",
    deviceId: "desktop",
    expectedEnvironmentId: "existing-env",
  });
  a.request.mockResolvedValueOnce(response(false));
  await discovery.refreshDevices();
  await discovery.refreshDevices();
  expect(a.pair).toHaveBeenCalledTimes(2);
  a.routingState.mockResolvedValue({ generation: 2, ids: ["desktop"] });
  await discovery.refreshDevices();
  expect(a.pair).toHaveBeenCalledTimes(3);
});
it("远端撤销后清理旧监听，目录查询失败保留线路，退出期间不写入配对", async () => {
  const discovery = await import("./artai-discovery");
  a.routingState.mockResolvedValue({ generation: 1, ids: ["removed"] });
  a.routePort.mockResolvedValue(14000);
  a.request.mockResolvedValueOnce({ ok: false });
  await expect(discovery.refreshDevices()).rejects.toThrow();
  expect(a.forgetRoute).not.toHaveBeenCalled();
  a.request.mockResolvedValueOnce(response(true));
  a.pair.mockImplementationOnce(async () => {
    a.auth.active = false;
    return "closed";
  });
  await discovery.refreshDevices();
  expect(a.forgetRoute).toHaveBeenCalledWith("authorized", "removed");
  expect(a.run).toHaveBeenCalledTimes(1);
  expect(a.bindEnvironment).not.toHaveBeenCalled();
});

it("移除设备时等待未完成的配对，并阻止重复发现重新写入绑定", async () => {
  const discovery = await import("./artai-discovery");
  const grant = Promise.withResolvers<string>();
  a.pair.mockReturnValue(grant.promise);
  const pairing = discovery.connectDevice("office");
  const remove = vi.fn(async () => {
    expect(a.bindEnvironment).toHaveBeenCalledWith("authorized", "office", "existing-env");
    await discovery.forgetLocalRoute("authorized", "office");
  });
  const removal = discovery.withDeviceRemoval("office", remove);
  await expect(discovery.connectDevice("office")).rejects.toThrow("正在移除");
  expect(remove).not.toHaveBeenCalled();
  grant.resolve("http://127.0.0.1:12000/#token=test");
  await Promise.all([pairing, removal]);
  expect(a.forgetRoute).toHaveBeenCalledWith("authorized", "office");
  expect(a.pair).toHaveBeenCalledOnce();
});
