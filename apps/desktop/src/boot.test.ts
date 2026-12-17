// oxlint-disable effecttsgo/node-builtin-import -- 启动入口早于 Electron 服务，使用独立进程环境验证引导代码。
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";
import { expect, it } from "vite-plus/test";

const boot = NodeFS.readFileSync(new URL("./boot.ts", import.meta.url), "utf8");

it.each(["darwin", "win32"])("带中继的 %s 安装包保留用户的自动更新设置", (platform) => {
  for (const configured of [undefined, "true", "false"]) {
    const env: Record<string, string> = { T3CODE_HOME: "/qa" };
    if (configured !== undefined) env.T3CODE_DISABLE_AUTO_UPDATE = configured;
    const helper = platform === "win32" ? "platform-connect.exe" : "platform-connect";
    NodeVM.runInNewContext(boot, {
      process: { resourcesPath: "/test/resources", env },
      require: (id: string) => {
        if (id === "node:os") return { platform: () => platform };
        if (id === "node:path") return { join: NodePath.join };
        if (id === "node:fs")
          return {
            existsSync: (path: string) => path === NodePath.join("/test/resources", helper),
          };
        if (id === "./compileCache.cjs" || id === "./main.cjs") return {};
        throw new Error(id);
      },
    });
    expect(env.T3CODE_PLATFORM_DESKTOP).toBe("1");
    expect(env.T3CODE_DISABLE_AUTO_UPDATE).toBe(configured);
  }
});
