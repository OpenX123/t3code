import { expect, it, vi } from "vite-plus/test";
import { act, render } from "../../../test/render";
import {
  completeConfirmDialogClose,
  readConfirmDialogState,
  respondToConfirmDialog,
  subscribeConfirmDialogHost,
} from "~/confirmDialog";
import {
  PlatformAccountSettings,
  PlatformDeviceRow,
  usePlatformAccount,
} from "./PlatformAccountSettings";

it("设置登录、连接和退出，取消或确认移除同名离线设备", async () => {
  let signedIn = false;
  let devices = [
    { id: "work", name: "Mac", online: true },
    { id: "laptop", name: "Mac", online: false },
  ];
  const account = {
    status: async () => ({ signedIn, devices: signedIn ? devices : [] }),
    login: async () => {
      signedIn = true;
    },
    logout: async () => {
      signedIn = false;
    },
    connect: vi.fn(async (_id: string) => {}),
    remove: vi.fn(async (id: string) => {
      devices = devices.filter((device) => device.id !== id);
    }),
  };
  function Settings() {
    const platform = usePlatformAccount(account);
    return (
      <>
        <PlatformAccountSettings platform={platform} />
        {platform.status?.devices.map((device) => (
          <PlatformDeviceRow key={device.id} device={device} platform={platform} />
        ))}
      </>
    );
  }
  const dispose = subscribeConfirmDialogHost(() => {});
  try {
    await using screen = await render(<Settings />);
    const buttons = () => [...screen.container.querySelectorAll("button")];
    const matching = (label: string) => buttons().filter((button) => button.textContent === label);
    await vi.waitFor(() => expect(matching("登录艺用智能")[0]?.disabled).toBe(false));
    await act(() => matching("登录艺用智能")[0]!.click());
    await vi.waitFor(() => expect(matching("连接")).toHaveLength(2));
    expect(matching("连接")[1]!.disabled).toBe(true);
    await act(() => matching("连接")[0]!.click());
    expect(account.connect).toHaveBeenCalledWith("work");
    for (const confirmed of [false, true]) {
      await act(() => matching("移除")[1]!.click());
      expect(readConfirmDialogState()).toMatchObject({
        status: "confirming",
        message: expect.stringContaining("laptop"),
      });
      await act(() => {
        respondToConfirmDialog(confirmed);
        completeConfirmDialogClose();
      });
      expect(account.remove).toHaveBeenCalledTimes(confirmed ? 1 : 0);
    }
    expect(account.remove).toHaveBeenCalledWith("laptop");
    await vi.waitFor(() => expect(matching("连接")).toHaveLength(1));
    await act(() => matching("退出账号")[0]!.click());
    await vi.waitFor(() => expect(matching("登录艺用智能")).toHaveLength(1));
  } finally {
    dispose();
  }
});

it("首次校验期间隐藏登录入口，返回设置复用已登录状态", async () => {
  let resolve!: (value: { signedIn: boolean; devices: [] }) => void;
  const account = {
    status: vi.fn(
      () =>
        new Promise<{ signedIn: boolean; devices: [] }>((done) => {
          resolve = done;
        }),
    ),
    login: vi.fn(),
    logout: vi.fn(),
    connect: vi.fn(),
    remove: vi.fn(),
  };
  function Settings() {
    return <PlatformAccountSettings platform={usePlatformAccount(account)} />;
  }
  {
    await using first = await render(<Settings />);
    expect(first.container.textContent).not.toContain("登录艺用智能");
    await act(() => resolve({ signedIn: true, devices: [] }));
    await vi.waitFor(() => expect(first.container.textContent).toContain("退出账号"));
  }
  await using second = await render(<Settings />);
  expect(second.container.textContent).toContain("退出账号");
  expect(account.status).toHaveBeenCalledTimes(1);
});
