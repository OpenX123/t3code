if (require("node:fs").existsSync(require("node:path").join(process.resourcesPath, "hk-connect"))) {
  process.env.T3CODE_HOME ??= require("node:path").join(require("node:os").homedir(), ".t3-hk");
  process.env.T3CODE_HK_DESKTOP = "1";
  process.env.T3CODE_DISABLE_AUTO_UPDATE = "1";
}
require("./compileCache.cjs");
require("./main.cjs");
