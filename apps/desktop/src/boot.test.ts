// @effect-diagnostics nodeBuiltinImport:off -- 启动入口早于 Electron 服务，使用独立进程环境验证引导代码。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { expect, it } from "vite-plus/test";

const boot = readFileSync(new URL("./boot.ts", import.meta.url), "utf8");

it.each(["darwin", "win32"])("带中继的 %s 安装包保留用户的自动更新设置", (platform) => {
  for (const configured of [undefined, "true", "false"]) {
    const env: Record<string, string> = { T3CODE_HOME: "/qa" };
    if (configured !== undefined) env.T3CODE_DISABLE_AUTO_UPDATE = configured;
    const helper = platform === "win32" ? "platform-connect.exe" : "platform-connect";
    runInNewContext(boot, {
      process: { resourcesPath: "/test/resources", env },
      require: (id: string) => {
        if (id === "node:os") return { platform: () => platform };
        if (id === "node:path") return { join };
        if (id === "node:fs")
          return { existsSync: (path: string) => path === join("/test/resources", helper) };
        if (id === "./compileCache.cjs" || id === "./main.cjs") return {};
        throw new Error(id);
      },
    });
    expect(env.T3CODE_PLATFORM_DESKTOP).toBe("1");
    expect(env.T3CODE_DISABLE_AUTO_UPDATE).toBe(configured);
  }
});
