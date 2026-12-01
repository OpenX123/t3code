export async function removeAccountDevice(
  id: string,
  auth: string,
  actions: {
    readonly forgetLocalRoute: (auth: string, id: string) => Promise<void>;
    readonly request: typeof fetch;
  },
) {
  if (!auth) throw new Error("请先登录艺用智能账号");
  const response = await actions.request(
    "https://relay.artai.top/connect/manage/devices/" + encodeURIComponent(id),
    {
      method: "DELETE",
      headers: { Authorization: "Bearer " + auth },
      signal: AbortSignal.timeout(10000),
    },
  );
  if (!response.ok && response.status !== 404) throw new Error("设备未移除，请重试");
  await actions.forgetLocalRoute(auth, id);
}
