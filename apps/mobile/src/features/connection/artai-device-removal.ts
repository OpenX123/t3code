export async function removeAccountDevice(
  id: string,
  auth: string,
  actions: {
    readonly routePort: (auth: string, id: string) => Promise<number>;
    readonly removePort: (port: number) => Promise<void>;
    readonly forgetRoute: (auth: string, id: string) => Promise<void>;
    readonly request: typeof fetch;
  },
) {
  if (!auth) throw new Error("请先登录艺用智能账号");
  // 先清理本机持久化路由，失败时设备仍留在列表中，可再次操作。
  const port = await actions.routePort(auth, id);
  if (port > 0) {
    await actions.removePort(port);
    await actions.forgetRoute(auth, id);
  }
  const response = await actions.request(
    "https://relay.artai.top/connect/manage/devices/" + encodeURIComponent(id),
    { method: "DELETE", headers: { Authorization: "Bearer " + auth } },
  );
  if (!response.ok && response.status !== 404) throw new Error("设备未移除，请重试");
}
