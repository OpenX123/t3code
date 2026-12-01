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
          <PlatformDeviceRow
            key={device.id}
            device={device}
            platform={platform}
            onRemove={platform.remove}
          />
        ))}
      </>
    );
  }
  const dispose = subscribeConfirmDialogHost(() => {});
  try {
    await using screen = await render(<Settings />);
    const buttons = () => [...screen.container.querySelectorAll("button")];
    const matching = (label: string) => buttons().filter((button) => button.textContent === label);
    await vi.waitFor(() => expect(matching("Sign in")[0]?.disabled).toBe(false));
    await act(() => matching("Sign in")[0]!.click());
    await vi.waitFor(() => expect(matching("Connect")).toHaveLength(1));
    expect(matching("Remove")).toHaveLength(2);
    await act(() => matching("Connect")[0]!.click());
    expect(account.connect).toHaveBeenCalledWith("work");
    for (const confirmed of [false, true]) {
      await act(() => matching("Remove")[1]!.click());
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
    await vi.waitFor(() => expect(matching("Remove")).toHaveLength(1));
    await act(() => matching("Sign out")[0]!.click());
    await vi.waitFor(() => expect(matching("Sign in")).toHaveLength(1));
  } finally {
    dispose();
  }
});

it.each(["account changed", "server refused"])(
  "确认期间账号或服务端变化时保留本机线路：%s",
  async (failure) => {
    let accountId = "original";
    const device = { id: "offline-id", name: "Mac", online: false };
    const account = {
      status: vi.fn(async () => ({ signedIn: true, accountId, devices: [device] })),
      login: vi.fn(),
      logout: vi.fn(),
      connect: vi.fn(),
      remove: vi.fn(async () => {
        throw new Error("refused");
      }),
    };
    const cleanRoute = vi.fn(async () => {});
    function Settings() {
      const platform = usePlatformAccount(account);
      return (
        <>
          <PlatformAccountSettings platform={platform} />
          <PlatformDeviceRow
            device={device}
            platform={platform}
            onRemove={() => void platform.remove(device, cleanRoute)}
          />
        </>
      );
    }
    const dispose = subscribeConfirmDialogHost(() => {});
    try {
      await using screen = await render(<Settings />);
      await expect.element(screen.getByRole("button", { name: "Sign out" })).toBeVisible();
      await screen.getByRole("button", { name: "Remove Mac (fline-id)" }).click();
      expect(readConfirmDialogState()).toMatchObject({ status: "confirming" });
      if (failure === "account changed") accountId = "another";
      await act(() => {
        respondToConfirmDialog(true);
        completeConfirmDialogClose();
      });
      await expect
        .element(screen.getByText("Could not finish the action. Try again."))
        .toBeVisible();
      expect(account.remove).toHaveBeenCalledTimes(failure === "account changed" ? 0 : 1);
      expect(cleanRoute).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  },
);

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
    expect(first.container.textContent).not.toContain("Sign in");
    await act(() => resolve({ signedIn: true, devices: [] }));
    await vi.waitFor(() => expect(first.container.textContent).toContain("Sign out"));
  }
  await using second = await render(<Settings />);
  expect(second.container.textContent).toContain("Sign out");
  expect(account.status).toHaveBeenCalledTimes(1);
});
