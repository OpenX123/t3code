import { useState } from "react";
import { useWindowDimensions, View } from "react-native";
import { AppText } from "../../components/ui/AppText";
import { IconButton } from "../../components/ui/IconButton";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { RowPressable } from "../../components/ui/RowPressable";
import { SegmentedControl } from "../../components/ui/SegmentedControl";

export type AccountDevice = { id: string; name: string; online: boolean };

export function AccountDeviceMap(props: {
  devices: readonly AccountDevice[];
  busy: boolean;
  onConnect: (device: AccountDevice) => void;
  onRemove: (device: AccountDevice) => void;
}) {
  const [mode, setMode] = useState<"map" | "list">("map");
  const { width, height } = useWindowDimensions();
  const map = mode === "map";
  const wide = map && width > height && width >= 640;
  return (
    <ListSection title="我的设备">
      <View className="p-3">
        <SegmentedControl
          options={[
            { value: "map", label: "地图" },
            { value: "list", label: "列表" },
          ]}
          selected={mode}
          onSelect={setMode}
          size="compact"
        />
      </View>
      <View className={wide ? "flex-row items-start px-3 pb-3" : "px-3 pb-3"}>
        {map ? (
          <View
            className={wide ? "w-36 rounded-xl bg-subtle" : "w-40 self-start rounded-xl bg-subtle"}
          >
            <ListRowLayout icon="iphone" label="此设备" description="Android 手机" />
          </View>
        ) : null}
        <View className={wide ? "min-w-0 flex-1" : map ? "ml-5" : ""}>
          {props.devices.map((device, index) => (
            <View key={device.id} className="flex-row items-center">
              {map ? (
                <View className="w-5 self-stretch justify-center">
                  {!wide || index > 0 ? (
                    <View className="absolute left-0 top-0 h-1/2 w-px bg-border-subtle" />
                  ) : null}
                  {index < props.devices.length - 1 ? (
                    <View className="absolute bottom-0 left-0 h-1/2 w-px bg-border-subtle" />
                  ) : null}
                  <View className="h-px w-full bg-border-subtle" />
                </View>
              ) : null}
              <View className="my-1 min-w-0 flex-1 flex-row items-center rounded-xl bg-subtle">
                <RowPressable
                  accessibilityRole="button"
                  accessibilityLabel={device.name + (device.online ? " · 在线" : " · 离线")}
                  accessibilityState={{ disabled: props.busy || !device.online }}
                  disabled={props.busy || !device.online}
                  className="min-w-0 flex-1"
                  onPress={() => props.onConnect(device)}
                >
                  <ListRowLayout
                    icon="desktopcomputer"
                    label={device.name}
                    description={device.online ? "在线" : "离线"}
                  />
                </RowPressable>
                <IconButton
                  icon="trash"
                  accessibilityLabel={"移除 " + device.name}
                  disabled={props.busy}
                  onPress={() => props.onRemove(device)}
                />
              </View>
            </View>
          ))}
          {!props.devices.length ? (
            <AppText textRole="footnote" className="py-3 text-foreground-muted">
              在电脑上登录同一艺用智能账号，电脑就会显示在这里。
            </AppText>
          ) : null}
        </View>
      </View>
    </ListSection>
  );
}
