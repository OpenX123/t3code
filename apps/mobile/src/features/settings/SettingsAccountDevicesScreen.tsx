import { useGT } from "gt-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { ArtaiDevices } from "../connection/ArtaiDevices";
import { SettingsScreen } from "./components/SettingsScreen";

export function SettingsAccountDevicesScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  return (
    <SettingsScreen title={gt("Device connections")}>
      <ScreenScrollView
        className="flex-1"
        contentContainerClassName="px-5 pt-4"
        contentContainerStyle={{ paddingBottom: insets.bottom + 20 }}
        contentInsetAdjustmentBehavior="automatic"
      >
        <ArtaiDevices />
      </ScreenScrollView>
    </SettingsScreen>
  );
}
