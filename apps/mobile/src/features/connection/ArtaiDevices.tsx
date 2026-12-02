import {
  native,
  getSigned,
  subscribeSigned,
  login,
  logout,
  withAccountRoutes,
} from "./artai-session";
import { useState, useSyncExternalStore } from "react";
import { View } from "react-native";
import { useGT } from "gt-react-native";
import { AppText } from "../../components/ui/AppText";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import * as Dialog from "../../components/ui/Dialog";
import { AccountDeviceMap, type AccountDevice } from "./AccountDeviceMap";
import { removeAccountDevice } from "./artai-device-removal";
import {
  connectDevice,
  forgetLocalRoute,
  getDevices,
  refreshDevices,
  subscribeDevices,
  withDeviceRemoval,
} from "./artai-discovery";
export function ArtaiDevices() {
  return native ? <AccountDevices /> : null;
}
function AccountDevices() {
  const gt = useGT();
  const devices = useSyncExternalStore(subscribeDevices, getDevices);
  const signed = useSyncExternalStore(subscribeSigned, getSigned);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await action();
      await refreshDevices();
    } catch {
      setError(gt("Could not finish the action. Try again."));
    }
    setBusy(false);
  }
  function confirmRemoval(device: AccountDevice) {
    Dialog.confirm({
      title: gt("Remove device from account?"),
      message: gt(
        "{name} ({id}) will need to sign in again. Its projects and conversations stay on the host.",
        { name: device.name, id: device.id },
      ),
      cancelText: gt("Cancel"),
      confirmText: gt("Remove"),
      destructive: true,
      onConfirm: () =>
        void run(() =>
          withAccountRoutes(async (auth) => {
            await withDeviceRemoval(device.id, () =>
              removeAccountDevice(device.id, auth, { forgetLocalRoute, request: fetch }),
            );
          }),
        ),
    });
  }
  return (
    <View className="mb-5 gap-4">
      <ListSection title={gt("Artai account")}>
        <ListRow
          icon="person.crop.circle"
          label={
            signed === null ? gt("Checking account…") : signed ? gt("Sign out") : gt("Sign in")
          }
          disabled={busy || signed === null}
          onPress={() => void run(signed ? logout : login)}
        />
      </ListSection>
      {signed ? (
        <AccountDeviceMap
          devices={devices}
          busy={busy}
          onRemove={confirmRemoval}
          onConnect={(device) => void run(() => connectDevice(device.id))}
        />
      ) : null}
      {error ? (
        <AppText accessibilityRole="alert" className="text-danger-foreground">
          {error}
        </AppText>
      ) : null}
    </View>
  );
}
