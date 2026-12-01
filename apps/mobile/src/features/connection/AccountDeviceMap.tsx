import { useGT } from "gt-react-native";
import { useState } from "react";
import { useWindowDimensions, View } from "react-native";
import { AppText } from "../../components/ui/AppText";
import { IconButton } from "../../components/ui/IconButton";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { RowPressable } from "../../components/ui/RowPressable";
import { SegmentedControl } from "../../components/ui/SegmentedControl";

export type AccountDevice = { id: string; name: string; online: boolean; relayIssue?: string };

export function AccountDeviceMap(props: {
  devices: readonly AccountDevice[];
  busy: boolean;
  onConnect: (device: AccountDevice) => void;
  onRemove: (device: AccountDevice) => void;
}) {
  const gt = useGT();
  const [mode, setMode] = useState<"map" | "list">("list");
  const { width, height } = useWindowDimensions();
  const map = mode === "map";
  const wide = map && width > height && width >= 640;
  return (
    <ListSection title={gt("My devices")}>
      <View className="p-3">
        <SegmentedControl
          options={[
            { value: "map", label: gt("Map") },
            { value: "list", label: gt("List") },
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
            <ListRowLayout icon="iphone" label={gt("This device")} />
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
                  accessibilityLabel={gt("{name} · {status} · {id}", {
                    name: device.name,
                    status: device.online ? gt("Online") : gt("Offline"),
                    id: device.id.slice(-8),
                  })}
                  accessibilityState={{ disabled: props.busy || !device.online }}
                  disabled={props.busy || !device.online}
                  className="min-w-0 flex-1"
                  onPress={() => props.onConnect(device)}
                >
                  <ListRowLayout
                    icon="desktopcomputer"
                    label={device.name}
                    description={device.online ? gt("Online") : gt("Offline")}
                    meta={
                      device.relayIssue && (
                        <View>
                          <AppText textRole="footnote" className="text-danger-foreground">
                            {device.relayIssue}
                          </AppText>
                          {device.online && (
                            <AppText textRole="footnote">{gt("Retry connection")}</AppText>
                          )}
                        </View>
                      )
                    }
                    detail={device.id.slice(-8)}
                  />
                </RowPressable>
                <IconButton
                  icon="trash"
                  accessibilityLabel={gt("Remove {name} ({id})", {
                    name: device.name,
                    id: device.id.slice(-8),
                  })}
                  disabled={props.busy}
                  onPress={() => props.onRemove(device)}
                />
              </View>
            </View>
          ))}
          {!props.devices.length ? (
            <AppText textRole="footnote" className="py-3 text-foreground-muted">
              {gt("Computers signed in to this account appear here.")}
            </AppText>
          ) : null}
        </View>
      </View>
    </ListSection>
  );
}
