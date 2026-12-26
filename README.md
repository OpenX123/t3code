# 艺用智能 · 编程工作台

在 Mac 或 Windows 上运行 Codex、Claude Code 等编程代理，在 Android 手机上继续电脑里的会话。各端登录同一个艺用智能账号后，会通过香港中继自动发现并连接在线电脑，手机和电脑在不同网络也能续聊。项目文件和编程代理都在目标电脑上。

本项目基于 [T3 Code](https://github.com/pingdotgg/t3code) 源码开发，是 OpenX123 维护的非官方分支。

## 下载和安装

在本仓库的 [GitHub Releases](https://github.com/OpenX123/t3code/releases) 选择带安装包的 `artai-v…` 版本。从同一发布页下载 `SHA256SUMS.txt`，可用来核对安装包的 SHA-256 摘要。

| 平台                | 下载和安装                                                                     |
| ------------------- | ------------------------------------------------------------------------------ |
| macOS（Apple 芯片） | 下载 `T3-Code-<版本>-arm64.dmg`，打开后将 `T3Code(Dev).app` 拖到「应用程序」。 |
| Windows（x64）      | 下载 `T3-Code-<版本>-x64.exe`，双击安装。                                      |
| Android（arm64）    | 下载 `T3-Code-<版本>-android-arm64.apk`，用手机的系统安装器打开。              |

### macOS 提示「已损坏，无法打开」

此分支的 DMG 未经过 Apple 公证。如果下载隔离导致 macOS 拦截，可以只移除这个应用的隔离标记。请先用 `shasum -a 256` 计算下载的 DMG 的摘要，并与发布页 `SHA256SUMS.txt` 中的对应条目核对。摘要一致后，将应用拖到「应用程序」，在「终端」运行以下命令，再从 Finder 打开应用。

```sh
sudo xattr -dr com.apple.quarantine '/Applications/T3Code(Dev).app'
```

对当前安装执行一次即可，重启后仍有效。日后用下载的安装包覆盖安装，如果新副本再次被加上隔离标记，需重新执行。要让后续安装包免去这一步，发布时需用 Apple Developer ID 签名并完成公证。参见 [Apple 的应用安全说明](https://support.apple.com/zh-cn/102445)。

## 发布记录

公开版本按版本号从早到晚排列。

- [v0.1.0](https://github.com/OpenX123/t3code/releases/tag/artai-v0.1.0)（预发布）
- [v0.1.1](https://github.com/OpenX123/t3code/releases/tag/artai-v0.1.1)
- [v0.1.4](https://github.com/OpenX123/t3code/releases/tag/artai-v0.1.4)
- [v0.1.6](https://github.com/OpenX123/t3code/releases/tag/artai-v0.1.6)
- [v0.1.7](https://github.com/OpenX123/t3code/releases/tag/artai-v0.1.7)
- [v0.1.8](https://github.com/OpenX123/t3code/releases/tag/artai-v0.1.8)
- [v0.2.0](https://github.com/OpenX123/t3code/releases/tag/artai-v0.2.0)
- [v0.2.1](https://github.com/OpenX123/t3code/releases/tag/artai-v0.2.1)
- [v0.2.2](https://github.com/OpenX123/t3code/releases/tag/artai-v0.2.2)
- [v0.2.3](https://github.com/OpenX123/t3code/releases/tag/artai-v0.2.3)

## 开始使用

1. 在电脑上配置至少一个编程代理，例如 Codex、Claude Code 或 GitHub Copilot。在桌面应用中打开项目文件夹并开始会话。各代理的配置见[编程代理安装指南](./docs/user/install.md#providers)。
2. 要从 Android 或另一台电脑接着工作，在两台设备的「设置 → 设备互联」里选择「登录艺用智能」，使用同一个账号。保持运行编程代理的电脑在线，并让桌面应用继续运行。
3. 回到聊天列表，打开目标电脑上的已有会话并发送消息。也可以在「设置 → 设备互联」查看设备的在线状态、管理账号下的设备。

除了跨设备续聊，桌面端还可以查看文件改动、使用终端，以及通过 Git worktree 隔离不同会话的工作目录。参见[版本控制](./docs/user/source-control.md)和[用户指南](./docs/user/README.md)。

## 从源码运行

安装 [Vite+](https://viteplus.dev/guide/)，然后在终端运行以下命令。

```sh
git clone -c core.longpaths=true https://github.com/OpenX123/t3code.git
cd t3code
vp i
vp run dev
```

`vp run dev` 启动开发服务器和 Web 客户端。使用终端输出的配对链接打开 Web 客户端。要开发 Electron 桌面端，可在仓库根目录运行 `vp run dev:desktop`。

- [本地开发与构建](./docs/operations/00_development.md)
- [移动端开发](./apps/mobile/README.md)
- [三端发布与验收](./docs/operations/03_release.md#艺用智能-fork-三端发布验收)

## 许可与上游

源码采用 [MIT 许可证](./LICENSE)。T3 Code 的商标和品牌资产归 T3 Tools, Inc. 所有，详见[商标政策](./TRADEMARK.md)。
