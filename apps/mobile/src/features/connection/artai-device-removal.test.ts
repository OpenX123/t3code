import { describe, expect, it, vi } from "vite-plus/test";
import { removeAccountDevice } from "./artai-device-removal";

function fixture(port: number, status = 204) {
  return {
    routePort: vi.fn(async () => port),
    removePort: vi.fn(async () => {}),
    forgetRoute: vi.fn(async () => {}),
    request: vi.fn(async () => new Response(null, { status })),
  };
}

describe("按账号设备 ID 移除", () => {
  it("先清除选定 ID 的本地路径，再请求服务器注销设备", async () => {
    const actions = fixture(31802);
    await removeAccountDevice("same-name/second", "session", actions);
    expect(actions.routePort).toHaveBeenCalledWith("session", "same-name/second");
    expect(actions.removePort).toHaveBeenCalledWith(31802);
    expect(actions.forgetRoute).toHaveBeenCalledWith("session", "same-name/second");
    expect(actions.request).toHaveBeenCalledWith(
      "https://relay.artai.top/connect/manage/devices/same-name%2Fsecond",
      { method: "DELETE", headers: { Authorization: "Bearer session" } },
    );
    expect(actions.removePort.mock.invocationCallOrder[0]).toBeLessThan(
      actions.request.mock.invocationCallOrder[0]!,
    );
  });

  it("没有本地路由时仍可移除离线设备，重复移除成功", async () => {
    const actions = fixture(0, 404);
    await removeAccountDevice("offline", "session", actions);
    expect(actions.forgetRoute).not.toHaveBeenCalled();
    expect(actions.removePort).not.toHaveBeenCalled();
    expect(actions.request).toHaveBeenCalledOnce();
  });

  it("本地清理失败时保留服务端设备，拒绝无会话及服务端未授权", async () => {
    const actions = fixture(8300, 403);
    await expect(removeAccountDevice("a", "", actions)).rejects.toThrow("登录");
    expect(actions.routePort).not.toHaveBeenCalled();
    actions.removePort.mockRejectedValueOnce(new Error("storage"));
    await expect(removeAccountDevice("a", "s", actions)).rejects.toThrow("storage");
    expect(actions.request).not.toHaveBeenCalled();
    await expect(removeAccountDevice("a", "s", actions)).rejects.toThrow("设备未移除");
  });
});
