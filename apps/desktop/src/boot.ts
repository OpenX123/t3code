if (
  require("node:fs").existsSync(
    require("node:path").join(
      process.resourcesPath,
      require("node:os").platform() === "win32" ? "platform-connect.exe" : "platform-connect",
    ),
  )
) {
  const path = require("node:path");
  const oldHome = path.join(require("node:os").homedir(), ".t3-hk");
  process.env.T3CODE_HOME ??= require("node:fs").existsSync(oldHome)
    ? oldHome
    : path.join(require("node:os").homedir(), ".t3-platform");
  process.env.T3CODE_PLATFORM_DESKTOP = "1";
  process.env.T3CODE_DISABLE_AUTO_UPDATE = "1";
}
require("./compileCache.cjs");
require("./main.cjs");
