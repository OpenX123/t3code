const relayIssues = {
  "relay-auth": "中继登录已过期，请重新登录。",
  "relay-denied": "中继拒绝此设备访问，请检查账号授权。",
  "device-offline": "目标电脑已离线，等待它重新上线。",
  "relay-busy": "中继连接数已满，稍后将重试。",
  "relay-timeout": "中继握手超时，稍后将重试。",
  "relay-unavailable": "中继网络暂时不可用，稍后将重试。",
  "pair-unavailable": "目标电脑未能签发配对凭据，请确认其本地服务正在运行。",
  "listener-unavailable": "本机中继监听端口不可用，请重试。",
} as const;

export function artaiRelayIssue(code: unknown): string {
  return typeof code === "string" && Object.hasOwn(relayIssues, code)
    ? relayIssues[code as keyof typeof relayIssues]
    : "设备配对未完成，请重试。";
}

export function artaiPairingError(cause: unknown): string {
  const message = cause instanceof Error ? cause.message : "";
  for (const [code, detail] of Object.entries(relayIssues)) {
    if (message.includes(detail) || message.includes("artai:" + code)) return detail;
  }
  return artaiRelayIssue(undefined);
}

export function artaiRegistrationError(cause: unknown): string {
  const reason = cause && typeof cause === "object" && "reason" in cause ? cause.reason : undefined;
  switch (reason) {
    case "configuration":
      return "目标环境身份或线路配置不匹配，请核对所选电脑。";
    case "authentication":
    case "permission":
      return "目标环境未授权会话，请重新配对。";
    default:
      return "无法通过中继建立目标环境会话，请重试。";
  }
}
