if (
  require("node:fs").existsSync(
    require("node:path").join(
      process.resourcesPath,
      require("node:os").platform() === "win32" ? "platform-connect.exe" : "platform-connect",
    ),
  )
) {
  if (process.env.T3CODE_HOME?.trim()) process.env.T3CODE_PLATFORM_DESKTOP = "1";
}
require("./compileCache.cjs");
require("./main.cjs");
