import { afterEach, expect, it, vi } from "vite-plus/test";
import { connectAccountDevice, relayBindingKey, withAccountDeviceRemoval } from "./accountRelay";

const commands = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("@t3tools/client-runtime/state/runtime", () => ({ runAtomCommand: commands.run }));
vi.mock("../rpc/atomRegistry", () => ({ appAtomRegistry: {} }));
vi.mock("./onboarding", () => ({ connectAccountRelay: "register" }));

afterEach(() => vi.unstubAllGlobals());

it("配对失败时返回对应的脱敏错误", async () => {
  const account = {
    pair: vi.fn().mockRejectedValue(new Error("artai:device-offline internal relay detail")),
    status: vi.fn(),
    login: vi.fn(),
    connect: vi.fn(),
    logout: vi.fn(),
    remove: vi.fn(),
  };
  await expect(connectAccountDevice(account, "me", "offline")).rejects.toThrow(
    /^目标电脑已离线，等待它重新上线。$/u,
  );
  expect(account.status).not.toHaveBeenCalled();
});

it("撤销设备等待在途配对，阻止新的配对并清除最后写入的绑定", async () => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
  });
  const session = Promise.withResolvers<{ _tag: string; value: string }>();
  commands.run.mockReturnValue(session.promise);
  const account = {
    pair: vi.fn(async () => "http://127.0.0.1:31001/#token=test"),
    status: async () => ({
      signedIn: true,
      accountId: "me",
      devices: [{ id: "office", name: "Office", online: true, localPort: 31001 }],
    }),
    login: vi.fn(),
    connect: vi.fn(),
    logout: vi.fn(),
    remove: vi.fn(),
  };
  const key = relayBindingKey("me", "office");
  const pairing = connectAccountDevice(account, "me", "office");
  const revoke = vi.fn(async () => {
    expect(stored.get(key)).toBe("office-environment");
    stored.delete(key);
  });
  const removal = withAccountDeviceRemoval("me", "office", revoke);
  await expect(connectAccountDevice(account, "me", "office")).rejects.toThrow("正在移除");
  expect(revoke).not.toHaveBeenCalled();
  session.resolve({ _tag: "Success", value: "office-environment" });
  await Promise.all([pairing, removal]);
  expect(stored.has(key)).toBe(false);
  expect(account.pair).toHaveBeenCalledOnce();
});
