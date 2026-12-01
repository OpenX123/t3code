import { describe, expect, it, vi } from "vite-plus/test";
import { removeAccountDevice } from "./artai-device-removal";

function fixture(status = 204) {
  return {
    forgetLocalRoute: vi.fn(async () => {}),
    request: vi.fn(async () => new Response(null, { status })),
  };
}

describe("按账号设备 ID 移除", () => {
  it("服务器确认后只清理指定设备的本机线路", async () => {
    const actions = fixture();
    await removeAccountDevice("same-name/second", "session", actions);
    expect(actions.request).toHaveBeenCalledWith(
      "https://relay.artai.top/connect/manage/devices/same-name%2Fsecond",
      expect.objectContaining({ method: "DELETE", headers: { Authorization: "Bearer session" } }),
    );
    expect(actions.forgetLocalRoute).toHaveBeenCalledWith("session", "same-name/second");
    expect(actions.request.mock.invocationCallOrder[0]).toBeLessThan(
      actions.forgetLocalRoute.mock.invocationCallOrder[0]!,
    );
  });

  it("离线设备或上次本地清理失败时可以重复移除", async () => {
    const actions = fixture(404);
    actions.forgetLocalRoute.mockRejectedValueOnce(new Error("storage"));
    await expect(removeAccountDevice("offline", "session", actions)).rejects.toThrow("storage");
    await removeAccountDevice("offline", "session", actions);
    expect(actions.forgetLocalRoute).toHaveBeenCalledTimes(2);
  });

  it("拒绝未登录或未授权请求，保留可用线路", async () => {
    const actions = fixture(403);
    await expect(removeAccountDevice("a", "", actions)).rejects.toThrow("登录");
    expect(actions.request).not.toHaveBeenCalled();
    await expect(removeAccountDevice("a", "s", actions)).rejects.toThrow("设备未移除");
    expect(actions.forgetLocalRoute).not.toHaveBeenCalled();
  });
});
