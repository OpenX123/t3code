import { expect, it, vi } from "vite-plus/test";
import { act, render } from "../../../test/render";
import { PlatformAccountSidebar } from "./PlatformAccountSidebar";

it("从设置登录，连接在线设备，并在退出时清空列表", async () => {
  let signedIn = false;
  const account = {
    status: async () => ({
      signedIn,
      devices: signedIn
        ? [
            { id: "work", name: "Windows", online: true },
            { id: "laptop", name: "MacBook", online: false },
          ]
        : [],
    }),
    login: async () => {
      signedIn = true;
    },
    logout: async () => {
      signedIn = false;
    },
    connect: vi.fn(async (_id: string) => {}),
  };
  const original = Object.getOwnPropertyDescriptor(window, "desktopBridge");
  Object.defineProperty(window, "desktopBridge", {
    configurable: true,
    value: { platformAccount: account },
  });
  try {
    await using sidebar = await render(<PlatformAccountSidebar />);
    await using screen = await render(<PlatformAccountSidebar settings />);
    expect(sidebar.container.querySelector("section")).toBeNull();
    const buttons = () => [...screen.container.querySelectorAll("button")];
    expect(buttons()[0]?.textContent).toContain("登录");
    await act(() => buttons()[0]!.click());
    await vi.waitFor(() => expect(buttons()).toHaveLength(3));
    expect(buttons()[2]?.disabled).toBe(true);
    await vi.waitFor(() => expect(sidebar.container.querySelectorAll("button")).toHaveLength(1));
    expect(sidebar.container.textContent).toContain("Windows");
    expect(sidebar.container.textContent).not.toContain("我的设备");
    expect(sidebar.container.textContent).not.toContain("MacBook");
    await act(() => buttons()[1]!.click());
    expect(account.connect).toHaveBeenCalledWith("work");
    await act(() => buttons()[0]!.click());
    await vi.waitFor(() => expect(buttons()[0]?.textContent).toContain("登录"));
    await vi.waitFor(() => expect(sidebar.container.querySelector("section")).toBeNull());
  } finally {
    if (original) Object.defineProperty(window, "desktopBridge", original);
    else Reflect.deleteProperty(window, "desktopBridge");
  }
});
