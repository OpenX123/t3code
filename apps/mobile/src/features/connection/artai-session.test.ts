import { beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  appState: vi.fn<(name: string, fn: (state: string) => void) => { remove: () => void }>(),
  read: vi.fn<() => Promise<string | null>>(),
  write: vi.fn(),
  erase: vi.fn(),
  refresh: vi.fn(),
  native: { refresh: vi.fn(), stopRoutes: vi.fn(), disconnect: vi.fn() },
}));
vi.mock("expo-auth-session", () => ({
  AuthRequest: class {},
  exchangeCodeAsync: vi.fn(),
  refreshAsync: mocks.refresh,
}));
vi.mock("expo", () => ({ requireOptionalNativeModule: () => mocks.native }));
vi.mock("expo-secure-store", () => ({
  getItemAsync: mocks.read,
  setItemAsync: mocks.write,
  deleteItemAsync: mocks.erase,
}));
vi.mock("react-native", () => ({ AppState: { addEventListener: mocks.appState } }));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: {} }));
vi.mock("../../connection/catalog", () => ({ removeArtaiRoutes: {} }));
vi.mock("@t3tools/client-runtime/state/runtime", () => ({ runAtomCommand: vi.fn() }));

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  mocks.read.mockResolvedValue("refresh");
  mocks.refresh.mockResolvedValue({
    accessToken: "access",
    refreshToken: "rotated",
    expiresIn: 120,
  });
});

it("冷启动未知，切页重订阅读取已验证状态，网络中断保留状态", async () => {
  const s = await import("./artai-session");
  expect(s.getSigned()).toBeNull();
  const notify = vi.fn();
  const unsubscribe = s.subscribeSigned(notify);
  await s.token(true);
  expect(s.getSigned()).toBe(true);
  unsubscribe();
  const next = vi.fn();
  s.subscribeSigned(next);
  expect(s.getSigned()).toBe(true);
  mocks.refresh.mockRejectedValueOnce(new TypeError("offline"));
  await expect(s.token(true)).rejects.toThrow("offline");
  expect(s.getSigned()).toBe(true);
  expect(notify).toHaveBeenCalledTimes(1);
  expect(next).not.toHaveBeenCalled();
  expect(mocks.erase).not.toHaveBeenCalled();
});

it("首次离线不判登出，缺少凭据才显示登录入口", async () => {
  const s = await import("./artai-session");
  mocks.refresh.mockRejectedValueOnce(new Error("offline"));
  await expect(s.token()).rejects.toThrow("offline");
  expect(s.getSigned()).toBeNull();
  mocks.read.mockResolvedValue(null);
  await s.token(true);
  expect(s.getSigned()).toBe(false);
});

it("服务器拒绝续期时清除凭据和连接", async () => {
  const s = await import("./artai-session");
  await s.token();
  mocks.refresh.mockRejectedValueOnce(
    Object.assign(new Error("revoked"), { code: "invalid_grant" }),
  );
  await Promise.all([s.token(true), s.token(true)]);
  expect(s.getSigned()).toBe(false);
  expect(mocks.erase).toHaveBeenCalledTimes(1);
  expect(mocks.native.disconnect).toHaveBeenCalledTimes(1);
  expect(mocks.refresh).toHaveBeenCalledTimes(2);
});

it("退出即时通知所有页面，迟到的刷新不会恢复登录", async () => {
  const s = await import("./artai-session");
  await s.token();
  const { promise, resolve } = Promise.withResolvers<{ accessToken: string }>();
  mocks.refresh.mockReturnValueOnce(promise);
  const pending = s.token(true).catch(() => "");
  await vi.waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(2));
  mocks.read.mockResolvedValue(null);
  const logout = s.logout();
  expect(s.getSigned()).toBe(false);
  resolve({ accessToken: "late" });
  await Promise.all([pending, logout]);
  expect(s.getSigned()).toBe(false);
  expect(mocks.erase).toHaveBeenCalledOnce();
});

it("后台定时验证并在回到前台时立即验证，卸载取消订阅", async () => {
  vi.useFakeTimers();
  try {
    const remove = vi.fn();
    mocks.appState.mockReturnValue({ remove });
    const s = await import("./artai-session");
    const stop = s.startArtaiSessionRestore();
    await s.token();
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60000);
    expect(mocks.refresh).toHaveBeenCalledTimes(2);
    mocks.appState.mock.calls[0]![1]("active");
    await s.token();
    expect(mocks.refresh).toHaveBeenCalledTimes(3);
    stop?.();
    await vi.advanceTimersByTimeAsync(60000);
    expect(mocks.refresh).toHaveBeenCalledTimes(3);
    expect(remove).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});
