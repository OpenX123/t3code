import { expect, it, vi } from "vite-plus/test";
import { render, stubGlobal } from "../../../test/render";
import { AccountRelayCoordinator } from "./AccountRelayCoordinator";

const { connect } = vi.hoisted(() => ({ connect: vi.fn(async () => "remote-env") }));
vi.mock("../../connection/accountRelay", () => ({
  connectAccountDevice: connect,
  relayBindingKey: (account: string, device: string) => JSON.stringify([account, device]),
}));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: [], isReady: true }),
}));

it("登录后自动连接账号内的在线电脑", async () => {
  const account = {
    pair: vi.fn(),
    status: async () => ({
      signedIn: true,
      accountId: "artai-user",
      devices: [
        { id: "work", online: true, localPort: 31001 },
        { id: "offline", online: false },
      ],
    }),
  };
  using _bridge = stubGlobal("desktopBridge", { platformAccount: account });
  await using _screen = await render(<AccountRelayCoordinator />);
  await vi.waitFor(() =>
    expect(connect).toHaveBeenCalledWith(account, "artai-user", "work", undefined),
  );
  expect(connect).toHaveBeenCalledTimes(1);
});
