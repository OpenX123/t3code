# Release Runbook

Unified release workflow: `.github/workflows/release.yml`. Beta is a product label, not a release channel—channels remain `stable` and `nightly` (plus `preview` for maintainer test builds).

## Channels and triggers

- **Stable (`channel=stable` on `main`, or pushing a `vX.Y.Z` tag):** Manual dispatch promotes the commit from the **highest published nightly version** using its base version unless overridden. Pushing a `vX.Y.Z` tag ships that exact commit. Finalization commits version bumps to `main` using `RELEASE_APP_ID` / `RELEASE_APP_PRIVATE_KEY`.
- **Nightly (scheduled every 30 min when new commits exist and >=6 h elapsed, or manual `channel=nightly` on `main`):** Publishes a GitHub prerelease, `nightly` desktop updater channel, `nightly` npm dist-tag, hosted `nightly` web alias, and marketing site. Does not bump versions on `main`.
  - Pause/resume automatic nightlies: `gh variable set PAUSE_NIGHTLY -b true -R pingdotgg/t3code` / `gh variable delete PAUSE_NIGHTLY -R pingdotgg/t3code`.
- **Preview (`channel=preview`, any branch—default dispatch channel):** Exercises build, signing, notarization, and smoke tests into a **draft** GitHub release and skips npm, web, AUR, and announcements. **Never publish a preview draft or push a test tag**—there is no dry-run tag path (any non-nightly `v*` tag publishes stable), and published preview tags hide nightlies from the update feed. Rebase onto `main` before dispatching `preview`.
- **PR macOS previews:** Applying the `preview:mac` label triggers a two-workflow split (`desktop-macos-preview.yml` builds the untrusted JS bundle; `desktop-macos-preview-publish.yml` checks author trust against `main`'s `.github/VOUCHED.td`, packages/signs using `main`, and publishes to rolling `desktop-preview`). One-shot per commit; label is removed automatically.

## Critical release invariants

- **Server self-update ordering:** Connected servers update to the exact client version by downloading the GitHub Release CLI archive (or `npx t3@<version>`). Keep the release graph order strictly: `release` (CLI archives + `SHA256SUMS` + desktop installers) → `publish_cli` (`t3` npm launcher) → `deploy_web` (hosted channel alias). Never publish clients before the archives and npm launcher exist.
- **Publishing is all or nothing:** `.github/scripts/publish-release.cjs` uploads every file to a draft, then makes it public. A re-run reuses the draft a failed attempt left. A release that is already public is never changed; to replace its files, delete the release first.
- **Standalone CLI archives & Node pin:** `engines.node` in root `package.json` must stay exact (Node SEA builds reject mismatches). There is no macOS x64 CLI archive (SEA is unsupported there; x64 desktop uses Electron).
- **Smoke fixture:** `scripts/fixtures/desktop-launch` is intentionally an old SQLite snapshot to verify forward migrations on packaged builds—never regenerate it on schema changes.
- **Managed policy fixtures:** `apps/server/src/policy/fixtures/v*.json` are frozen policy snapshots from shipped releases—never edit or delete their keys on schema changes. On each stable release, copy `apps/server/src/policy/fixtures/current.json` to `vX.Y.Z.json` and freeze any new Windows Group Policy names in `apps/server/src/policy/policyTemplates.test.ts`.
- **Hosted web & marketing:** Vercel Git auto-deployments stay disabled (`apps/{web,marketing}/vercel.ts`). Releases build with `--skip-domain` and alias `app.t3.codes` / `latest.app.t3.codes` (stable) or `nightly.app.t3.codes` + marketing (nightly) only after publication.

## Update feed

The desktop updater takes the higher version from GitHub's `releases.atom` and the `update-feed` release's `nightly.json`. It can also scan the GitHub API if Atom has no nightly. **Never delete the `update-feed` release.**

- **Retrying a release.** Once a higher nightly ships, start a fresh run on `main`. Retrying an older run can use an old workflow that predates the rollback check.
- **Pointer failure.** Each nightly and unpaused scheduled run checks `nightly.json` against the highest published nightly version and verifies repairs at the public download URL. Check the download and the GitHub release assets if verification fails. The next scheduled run retries the repair.
- **Atom warning.** Older installs rely on the first nightly among GitHub's ten most recent tags. GitHub can lag just after publication. If the warning persists, inspect the tags in the job log. Only remove confirmed stray tags. Converting a release to a draft leaves its tag in place.
- **To pull a bad nightly:** delete its release and tag, run `gh release delete-asset update-feed nightly.json` (so installs fall back until the next tick rewrites it), and move npm's `nightly` dist-tag back with `npm dist-tag add t3@<last-good> nightly`.

## T3 Connect relay deployment

`.github/workflows/deploy-relay.yml` deploys Alchemy stage `prod` on every push to `main`. See [infra/relay/README.md](../../infra/relay/README.md#deployment-ci) for required variables/secrets. Keep `.env.example` in sync with `production` public identifiers so preview builds work off non-`main` branches. After editing a secret/variable, manually run **Deploy T3 Connect relay** (with `force` unchecked).

Labeling a same-repo PR `relay:preview` deploys stage `pr-<number>` (cleaned up on unlabel/close).

### Managed tunnel cleanup rollout

`RELAY_TUNNEL_CLEANUP_MODE` and `RELAY_LEGACY_TUNNEL_CLEANUP_MODE` accept `off` (default), `dry-run`, or `enabled` and take effect on the next relay deploy (without `force`). Monitor `relay.managed_endpoint_reaper.sweep` spans in Axiom. To stop cleanup during an incident, set the mode to `off` and redeploy the relay.

## Mobile releases

- **iOS TestFlight / App Store:** Merges to `main` publish compatible OTAs and build TestFlight prereleases (`testflight` profile at `3.0.0`). To cut an App Store build, dispatch **Mobile EAS Production** (`mode=build`, `profile=production`, `platform=ios`, explicit version). Before shipping `3.0.0` to the App Store, advance `build.testflight.env.T3CODE_MOBILE_VERSION` in `apps/mobile/eas.json` to the next unreleased major.
- **Android APK mirror:** `.github/workflows/mobile-android-apk.yml` polls Google Play Alpha hourly and mirrors new Play-signed universal APKs to `android-beta-<build-number>` prereleases (`GOOGLE_PLAY_SERVICE_ACCOUNT_JSON`). Nightlies attach the latest internal-testing APK when available.

## Windows payload topology and update validation

Windows packages the bundled server in `resources/server.asar`, with native modules and large web assets in `server.asar.unpacked` (updates reuse the assets when they did not change), and embeds the matching-architecture Linux CLI archive as `resources/wsl-runtime.tar.gz` + SHA-256 sidecar (passed via `--wsl-runtime`). Avoid whole-package smart unpacking (keeps unpacked file counts and NSIS differential blockmaps bounded). `scripts/build-desktop-artifact.ts` enforces all structural, native-load, and WSL archive checks at build time.

## One-time credentials setup

### npm OIDC trusted publishing

Configure `t3` on npm with GitHub Actions Trusted Publishing for `.github/workflows/release.yml` (the workflow publishes only the `t3` launcher tarball via `npm publish --provenance`). Set the publisher's environment to `production`, which `publish_cli` declares.

### Apple signing and notarization (macOS)

- **Secrets:** `CSC_LINK` (base64 `.p12`), `CSC_KEY_PASSWORD`, `APPLE_API_KEY` (raw `.p8`), `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`, `MACOS_PROVISIONING_PROFILE` (base64 profile for `com.t3tools.t3code` with Associated Domains).
- **Variables:** `APPLE_TEAM_ID`, optional `CLERK_PASSKEY_RP_DOMAINS`.
- The packager only enables passkey entitlements (`keychain-access-groups`, `com.apple.developer.web-browser.public-key-credential`) present in the provisioning profile; regenerate and re-upload `MACOS_PROVISIONING_PROFILE` after Apple approves managed capabilities. Complete Clerk AASA setup per [Connect setup](./02_connect-setup.md#desktop-passkeys).

### Azure Trusted Signing (Windows)

Set secrets `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_TRUSTED_SIGNING_ENDPOINT`, `AZURE_TRUSTED_SIGNING_ACCOUNT_NAME`, `AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME`, and `AZURE_TRUSTED_SIGNING_PUBLISHER_NAME` with an Entra service principal granted Trusted Signing permissions.

## Ongoing stable release checklist

1. Verify the latest nightly (desktop launch, `npm view t3@<version> version`, remote server update + DB migration smoke test).
2. Dispatch **Release** on `main` with `channel=stable` (leave `version` blank unless overriding the nightly's base version).
3. Confirm the commit `Preflight` reports matches the verified nightly, then verify `release` → `publish_cli` → `deploy_web` all succeed.
4. Smoke-test the published artifacts.

## 艺用智能 fork 三端发布验收

每次发布从同一提交构建 Windows x64 EXE、macOS arm64 DMG、Android arm64 APK。三端成品齐备且版本、架构和摘要核对通过，macOS 成品验收通过即可公开。Windows 安装、启动、更新和业务流程由仓库所有者下载后在 Windows 上人工验收，发布记录标注“待用户实测”。Mac 构建机只对 EXE 做静态检查，跳过 Wine 和 Windows 虚拟机运行验收。重新编译或重新签名后，须重新核对摘要并重测受影响的平台。

macOS DMG 不在 `artai-release.yml` 里构建，因为 GitHub 托管的 macOS ARM64 机器经常排不上。推送 `artai-v<版本>` 标签后，主仓库只构建 EXE 和 APK 并创建草稿。DMG 在私有仓库 `OpenX123/t3code-build` 的自托管机器 `mac-mini-m1` 上构建：`gh workflow run build-macos-arm64.yml -R OpenX123/t3code-build -f version=<版本> -f source_sha=<提交 SHA>`。标签是附注标签，提交 SHA 要用 `git ls-remote origin 'refs/tags/artai-v<版本>^{}'` 取，不带 `^{}` 拿到的是标签对象，校验会失败。构建成功后下载产物，把 DMG 上传到同一个草稿，并重新生成包含三端的 `SHA256SUMS.txt`（`gh release upload --clobber`）。

| 项目                 | 操作与通过条件                                                                                                                                                                                                                                                                                                                                                      |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 构建与升级           | 记录标签、提交、CI 地址、各附件的 SHA-256、包内版本和架构。APK 验证正式证书且 versionCode 大于上个公开版。在实体机或对应架构的虚拟机、模拟器分别清洁安装、启动，并用隔离测试资料从上一公开版覆盖安装，核对原项目、会话、设置。桌面版本重置时实测手动安装路径。                                                                                                      |
| 首次安装和应用内更新 | 在新 Mac 打开 DMG 并将应用复制到“应用程序”，确认应用位于“应用程序”。从带更新器的旧版本点一次安装更新，验证应用原地替换、自动重启、版本变化以及原会话可打开。模拟更新启动失败，核对旧版恢复。Windows 发布后由用户验证应用内确认后自动安装并重新启动。Android 验证应用内下载后由系统安装器确认、保留原签名和会话。记录失败或取消后的可用状态。                        |
| 设备互联界面         | 在桌面和手机设置的设备地图与列表查看同一账号。创建两条同名测试记录，按 ID 移除一台，验证其他客户端同步、旧授权失效、另一台仍可连接、被移除电脑本地聊天保留。检查 Chats 隐藏在线状态，单机隐藏来源、多机显示来源。                                                                                                                                                   |
| 电脑本地使用         | 发布前在 Mac、发布后由用户在 Windows 创建临时 Git 项目，用本机 Codex 和 Claude Code 各发起一轮，核对流式回复、停止、继续和重启后历史。验证终端输入输出、文件修改与 diff、提交、搜索、附件、设置及快捷键。记录系统、架构、CLI 版本和场景结果。                                                                                                                       |
| 登录与设备           | 从三个候选客户端进入艺用智能登录页，验证注册入口、登录回跳、刷新凭据和退出。一个账号登录两台电脑及安卓客户端，第二账号看不到第一账号的电脑。记录设备名，勿记录登录凭据。                                                                                                                                                                                            |
| 香港中继             | 手机切换到与电脑不同的网络。手机经香港中继分别打开两台在线电脑的既有会话，从手机发送唯一标识，电脑本地模型回复后在两端核对同一线程。两台电脑也互开会话；电脑离线能识别，恢复网络、手机切后台或强制重启后能重连，退出后原设备和会话不可访问。                                                                                                                        |
| 登录即互联           | 保留上一版账号和会话，在测试资料中保留旧的官方线路和已失效的回环端口。两端登录同一账号后不点击连接、不手工配对，验证自动发现、按设备身份恢复香港中继、打开原线程并续聊。在 Android 上终止进程并冷启动，打开原线程发送全新的唯一标记，核对电脑模型生成的新回复。看到缓存历史或消息仍在排队均不能计作通过。退出再换账号，验证旧设备不可访问。记录两端版本和实测线路。 |
| 模拟器实时画面       | 在宿主机本地和经香港中继的远程客户端分别打开同一台 Android 模拟器的设备面板。记录实际视频传输方式、首帧等待时间；操作模拟器使画面变化，确认远端连续收到变化的帧。关闭重开面板并断线重连再测。静态截图、设备在线和聊天成功分别记录，视频通过须有动态画面证据。                                                                                                       |
| 上游回归与本次改动   | 运行仓库的 `vp run test` 和真实应用 Scenarios，复用下方入口。逐项对照本版改动和 docs/user 下启用的功能，为未覆盖功能补充具体验收步骤，包括本版涉及的提供商、协作、Git、浏览器、终端或系统权限。需外部服务、账号或硬件的功能写明验证环境。                                                                                                                           |
| 发布复核             | 将实测件的 SHA-256 与候选附件逐一比对。公开后重新下载三包，核对版本、摘要和下载权限，保留上一版下载及回滚说明。                                                                                                                                                                                                                                                     |

复用 [上游测试说明与场景](../internals/15_testing.md)、[桌面与 Web 验收](../../.agents/skills/test-t3-app/SKILL.md)、[移动端验收](../../.agents/skills/test-t3-mobile/SKILL.md) 和 [桌面安装包启动检查](../../scripts/smoke-desktop-app.ts)。开发态 Replay、CI 虚拟机和 Android 模拟器结果分别记录。记录 Android 设备或 AVD 型号、系统和网络，以及实际运行桌面安装包的设备或 runner。安卓验收可以使用 arm64 模拟器。

每版复制下表，按平台和场景逐行填写。证据可以是去敏日志、截图或 CI 链接。macOS 发布验收失败时保留草稿并记录复测条件。发布公开测试版时，发布说明列出缺口并标为预发布；正式验收结论仍以实测记录为准。

| 标签 / 提交 / 附件 SHA-256 | 平台与设备 | 场景与期望 | 实际观察 | 通过 / 失败 / 未测 / 不适用及原因 | 证据与日期 |
| -------------------------- | ---------- | ---------- | -------- | --------------------------------- | ---------- |
|                            |            |            |          |                                   |            |
