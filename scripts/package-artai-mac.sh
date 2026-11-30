#!/bin/bash
# 从验收用 DMG 原样取出应用，首次安装与应用内升级使用相同的可执行文件。
set -euo pipefail

if [[ $# != 3 ]]; then
  echo "用法: package-artai-mac.sh 输入.dmg 输出.pkg 版本" >&2
  exit 2
fi
image=$1
output=$2
version=$3
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
work=$(mktemp -d)
mount="$work/mount"
payload="$work/payload"
mounted=false
cleanup() {
  if "$mounted"; then hdiutil detach "$mount" -quiet || return; fi
  rm -rf -- "$work"
}
trap cleanup EXIT
mkdir "$mount" "$payload"
hdiutil attach "$image" -readonly -nobrowse -noautoopen -mountpoint "$mount" -quiet
mounted=true
apps=("$mount"/*.app)
[[ ${#apps[@]} == 1 && -d "${apps[0]}" ]]
source_app=${apps[0]}
plist="$source_app/Contents/Info.plist"
[[ "$(plutil -extract CFBundleIdentifier raw "$plist")" == "top.artai.t3code" ]]
[[ "$(plutil -extract CFBundleShortVersionString raw "$plist")" == "$version" ]]
codesign --verify --deep --strict "$source_app"
ditto "$source_app" "$payload/$(basename "$source_app")"
pkgbuild --analyze --root "$payload" "$work/components.plist"
# 安装目标固定为“应用程序”，避免系统找到测试目录里的副本后更新错位置。
/usr/libexec/PlistBuddy -c 'Set :0:BundleIsRelocatable false' "$work/components.plist"
/usr/libexec/PlistBuddy -c 'Set :0:BundleOverwriteAction upgrade' "$work/components.plist"
pkgbuild --root "$payload" --component-plist "$work/components.plist" \
  --identifier top.artai.t3code.installer --version "$version" \
  --install-location /Applications "$output"
